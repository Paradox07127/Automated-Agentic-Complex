"""What the supervisors of the local engines' processes share: their states, the Supervisor that starts, watches,
restarts and stops them, how a run ends, a free loopback port, a process's output since it started, the cause it
logged, a GET /health, and ending its process group."""
import http.client
import json
import logging
import os
import socket
import subprocess
import threading
import time
from urllib.parse import urlsplit

from infra.platform import make_private_dir, new_group_options, open_private_file, release_group, signal_group, \
    track_group
from voice.speech import auth_headers, connect

STARTING, READY, FAILED, STOPPED = "starting", "ready", "failed", "stopped"
HOST = "127.0.0.1"
OUT_CAP = 1 << 20  # a process's stdout log is emptied at a start once it is larger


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
    server = urlsplit(url)
    conn = connect(server.scheme, server.hostname, server.port, timeout)
    try:
        conn.request("GET", f"{server.path.rstrip('/')}/health", headers=auth_headers(token))
        response = conn.getresponse()
        body = json.loads(response.read()) if response.status == 200 else None
    except (OSError, http.client.HTTPException, ValueError):
        return None
    finally:
        conn.close()
    return body if isinstance(body, dict) else None


class Supervisor:
    """One supervisor thread that runs a local engine's processes under root, restarts them after a backoff when one
    exits and fails for good after MAX_CRASHES in a row, until stop(). A subclass names them in logs (NAME) and runs
    them once in _run; its status is a namedtuple with state, reason, url, token, server_pid and sidecar_pid."""
    NAME = ""
    POLL_S = 0.5
    READY_POLL_S = 0.05  # seconds between /health asks while a process starts
    HEALTH_S = 1.0  # seconds for one GET /health
    BACKOFF_S = 1.0  # the wait before the first restart, doubled for each further crash in a row
    BACKOFF_MAX_S = 30.0
    MAX_CRASHES = 5  # crashes in a row that make the engine failed
    STABLE_S = 60.0  # seconds ready after which a crash no longer counts as in a row
    TERM_S = 2.0  # seconds a stopped process gets before it is killed

    def __init__(self, root, status):
        self.root = root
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

    def start(self):
        """Starts the supervisor unless it runs, a stop is under way or _held() holds the processes off; returns at
        once."""
        if not self._life.acquire(blocking=False):
            return
        try:
            with self._cond:
                if self._held() or self._thread is not None and self._thread.is_alive():
                    return
                self._stop = threading.Event()
                self._set(state=STARTING, reason=None, url=None, token=None, server_pid=None, sidecar_pid=None)
                self._thread = threading.Thread(target=self._supervise, args=(self._stop,),
                                                name=f"{self.NAME}-supervisor", daemon=True)
                self._thread.start()
        finally:
            self._life.release()

    def stop(self):
        """Stops the processes and waits until they have exited."""
        with self._life:
            self._halt()

    def close(self):
        """Stops the processes as stop() does, for good: no start() runs them again."""
        with self._life:
            self._closed = True
            self._halt()

    def _held(self):
        return self._closed

    def _halt(self, reason=None):
        with self._cond:
            thread, self._thread = self._thread, None
            if self._stop is not None:
                self._stop.set()
        if thread is not None:
            thread.join()
        self._set(state=STOPPED, reason=reason, url=None, token=None, server_pid=None, sidecar_pid=None)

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
    one: the first unindented line after its 'Traceback (most recent call last):'."""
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
