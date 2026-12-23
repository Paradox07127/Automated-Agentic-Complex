"""What the supervisors of the local engines' processes share: the Supervisor that starts, watches, restarts and stops
them, a server's device listing, and a GET /health."""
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
    """The run is over: final says whether to fail instead of restarting."""

    def __init__(self, reason, final=False):
        super().__init__(reason)
        self.reason = reason
        self.final = final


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
    """One thread that runs a local engine's processes under root and restarts them when one exits, until stop() or until
    idle_s() seconds pass without a stream, a start() or awaited(); idle_s() is None while they stay. A subclass names them in logs
    (NAME) and runs them once in _run; its status is a namedtuple with state, reason, url, token, server_pid and
    sidecar_pid."""
    NAME = ""
    POLL_S = 0.5
    READY_POLL_S = 0.05  # seconds between /health asks while a process starts
    HEALTH_S = 1.0  # seconds for one GET /health
    BACKOFF_S = 1.0  # the wait before the first restart, doubled for each further crash in a row
    BACKOFF_MAX_S = 30.0
    MAX_CRASHES = 5  # crashes in a row that make the engine failed
    STABLE_S = 60.0  # seconds ready after which a crash no longer counts as in a row
    TERM_S = 2.0  # seconds a stopped process gets before it is killed

    server = None  # the file of an engine whose first start takes long, as the system builds its GPU programs then
    on_idle = staticmethod(lambda: None)  # called once the idle time stopped the processes
    awaited = staticmethod(lambda: False)  # whether a line is on its way, however long it takes: no idle time then
    held = staticmethod(lambda: False)  # whether something else has the graphics card: no start then

    def __init__(self, root, status, idle_s):
        self.root = root
        self.idle_s = idle_s
        self._streams = 0  # clauses under way, waiting for the processes or read from them
        self._used = time.monotonic()  # the last start() or end of a stream
        self._life = threading.Lock()  # held through a stop; a start() meanwhile does nothing
        self._cond = threading.Condition()
        self._status = status
        self._thread = None
        self._stop = None
        self._closed = False  # close() holds the processes off for good

    def status(self):
        with self._cond:
            return self._status

    def wait_for(self, predicate, timeout):
        """The first status for which predicate(status) is true, or None after timeout seconds."""
        with self._cond:
            if self._cond.wait_for(lambda: predicate(self._status), timeout):
                return self._status
            return None

    def stream(self, change):
        """change: 1 as a clause begins, -1 as it ends."""
        with self._cond:
            self._streams += change
            self._used = time.monotonic()
            self._cond.notify_all()

    def start(self):
        """Starts the supervisor unless it runs, a stop is under way or held(); returns at once."""
        self._used = time.monotonic()
        if not self._life.acquire(blocking=False):
            return
        try:
            with self._cond:
                if self._closed or self.held() or self._thread is not None and self._thread.is_alive():
                    return
                self._stop = threading.Event()
                self._set(state=STARTING, reason=None, url=None, token=None, server_pid=None, sidecar_pid=None)
                self._thread = threading.Thread(target=self._supervise, args=(self._stop,),
                                                name=f"{self.NAME}-supervisor", daemon=True)
                self._thread.start()
        finally:
            self._life.release()

    def new(self):
        """Whether the engine file, as it is now, was never ready on this machine."""
        try:
            return (self.root / "ready.txt").read_text(encoding="utf-8") != self._file()
        except OSError:
            return True

    def _file(self):
        info = self.server.stat()
        return f"{self.server}\n{info.st_size}\n{info.st_mtime_ns}\n"

    def stop(self):
        """Stops the processes and waits until they have exited."""
        with self._life:
            self._halt()

    def close(self):
        """stop(), for good: no start() runs them again."""
        with self._life:
            self._closed = True
            self._halt()

    def _halt(self):
        with self._cond:
            thread, self._thread = self._thread, None
            if self._stop is not None:
                self._stop.set()
            self._set(state=STOPPED, url=None, token=None)  # a clause that begins now finds them not ready
        if thread is not None:
            thread.join()
        self._set(state=STOPPED, reason=None, url=None, token=None, server_pid=None, sidecar_pid=None)

    def _set(self, **fields):
        with self._cond:
            self._status = self._status._replace(**fields)
            self._cond.notify_all()

    def _supervise(self, stop):
        crashes = 0
        try:
            for directory in (self.root, self.root / "logs", self.root / "work", self.root / "tmp"):
                make_private_dir(directory)
            while True:
                procs, ready_at = {}, []
                try:
                    self._run(stop, procs, ready_at)
                except _Ended as ended:
                    if ended.final:
                        raise
                    reason = ended.reason
                finally:
                    # Out of READY with its url, so no caller takes the ending run as ready.
                    self._set(state=STOPPED if stop.is_set() else STARTING, url=None, token=None)
                    for name in reversed(procs):  # the last started first
                        _terminate(procs[name], self.TERM_S)
                    self._set(server_pid=None, sidecar_pid=None)
                if ready_at and time.monotonic() - ready_at[0] >= self.STABLE_S:
                    crashes = 0
                crashes += 1
                if crashes >= self.MAX_CRASHES:
                    raise _Ended(f"crash_loop: {reason}", final=True)
                logging.getLogger(__name__).warning("%s restarts after %s", self.NAME, reason)
                self._set(state=STARTING, reason=reason)
                if stop.wait(min(self.BACKOFF_S * 2 ** (crashes - 1), self.BACKOFF_MAX_S)):
                    raise _Stopped
        except _Stopped:
            pass
        except _Ended as ended:
            logging.getLogger(__name__).warning("%s failed: %s", self.NAME, ended.reason)
            self._set(state=FAILED, reason=ended.reason)
        except Exception as error:
            logging.getLogger(__name__).exception("%s supervisor failed", self.NAME)
            self._set(state=FAILED, reason=f"internal: {type(error).__name__}")

    def _run(self, stop, procs, ready_at):
        """One run of the processes until one exits (_Ended) or stop (_Stopped); procs gets each process by name as
        it starts, ready_at the monotonic time all were ready."""
        raise NotImplementedError

    def _await(self, stop, procs, name, port, token, ready, limit):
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
            died = next((i for i, line in enumerate(lines) if line.startswith("Exception in thread ")), None)
            if time.monotonic() >= deadline or died is not None and _exception(lines[died:]) is not None:
                raise _Ended(f"{name}_not_ready{_cause(lines)}", final=True)
            if stop.wait(self.READY_POLL_S):
                raise _Stopped

    def _watch(self, stop, procs, ready_at, url, token=None):
        """The rest of a run whose processes are ready, serving at url."""
        ready_at.append(time.monotonic())
        self._set(state=READY, reason=None, url=url, token=token)
        if self.server is not None and self.new():
            try:
                atomic_write_text(self.root / "ready.txt", self._file())
            except OSError as error:  # she speaks without it; the next start of agentd starts the engine again
                logging.getLogger(__name__).warning("%s ready.txt: %s", self.NAME, type(error).__name__)
        while not stop.wait(self.POLL_S):
            self._check_exits(procs)
            if self._idle():
                stop.set()
                self.on_idle()
        raise _Stopped

    def _idle(self):
        """Whether the idle time is over; a clause from then on finds the processes stopped and starts them again."""
        idle_s, awaited = self.idle_s(), self.awaited()
        with self._cond:
            if awaited:
                self._used = time.monotonic()
            over = idle_s is not None and not self._streams and time.monotonic() - self._used >= idle_s
            if over:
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
                raise _Ended(f"{name}_unavailable: {type(error).__name__}", final=True) from error
        finally:
            os.close(fd)
        proc.out_path, proc.out_start = out, start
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
                raise _Ended(f"{name}_exited: {code}{_cause(_output(proc))}")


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
