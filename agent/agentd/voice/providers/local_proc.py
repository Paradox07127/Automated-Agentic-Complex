"""What the supervisors of the local engines' processes share: the Supervisor that starts, watches, restarts and stops
them, a server's device listing, and a GET /health."""
from contextlib import contextmanager
import http.client
import json
import logging
import os
from pathlib import Path
import socket
import subprocess
import threading
import time

from fsutil import atomic_write_text
from infra.fault import fault, told_by
from infra.platform import (make_private_dir, new_group_options, open_private_file, release_group, signal_group,
                            track_group)
from voice.speech import connect, endpoint, get

STARTING, READY, FAILED, STOPPED = "starting", "ready", "failed", "stopped"
HOST = "127.0.0.1"
OUT_CAP = 1 << 20  # a process's stdout log is emptied at a start once it is larger
LIST_S = 30.0  # seconds for a server's --list-devices
_LISTINGS = {}  # (argv, root) -> its output
_LISTINGS_LOCK = threading.Lock()


class _Ended(Exception):
    """The run is over: final says whether to fail instead of restarting; fault: infra.fault's, of one that is the app's to
    mend."""

    def __init__(self, reason, final=False, **fault):
        super().__init__(reason)
        self.reason = reason
        self.final = final
        self.fault = fault


class _Stopped(Exception):
    pass


def health(url, token, timeout):
    """The JSON object GET <url>/health answers with 200, else None."""
    server = endpoint(url, token)
    conn = connect(server, timeout)
    try:
        response = get(conn, server, "/health")
        body = json.loads(response.read()) if response.status == 200 else None
    except (OSError, http.client.HTTPException, ValueError):
        return None
    finally:
        conn.close()
    return body if isinstance(body, dict) else None


def listing(argv, root, env):
    """The output of argv, a server's --list-devices, run in root/work, None when it timed out or failed; for one argv
    and root it runs until one listing succeeds. OSError when it cannot be started."""
    key, name = (tuple(argv), root), Path(argv[0]).name
    with _LISTINGS_LOCK:
        if key not in _LISTINGS:
            for directory in (root, root / "work", root / "tmp"):
                make_private_dir(directory)
            try:
                done = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, timeout=LIST_S, env=env,
                                      cwd=root / "work", **new_group_options())
            except subprocess.TimeoutExpired:
                logging.getLogger(__name__).warning("%s --list-devices timed out", name)
                return None
            if done.returncode != 0:
                logging.getLogger(__name__).warning("%s --list-devices exited %s", name, done.returncode)
                return None
            _LISTINGS[key] = done.stdout.decode("utf-8", "replace")
        return _LISTINGS[key]


