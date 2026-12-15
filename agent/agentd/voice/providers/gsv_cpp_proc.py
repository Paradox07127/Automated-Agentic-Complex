"""The local gsv.cpp engine's two processes: text_sidecar.py (G2P over HTTP) and gsv_server (synthesis over HTTP), both
on free loopback ports, started, watched, restarted and stopped from one supervisor thread.

Order: the sidecar, then gsv_server --list-devices once per agentd while the sidecar starts, then gsv_server
pointed at the sidecar without waiting for it; ready once the sidecar's /health says ready and gsv_server's says its
engine is ready and the sidecar answers. Either one exiting restarts both after a backoff;
too many crashes in a row, a /health that never turns ready or a program that cannot be started is final (failed)
until the next start(). Both get agentd's pid as --parent-pid and exit when agentd does."""
from collections import namedtuple
import http.client
import json
import logging
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import threading
import time

from infra.platform import (child_environment, make_private_dir, new_group_options, open_private_file, plain_path,
                            release_group, signal_group, track_group)
from voice.speech import connect

STARTING, READY, FAILED, STOPPED = "starting", "ready", "failed", "stopped"
HOST = "127.0.0.1"
LIST_S = 30.0  # seconds for gsv_server --list-devices
_LISTINGS = {}  # (argv, root) -> list_devices' output
_LISTINGS_LOCK = threading.Lock()

# state: one of the four above; reason: why it failed, or what the restart under way follows; url and token: the
# running gsv_server's, None until ready.
GsvCppStatus = namedtuple("GsvCppStatus", "state reason url token device server_pid sidecar_pid")

# One line per GPU in `gsv_server --list-devices` (gsv_server.cpp:563-566): its ordinal, GPU or iGPU, and memory.
_DEVICE_LINE = re.compile(r"^\s*#(\d+)\s+(GPU|iGPU)\s+.*\(([\d.]+)/([\d.]+) GiB free\)\s*$")


def choose_device(listing):
    """The --device for gsv_server from its --list-devices output: the discrete GPU with the most memory, else the
    first integrated one, else cpu. A plain --device vulkan takes GPU #0, which can be the iGPU next to a dGPU."""
    gpus = []
    for line in listing.splitlines():
        match = _DEVICE_LINE.match(line)
        if match:
            gpus.append((match.group(2) == "GPU", float(match.group(4)), -int(match.group(1))))
    if not gpus:
        return "cpu"
    # "gpu:N" names GPU #N on any ggml backend (gsv_device.h:7-10).
    return f"gpu:{-max(gpus)[2]}"


def slow_device(listing):
    """Whether gsv_server speaks slowly on the device choose_device picks from listing: anything but a discrete NVIDIA
    GPU or Apple silicon, so the cpu, an integrated GPU and AMD's or Intel's discrete ones."""
    device = choose_device(listing)
    for line in listing.splitlines():
        match = _DEVICE_LINE.match(line)
        if match and device == f"gpu:{match.group(1)}":
            return not ((match.group(2) == "GPU" and "NVIDIA" in line) or re.search(r"\bApple\b", line))
    return True


def list_devices(argv, root, env):
    """The output of gsv_server --list-devices (argv) run in root/work, "" when it timed out; for one argv and root
    only the first call runs it, so VoiceSpeed and every GsvCppProcesses a rebuilt provider makes share it. OSError
    when gsv_server cannot be started."""
    key = (tuple(argv), str(root))
    with _LISTINGS_LOCK:
        if key not in _LISTINGS:
            try:
                done = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, timeout=LIST_S, env=env,
                                      cwd=root / "work", **new_group_options())
                _LISTINGS[key] = done.stdout.decode("utf-8", "replace")
            except subprocess.TimeoutExpired:
                logging.getLogger(__name__).warning("gsv_server --list-devices timed out; using the cpu")
                _LISTINGS[key] = ""
        return _LISTINGS[key]


def _environment(root, extra):
    """The environment of gsv_server and the text sidecar run under root, with extra added."""
    env = child_environment(root / "tmp")
    env.setdefault("OPENBLAS_NUM_THREADS", "1")
    env.setdefault("OMP_NUM_THREADS", "2")
    env.setdefault("ORT_NUM_THREADS", "2")
    env.update(extra)
    return env


class VoiceSpeed:
    """Whether the local engine would speak slowly on this machine (slow_device), from one gsv_server --list-devices run
    at the first ask that may list, kept for agentd's life."""

    def __init__(self, server_bin, state_dir):
        self.server_bin = Path(server_bin).absolute()
        self.root = Path(state_dir).absolute() / "gsv_cpp"
        self._lock = threading.Lock()
        self._listed = False
        self._slow = None

    def slow(self, list_now=False):
        """True or False once listed; None before, or when gsv_server cannot be run. list_now: list if not yet."""
        if list_now:
            with self._lock:
                if not self._listed:
                    self._slow = self._judge()
                    self._listed = True
        return self._slow

    def _argv(self, *args):
        return [plain_path(self.server_bin), *args]

    def _environment(self):
        return _environment(self.root, {})

    def _judge(self):
        for directory in (self.root, self.root / "work", self.root / "tmp"):
            make_private_dir(directory)
        try:
            listing = list_devices(self._argv("--list-devices"), self.root, self._environment())
        except OSError as error:
            logging.getLogger(__name__).warning("gsv_server --list-devices: %s", type(error).__name__)
            return None
        return slow_device(listing)  # a timed-out listing is "", the cpu gsv_server then runs on


