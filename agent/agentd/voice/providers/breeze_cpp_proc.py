"""The local Breeze engine's process: breeze-server (synthesis over HTTP) on a free loopback port, started, watched,
restarted and stopped from one supervisor thread.

breeze-server loads its model and warms up by itself, logging a failed warm-up only; it is ready once its /health says
the model is loaded. Every route, /health too, takes the run's token. Its exit restarts it after a backoff; too many
crashes in a row, a /health that never says loaded or a program that cannot be started is final (failed) until the next
start(). It gets agentd's pid as --parent-pid and exits when agentd does."""
from collections import namedtuple
import http.client
import json
import logging
import os
from pathlib import Path
import re
import secrets
import subprocess
import threading
import time

from infra.platform import (child_environment, make_private_dir, new_group_options, open_private_file, plain_path,
                            track_group)
from voice.providers.gsv_cpp_proc import VoiceSpeed, slow_card
from voice.providers.local_proc import (FAILED, HOST, OUT_CAP, READY, STARTING, STOPPED, _cause, _Ended, _free_port,
                                        _output, _Stopped, _terminate)
from voice.speech import auth_headers, connect

LIST_S = 30.0  # seconds for breeze-server --list-devices

# The fields of GsvCppStatus, so the code around a local engine reads either; breeze-server has no sidecar.
BreezeCppStatus = namedtuple("BreezeCppStatus", "state reason url token device server_pid sidecar_pid")
# One device of `breeze-server --list-devices`: its ggml type (CPU, GPU, iGPU, ACCEL, META), name and description, and
# its free and total memory in GiB.
Device = namedtuple("Device", "type name description free_gib total_gib")
_DEVICE_LINE = re.compile(r"^(\S+)\s+(\S+)\s+(.*?)\s+\(([\d.]+)/([\d.]+) GiB free\)\s*$")


def list_devices(server, state_dir):
    """The devices breeze-server can run on, as `server --list-devices` run under state_dir's breeze_cpp/work prints
    them; [] when it timed out or failed. OSError when it cannot be started. breeze-server runs on the first GPU, else
    the first iGPU, else the CPU."""
    root = Path(state_dir).absolute() / "breeze_cpp"
    for directory in (root, root / "work", root / "tmp"):
        make_private_dir(directory)
    try:
        done = subprocess.run([plain_path(Path(server).absolute()), "--list-devices"], stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=LIST_S, env=child_environment(root / "tmp"),
                              cwd=root / "work", **new_group_options())
    except subprocess.TimeoutExpired:
        logging.getLogger(__name__).warning("breeze-server --list-devices timed out")
        return []
    if done.returncode != 0:
        logging.getLogger(__name__).warning("breeze-server --list-devices exited %s", done.returncode)
        return []
    devices = []
    for line in done.stdout.decode("utf-8", "replace").splitlines():
        match = _DEVICE_LINE.match(line)
        if match:
            devices.append(Device(*match.group(1, 2, 3), float(match.group(4)), float(match.group(5))))
    return devices


def run_device(devices):
    """The device of list_devices' devices breeze-server runs on: its first GPU, else its first iGPU; None for the
    CPU."""
    return next((d for kind in ("GPU", "iGPU") for d in devices if d.type == kind), None)


class BreezeSpeed(VoiceSpeed):
    """VoiceSpeed for breeze-server: slow on the CPU, else as slow_card judges the card it runs on."""

    def __init__(self, server, state_dir):
        super().__init__(server, state_dir)
        self.state_dir = state_dir

    def _judge(self):
        try:
            card = run_device(list_devices(self.server_bin, self.state_dir))
        except OSError as error:
            logging.getLogger(__name__).warning("breeze-server --list-devices: %s", type(error).__name__)
            return None
        return card is None or slow_card(card.type, f"{card.name} {card.description}")