class Supervisor:
    """Runs a local engine's processes under root by one rule: they run while a stream is under way, and after a start() or
    a stream until idle_s() seconds pass without one or awaited(), but never during a pause() or while held(); idle_s() is
    None while they stay. One thread starts, watches, restarts and stops them. A subclass names them in logs (NAME) and
    runs them once in _run; its status is a namedtuple with state, reason, url, token, server_pid and sidecar_pid; its
    engine() is {version, model, device} of what it runs, as far as known: the installed component's version, the model's id,
    and cuda, mps, gpu or cpu."""
    NAME = ""
    POLL_S = 0.5
    READY_POLL_S = 0.05  # seconds between /health asks while a process starts
    HEALTH_S = 1.0  # seconds for one GET /health
    BACKOFF_S = 1.0  # the wait before the first restart, doubled for each further crash in a row
    BACKOFF_MAX_S = 30.0
    MAX_CRASHES = 5  # crashes in a row that make the engine failed
    STABLE_S = 60.0  # seconds ready after which a crash no longer counts as in a row
    TERM_S = 2.0  # seconds a stopped process gets before it is killed

    on_idle = staticmethod(lambda: None)  # called once the idle time stopped the processes
    held = staticmethod(lambda: False)  # whether something else keeps them off; recheck() each time it changed
    awaited = staticmethod(lambda: False)  # whether a line is on its way, however long it takes: no idle time then

    def __init__(self, root, status, idle_s):
        self.root = root
        self.idle_s = idle_s
        self.pauses = 0
        self._streams = 0  # clauses under way, waiting for the processes or read from them
        self._wanted = False  # started or used, and neither idle since nor failed
        self._ending = False  # recheck() stops the run under way, whatever begins meanwhile
        self._hung = False  # restart() ends the ready run under way
        self.heard = False  # audio came from the ready run under way
        self._used = 0.0  # time.monotonic() of the last start() or end of a stream
        self._cond = threading.Condition()  # over all of these
        self._status = status
        self._thread = None  # runs the processes; None once they have exited
        self._proc = None  # the last one started

    def _ends(self, proc, cause):
        """infra.fault's fields of proc, which ended or failed: what its output tells, else cause."""
        return {"cause": cause, **told_by(_output(proc), getattr(self, "script", Path()).parent, self.NAME), "pid": proc.pid,
                "up": round(time.monotonic() - proc.began)}

    def engine(self):
        return {}

    def _engine(self):
        try:
            return self.engine()
        except Exception:
            return {}

    def failed(self):
        """Records that the running server answered a request with an error of its own."""
        if (proc := self._proc) is not None:
            logging.getLogger(__name__).warning("%s failed a request", self.NAME, extra=fault(
                code="engine_failed", req=f"engine {self.NAME}", stage="running", engine=self._engine(), **self._ends(proc, "internal")))

    def status(self):
        with self._cond:
            return self._status

    def wait_for(self, predicate, timeout):
        """The first status for which predicate(status) is true, or None after timeout seconds."""
        with self._cond:
            if self._cond.wait_for(lambda: predicate(self._status), timeout):
                return self._status
            return None

    def wait_free(self):
        """The status once no clause is under way and the processes do not start."""
        with self._cond:
            self._cond.wait_for(lambda: not self._streams and self._status.state != STARTING)
            return self._status

    def start(self):
        """A line is coming; returns at once."""
        self.stream(0)

    def stream(self, change):
        """change: 1 as a clause begins, -1 as it ends."""
        with self._cond:
            self._streams += change
            self._used = time.monotonic()
            self._cond.notify_all()
            if change >= 0:
                self._wanted = True
                self._follow()

    def paused(self):
        return self.pauses > 0 or self.held()

    def _off(self):
        return self._ending or self.paused() or not (self._wanted or self._streams)

    def _follow(self):
        if not self._off() and self._thread is None:
            self._set(state=STARTING, reason=None)
            self._thread = threading.Thread(target=self._supervise, name=f"{self.NAME}-supervisor", daemon=True)
            self._thread.start()

    @contextmanager
    def pause(self):
        """The processes have exited for the block. After it they start only for a stream that waits or a start() made
        meanwhile."""
        self.close()
        try:
            yield
        finally:
            with self._cond:
                self.pauses -= 1
                self._follow()

    def recheck(self):
        """held() has changed. Returns at once: the processes that run stop, or start again as after a pause()."""
        with self._cond:
            if self.held() and self._thread is not None:
                self._wanted, self._ending = False, True
                self._set(state=STOPPED, reason=None, url=None, token=None)
            self._follow()

    def restart(self, url):
        """The server at url hangs. Returns at once: the run that serves it ends as after a crash."""
        with self._cond:
            if self._status.url == url:
                self._hung = True
                self._set(state=STARTING, url=None, token=None)

    def let_go(self):
        """The processes have exited once; the next stream starts them again."""
        with self.pause():
            pass

    def close(self):
        """Stops the processes for good and waits until they have exited."""
        with self._cond:
            self.pauses += 1
            self._wanted = False
            self._set(state=STOPPED, reason=None, url=None, token=None)  # a clause that begins now finds them not ready
            self._cond.wait_for(lambda: self._thread is None)

    def new(self):
        """Whether the engine file, as it is now, never spoke on this machine."""
        try:
            return (self.root / "spoke.txt").read_text(encoding="utf-8") != self._file()
        except OSError:
            return True

    def spoke(self):
        """Keeps that the engine file is no longer new()."""
        try:
            atomic_write_text(self.root / "spoke.txt", self._file())
        except OSError as error:  # she speaks without it
            logging.getLogger(__name__).warning("%s spoke.txt: %s", self.NAME, type(error).__name__)

    def _file(self):
        info = self.server.stat()
        return f"{self.server}\n{info.st_size}\n{info.st_mtime_ns}\n"

    def _set(self, **fields):
        with self._cond:
            self._status = self._status._replace(**fields)
            self._cond.notify_all()

    def _supervise(self):
        log, crashes = logging.getLogger(__name__), 0
        try:
            while True:
                procs, ready_at, ended = {}, [], None
                try:
                    try:
                        for directory in (self.root, self.root / "logs", self.root / "work", self.root / "tmp"):
                            make_private_dir(directory)
                        self._run(procs, ready_at)
                    finally:
                        # Out of READY with its url, so no caller takes the ending run as ready.
                        self._set(state=STOPPED if self._off() else STARTING, url=None, token=None)
                        for name in reversed(procs):  # the last started first
                            _terminate(procs[name], self.TERM_S)
                        self._set(server_pid=None, sidecar_pid=None)
                except _Stopped:
                    crashes = 0
                except _Ended as error:
                    # A hang takes longer than STABLE_S to show, so a run that hangs was stable only if it ever gave audio.
                    stable = ready_at and time.monotonic() - ready_at[0] >= self.STABLE_S and (self.heard or not self._hung)
                    crashes = 1 if stable else crashes + 1
                    looped = crashes >= self.MAX_CRASHES and not error.final
                    ended = _Ended(f"crash_loop: {error.reason}", final=True, **{**error.fault, "stage": "crash_loop"}) if looped else error
                except Exception as error:
                    log.exception("%s supervisor failed", self.NAME)
                    ended = _Ended(f"internal: {type(error).__name__}", final=True)
                with self._cond:
                    if ended is not None and not self._off():
                        log.warning("%s %s %s", self.NAME, "failed:" if ended.final else "restarts after", ended.reason,
                                    extra=fault(code="engine_failed", req=f"engine {self.NAME}", engine=self._engine(), **ended.fault)
                                    if ended.fault else None)
                        if ended.final:
                            self._wanted, self._thread = False, None
                            return self._set(state=FAILED, reason=ended.reason)
                        self._set(reason=ended.reason)
                        self._cond.wait_for(self._off, min(self.BACKOFF_S * 2 ** (crashes - 1), self.BACKOFF_MAX_S))
                    self._ending = False
                    if self._off():
                        self._thread = None
                        return self._set(state=STOPPED, reason=None)
                    self._set(state=STARTING)
        finally:
            with self._cond:
                if self._thread is threading.current_thread():
                    self._wanted, self._ending, self._thread = False, False, None
                    if self._status.state not in (FAILED, STOPPED):
                        self._status = self._status._replace(state=FAILED, reason=self._status.reason or "internal",
                                                             url=None, token=None, server_pid=None, sidecar_pid=None)
                    self._cond.notify_all()

    def _run(self, procs, ready_at):
        """One run of the processes until one exits (_Ended) or they are to stop (_Stopped); procs gets each process by name
        as it starts, ready_at the monotonic time all were ready."""
        raise NotImplementedError

    def _wait(self, seconds):
        with self._cond:
            if self._cond.wait_for(self._off, seconds):
                raise _Stopped

    def _await(self, procs, name, port, token, ready, limit):
        """Returns once /health of the process name on port answers a body for which ready(body); _Ended after limit
        seconds."""
        deadline = time.monotonic() + limit
        while True:
            self._check_exits(procs)
            body = health(f"http://{HOST}:{port}", token, self.HEALTH_S)
            if body is not None and ready(body):
                return
            lines = _output(procs[name])
            # The gsv sidecar listens before it warms up, so a warm-up that died leaves it up and never ready. Python
            # logs a thread that ended in an exception as 'Exception in thread <name>:' and its traceback.
            thread = next((i for i, line in enumerate(lines) if line.startswith("Exception in thread ")), None)
            died = thread is not None and _exception(lines[thread:]) is not None
            if died or time.monotonic() >= deadline:
                raise _Ended(f"{name}_not_ready{_cause(lines)}", final=True, stage="startup",
                             **self._ends(procs[name], "crashed" if died else "timed_out"))
            self._wait(self.READY_POLL_S)

    def _watch(self, procs, ready_at, url, token=None):
        """The rest of a run whose processes are ready, serving at url."""
        ready_at.append(time.monotonic())
        with self._cond:
            if self._off():
                raise _Stopped
            self._hung = self.heard = False
            self._set(state=READY, reason=None, url=url, token=token)
        while True:
            self._wait(self.POLL_S)
            self._check_exits(procs)
            if self._hung:
                raise _Ended("server_unresponsive", stage="running", **self._ends(self._proc, "timed_out"))
            if self._idle():
                self.on_idle()
                raise _Stopped  # a line that began meanwhile has the processes run again

    def _idle(self):
        """Whether the idle time is over; a clause from then on starts the processes again."""
        idle_s, awaited = self.idle_s(), self.awaited()
        with self._cond:
            if awaited:
                self._used = time.monotonic()
            over = idle_s is not None and not self._streams and time.monotonic() - self._used >= idle_s
            if over:
                self._wanted = False
                self._set(state=STOPPED, url=None, token=None)
            return over

    def _spawn(self, name, argv, env):
        """The process of argv, run in root/work with env, its output appended to root/logs/<name>.out."""
        out = self.root / "logs" / f"{name}.out"
        fd = open_private_file(out, os.O_WRONLY | os.O_CREAT | os.O_APPEND)
        try:
            if os.fstat(fd).st_size > OUT_CAP:
                os.ftruncate(fd, 0)
            # Windows' O_APPEND is the C runtime's, not the handle's: the process would write from the file's start.
            start = os.lseek(fd, 0, os.SEEK_END)
            try:
                proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=fd, stderr=subprocess.STDOUT, env=env,
                                        cwd=self.root / "work", close_fds=True, **new_group_options())
            except OSError as error:
                raise _Ended(f"{name}_unavailable: {type(error).__name__}", final=True, stage="launch", error=error) from error
        finally:
            os.close(fd)
        proc.out_path, proc.out_start, proc.began = out, start, time.monotonic()
        self._proc = proc
        try:
            track_group(proc)
        except BaseException:
            proc.kill()
            proc.wait()
            raise
        return proc

    def _check_exits(self, procs):
        for name, proc in procs.items():
            code = proc.poll()
            if code is not None:
                raise _Ended(f"{name}_exited: {code}{_cause(_output(proc))}", stage="running" if self.status().state == READY else "startup",
                             exit=code, **self._ends(proc, "crashed"))