class _Ended(Exception):
    """The run is over: final says whether to fail instead of restarting."""

    def __init__(self, reason, final=False):
        super().__init__(reason)
        self.reason = reason
        self.final = final


class _Stopped(Exception):
    pass


class GsvCppProcesses:
    POLL_S = 0.5
    READY_POLL_S = 0.05  # seconds between /health asks while a process starts
    HEALTH_S = 1.0  # seconds for one GET /health
    SIDECAR_READY_S = 180.0  # the sidecar's own /g2p waits as long for its warm-up (text_sidecar.py:163)
    SERVER_READY_S = 300.0  # gsv_server loads the default voice before it listens (gsv_server.cpp:602-611)
    BACKOFF_S = 1.0  # the wait before the first restart, doubled for each further crash in a row
    BACKOFF_MAX_S = 30.0
    MAX_CRASHES = 5  # crashes in a row that make the engine failed
    STABLE_S = 60.0  # seconds ready after which a crash no longer counts as in a row
    TERM_S = 2.0  # seconds a stopped process gets before it is killed
    OUT_CAP = 1 << 20  # a process's stdout log is emptied at a start once it is larger

    def __init__(self, server_bin, sidecar_python, sidecar_script, *, models_dir, library_dir, state_dir, env=None):
        """models_dir: the base model directory (--models); library_dir: the character library root, where voices'
        reference audio lives. Both are --allow-path. state_dir: agentd's; logs, the working directory and the
        temporary directory go under its gsv_cpp/. env: variables added to both processes' environment (the
        sidecar's GSV_G2PW_MODEL, GSV_BERT_DIR, NLTK_DATA and the like)."""
        # Absolute, as the children run in root/work; not resolved, which would leave a venv by its python's symlink.
        self.server_bin = Path(server_bin).absolute()
        self.sidecar_python = Path(sidecar_python).absolute()
        self.sidecar_script = Path(sidecar_script).absolute()
        self.models_dir = Path(models_dir).absolute()
        self.library_dir = Path(library_dir).absolute()
        self.root = Path(state_dir).absolute() / "gsv_cpp"
        self.env = dict(env or {})
        self._life = threading.Lock()  # held through stop(); a start() meanwhile does nothing
        self._cond = threading.Condition()
        self._status = GsvCppStatus(STOPPED, None, None, None, None, None, None)
        self._thread = None
        self._stop = None
        self._device = None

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
        """Starts the supervisor unless it runs or a stop() is under way; returns at once."""
        if not self._life.acquire(blocking=False):
            return
        try:
            with self._cond:
                if self._thread is not None and self._thread.is_alive():
                    return
                self._stop = threading.Event()
                self._set(state=STARTING, reason=None, url=None, token=None, server_pid=None, sidecar_pid=None)
                self._thread = threading.Thread(target=self._supervise, args=(self._stop,),
                                                name="gsv-cpp-supervisor", daemon=True)
                self._thread.start()
        finally:
            self._life.release()

    def stop(self):
        """Stops both processes and waits until they have exited."""
        with self._life:
            with self._cond:
                thread, self._thread = self._thread, None
                if self._stop is not None:
                    self._stop.set()
            if thread is not None:
                thread.join()
            with self._cond:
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
                    for name in ("server", "sidecar"):
                        if name in procs:
                            _terminate(procs[name], self.TERM_S)
                    self._set(server_pid=None, sidecar_pid=None)
                if ready_at and time.monotonic() - ready_at[0] >= self.STABLE_S:
                    crashes = 0
                crashes += 1
                if crashes >= self.MAX_CRASHES:
                    raise _Ended(f"crash_loop: {reason}", final=True)
                logging.getLogger(__name__).warning("gsv.cpp restarts after %s", reason)
                self._set(state=STARTING, reason=reason)
                if stop.wait(min(self.BACKOFF_S * 2 ** (crashes - 1), self.BACKOFF_MAX_S)):
                    raise _Stopped
        except _Stopped:
            pass
        except _Ended as ended:
            logging.getLogger(__name__).warning("gsv.cpp failed: %s", ended.reason)
            self._set(state=FAILED, reason=ended.reason)
        except Exception as error:
            logging.getLogger(__name__).exception("gsv.cpp supervisor failed")
            self._set(state=FAILED, reason=f"internal: {type(error).__name__}")

    def _run(self, stop, procs, ready_at):
        """One run of both processes until one exits (_Ended) or stop (_Stopped); procs gets each process as it
        starts, ready_at the monotonic time both were ready."""
        sidecar_port = _free_port()
        procs["sidecar"] = self._spawn("sidecar", [
            plain_path(self.sidecar_python), "-I", "-B", "-X", "utf8", plain_path(self.sidecar_script),
            "--host", HOST, "--port", str(sidecar_port), "--parent-pid", str(os.getpid())])
        self._set(sidecar_pid=procs["sidecar"].pid)
        if self._device is None:
            self._device = choose_device(self._list_devices())
            self._set(device=self._device)
        # gsv_server loads its default voice without the sidecar and only logs whether it answers
        # (gsv_server.cpp:602-629); its /health asks it each time (:945). The sidecar listens before it warms up
        # (text_sidecar.py:217-218).
        port, token = _free_port(), secrets.token_urlsafe(32)
        procs["server"] = self._spawn("server", self._server_argv(
            "--models", plain_path(self.models_dir), "--device", self._device, "--host", HOST, "--port", str(port),
            "--sidecar", f"{HOST}:{sidecar_port}", "--token", token,
            "--allow-path", plain_path(self.models_dir), "--allow-path", plain_path(self.library_dir),
            "--log-dir", plain_path(self.root / "logs"), "--parent-pid", str(os.getpid())))
        self._set(server_pid=procs["server"].pid)
        self._await(stop, procs, sidecar_port, lambda body: body.get("ok") is True and body.get("ready") is True,
                    self.SIDECAR_READY_S, "sidecar")
        self._await(stop, procs, port, lambda body: body.get("ok") is True and body.get("engine") == "ready"
                    and body.get("sidecar") is True, self.SERVER_READY_S, "server")
        ready_at.append(time.monotonic())
        self._set(state=READY, reason=None, url=f"http://{HOST}:{port}", token=token)
        while not stop.wait(self.POLL_S):
            self._check_exits(procs)
        raise _Stopped

    def _server_argv(self, *args):
        return [plain_path(self.server_bin), *args]

    def _list_devices(self):
        try:
            return list_devices(self._server_argv("--list-devices"), self.root, self._environment())
        except OSError as error:
            raise _Ended(f"server_unavailable: {type(error).__name__}", final=True) from error

    def _environment(self):
        return _environment(self.root, self.env)

    def _spawn(self, name, argv):
        out = self.root / "logs" / f"{name}.out"
        fd = open_private_file(out, os.O_WRONLY | os.O_CREAT | os.O_APPEND)
        try:
            if os.fstat(fd).st_size > self.OUT_CAP:
                os.ftruncate(fd, 0)
            # Windows' O_APPEND is the C runtime's, not the handle's: the process would write from the file's start.
            start = os.lseek(fd, 0, os.SEEK_END)
            try:
                proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=fd, stderr=subprocess.STDOUT,
                                        env=self._environment(), cwd=self.root / "work", close_fds=True,
                                        **new_group_options())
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

    def _await(self, stop, procs, port, ready, limit, name):
        deadline = time.monotonic() + limit
        while True:
            self._check_exits(procs)
            body = self._health(port)
            if body is not None and ready(body):
                return
            lines = _output(procs[name])
            # The sidecar listens before it warms up, so a warm-up that died leaves it up and never ready.
            if time.monotonic() >= deadline or _thread_died(lines):
                raise _Ended(f"{name}_not_ready{_cause(lines)}", final=True)
            if stop.wait(self.READY_POLL_S):
                raise _Stopped

    def _check_exits(self, procs):
        for name, proc in procs.items():
            code = proc.poll()
            if code is not None:
                raise _Ended(f"{name}_exited: {code}{_cause(_output(proc))}")

    def _health(self, port):
        """The JSON body of GET /health, or None when it does not answer 200 with an object."""
        conn = connect("http", HOST, port, self.HEALTH_S)
        try:
            conn.request("GET", "/health")
            response = conn.getresponse()
            if response.status != 200:
                return None
            body = json.loads(response.read())
            return body if isinstance(body, dict) else None
        except (OSError, http.client.HTTPException, ValueError):
            return None
        finally:
            conn.close()


def _free_port():
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        return sock.getsockname()[1]


def _output(proc):
    """The lines proc wrote since it started, at most the last OUT_CAP bytes of them."""
    try:
        with open(proc.out_path, "rb") as file:
            file.seek(max(proc.out_start, file.seek(0, os.SEEK_END) - GsvCppProcesses.OUT_CAP))
            return file.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return []


def _thread_died(lines):
    """Whether a Python thread ended in an exception, which Python logs as 'Exception in thread <name>:' and its
    traceback, and the exception's line is written yet."""
    starts = [i for i, line in enumerate(lines) if line.startswith("Exception in thread ")]
    return bool(starts) and _exception(lines[starts[0]:]) is not None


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
                logging.getLogger(__name__).warning("gsv.cpp process %s outlived SIGKILL", proc.pid)
    finally:
        release_group(proc)