class BreezeCppProcesses:
    POLL_S = 0.5
    READY_POLL_S = 0.05  # seconds between /health asks while the server starts
    HEALTH_S = 1.0  # seconds for one GET /health
    READY_S = 300.0  # breeze-server loads its model and warms up before /health says loaded
    BACKOFF_S = 1.0  # the wait before the first restart, doubled for each further crash in a row
    BACKOFF_MAX_S = 30.0
    MAX_CRASHES = 5  # crashes in a row that make the engine failed
    STABLE_S = 60.0  # seconds ready after which a crash no longer counts as in a row
    TERM_S = 2.0  # seconds a stopped process gets before it is killed

    def __init__(self, server, model_path, state_dir):
        """server: the breeze-server program; model_path: the GGUF it runs; state_dir: agentd's, under whose breeze_cpp/
        go the logs, the working directory and the temporary directory."""
        # Absolute, as the server runs in root/work.
        self.server = Path(server).absolute()
        self.model_path = Path(model_path).absolute()
        self.root = Path(state_dir).absolute() / "breeze_cpp"
        self._life = threading.Lock()  # held through a stop; a start() meanwhile does nothing
        self._cond = threading.Condition()
        self._status = BreezeCppStatus(STOPPED, None, None, None, None, None, None)
        self._thread = None
        self._stop = None
        self._unloaded = False  # unload() holds the server off until load()
        self._closed = False  # close() holds it off for good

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
        """Starts the supervisor unless it runs, a stop is under way, the model is unloaded or the processes are closed;
        returns at once."""
        if not self._life.acquire(blocking=False):
            return
        try:
            with self._cond:
                if self._closed or self._unloaded or self._thread is not None and self._thread.is_alive():
                    return
                self._stop = threading.Event()
                self._set(state=STARTING, reason=None, url=None, token=None, server_pid=None)
                self._thread = threading.Thread(target=self._supervise, args=(self._stop,),
                                                name="breeze-cpp-supervisor", daemon=True)
                self._thread.start()
        finally:
            self._life.release()

    def stop(self):
        """Stops the server and waits until it has exited."""
        with self._life:
            self._halt()

    def close(self):
        """Stops the server as stop() does, for good: no start() runs it again."""
        with self._life:
            self._closed = True
            self._halt()

    def set_model(self, path):
        """Runs the model at path from now on: a running server is stopped first, as a graphics card may not hold two
        models, and started again on it."""
        with self._life:
            running = self.status().state != STOPPED
            self._halt()
            self.model_path = Path(path).absolute()
        if running:
            self.start()

    def unload(self):
        """Stops the server, freeing the memory its model holds, and keeps it stopped (reason unloaded) until load()."""
        with self._life:
            self._unloaded = True
            self._halt(reason="unloaded")

    def load(self):
        """Ends an unload(); starts nothing, as the caller knows whether the server should run."""
        with self._life:
            self._unloaded = False

    def _halt(self, reason=None):
        with self._cond:
            thread, self._thread = self._thread, None
            if self._stop is not None:
                self._stop.set()
        if thread is not None:
            thread.join()
        self._set(state=STOPPED, reason=reason, url=None, token=None, server_pid=None)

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
                    if "server" in procs:
                        _terminate(procs["server"], self.TERM_S)
                    self._set(server_pid=None)
                if ready_at and time.monotonic() - ready_at[0] >= self.STABLE_S:
                    crashes = 0
                crashes += 1
                if crashes >= self.MAX_CRASHES:
                    raise _Ended(f"crash_loop: {reason}", final=True)
                logging.getLogger(__name__).warning("breeze-server restarts after %s", reason)
                self._set(state=STARTING, reason=reason)
                if stop.wait(min(self.BACKOFF_S * 2 ** (crashes - 1), self.BACKOFF_MAX_S)):
                    raise _Stopped
        except _Stopped:
            pass
        except _Ended as ended:
            logging.getLogger(__name__).warning("breeze-server failed: %s", ended.reason)
            self._set(state=FAILED, reason=ended.reason)
        except Exception as error:
            logging.getLogger(__name__).exception("breeze-server supervisor failed")
            self._set(state=FAILED, reason=f"internal: {type(error).__name__}")

    def _run(self, stop, procs, ready_at):
        """One run of the server until it exits (_Ended) or stop (_Stopped); procs gets it as it starts, ready_at the
        monotonic time it was ready."""
        port, token = _free_port(), secrets.token_urlsafe(32)
        # No --webui, --cors or --voices-dir: references are registered in memory only. --split-chars 0: each clause
        # comes whole.
        procs["server"] = self._spawn([
            plain_path(self.server), plain_path(self.model_path), "--host", HOST, "--port", str(port), "--ws-port", "-1",
            "--split-chars", "0", "--parallel", "1", "--token", token, "--parent-pid", str(os.getpid())])
        self._set(server_pid=procs["server"].pid)
        deadline = time.monotonic() + self.READY_S
        while not self._loaded(port, token):
            self._check_exits(procs)
            if time.monotonic() >= deadline:
                raise _Ended(f"server_not_ready{_cause(_output(procs['server']))}", final=True)
            if stop.wait(self.READY_POLL_S):
                raise _Stopped
        ready_at.append(time.monotonic())
        self._set(state=READY, reason=None, url=f"http://{HOST}:{port}", token=token)
        while not stop.wait(self.POLL_S):
            self._check_exits(procs)
        raise _Stopped

    def _spawn(self, argv):
        out = self.root / "logs" / "server.out"
        fd = open_private_file(out, os.O_WRONLY | os.O_CREAT | os.O_APPEND)
        try:
            if os.fstat(fd).st_size > OUT_CAP:
                os.ftruncate(fd, 0)
            # Windows' O_APPEND is the C runtime's, not the handle's: the process would write from the file's start.
            start = os.lseek(fd, 0, os.SEEK_END)
            try:
                proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=fd, stderr=subprocess.STDOUT,
                                        env=child_environment(self.root / "tmp"), cwd=self.root / "work",
                                        close_fds=True, **new_group_options())
            except OSError as error:
                raise _Ended(f"server_unavailable: {type(error).__name__}", final=True) from error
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
        code = procs["server"].poll()
        if code is not None:
            raise _Ended(f"server_exited: {code}{_cause(_output(procs['server']))}")

    def _loaded(self, port, token):
        """Whether GET /health answers 200 with loaded true."""
        conn = connect("http", HOST, port, self.HEALTH_S)
        try:
            conn.request("GET", "/health", headers=auth_headers(token))
            response = conn.getresponse()
            body = json.loads(response.read()) if response.status == 200 else None
        except (OSError, http.client.HTTPException, ValueError):
            return False
        finally:
            conn.close()
        return isinstance(body, dict) and body.get("loaded") is True