def component_version(path):
    """The version of the installed component that path is a file of (components.store), None of one the app itself brings."""
    payload = next((parent for parent in Path(path).parents if parent.name == "payload"), None)
    return payload.parent.name if payload is not None else None


def _free_port():
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        return sock.getsockname()[1]


def _output(proc):
    """The lines proc wrote since it started, at most the last OUT_CAP bytes of them."""
    try:
        with open(proc.out_path, "rb") as file:
            file.seek(max(proc.out_start, file.seek(0, os.SEEK_END) - OUT_CAP))
            return file.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return []


def _exception(lines):
    """The exception line ('ModuleNotFoundError: No module named ...') of the last traceback in lines, None without
    one."""
    starts = [i for i, line in enumerate(lines) if line.startswith("Traceback (most recent call last):")]
    if not starts:
        return None
    return next((line.strip() for line in lines[starts[-1] + 1:] if line.strip() and not line[0].isspace()), None)


def _cause(lines):
    """': <the exception line of the last traceback in lines, else their last line>', or '' when they are empty."""
    last = _exception(lines) or next((line.strip() for line in reversed(lines) if line.strip()), "")
    return f": {last[:200]}" if last else ""


def _terminate(proc, wait_s):
    try:
        try:
            signal_group(proc)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            proc.wait(timeout=wait_s)
        except subprocess.TimeoutExpired:
            try:
                signal_group(proc, force=True)
            except (ProcessLookupError, PermissionError):
                pass
            try:
                proc.wait(timeout=wait_s)
            except subprocess.TimeoutExpired:
                logging.getLogger(__name__).warning("local engine process %s outlived SIGKILL", proc.pid)
    finally:
        release_group(proc)
