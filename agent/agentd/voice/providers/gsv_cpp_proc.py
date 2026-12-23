"""The local gsv.cpp engine's two processes: text_sidecar.py (G2P over HTTP) and gsv_server (synthesis over HTTP), both
on free loopback ports, started, watched, restarted and stopped from one supervisor thread.

Order: the sidecar, then gsv_server --list-devices once per agentd while the sidecar starts, then gsv_server
pointed at the sidecar without waiting for it; ready once the sidecar's /health says ready and gsv_server's says its
engine is ready and the sidecar answers. Either one exiting restarts both after a backoff;
too many crashes in a row, a /health that never turns ready or a program that cannot be started is final (failed)
until the next start(). Both get agentd's pid as --parent-pid and exit when agentd does."""
from collections import namedtuple
import logging
import os
from pathlib import Path
import re
import secrets
import subprocess
import threading
import time

from infra.platform import child_environment, make_private_dir, new_group_options, plain_path
from voice.providers.local_proc import (FAILED, HOST, READY, STARTING, STOPPED, Supervisor, _cause, _Ended, _exception,
                                        _free_port, _output, _Stopped, health)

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


def slow_card(kind, text):
    """Whether a local voice engine speaks slowly on a card of kind (GPU or iGPU) that text describes: anything but a
    discrete NVIDIA GPU or Apple silicon, so an integrated GPU and AMD's or Intel's discrete ones."""
    return not ((kind == "GPU" and "NVIDIA" in text) or re.search(r"\bApple\b", text))


def slow_device(listing):
    """Whether gsv_server speaks slowly on the device choose_device picks from listing: on the cpu, or by slow_card."""
    device = choose_device(listing)
    for line in listing.splitlines():
        match = _DEVICE_LINE.match(line)
        if match and device == f"gpu:{match.group(1)}":
            return slow_card(match.group(2), line)
    return True


def list_devices(argv, root, env):
    """The output of gsv_server --list-devices (argv) run in root/work, None when it timed out or failed; for one argv
    and root it runs until one listing succeeds, so VoiceSpeed and every GsvCppProcesses a rebuilt provider makes
    share it. OSError when gsv_server cannot be started."""
    key = (tuple(argv), str(root))
    with _LISTINGS_LOCK:
        if key not in _LISTINGS:
            try:
                done = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, timeout=LIST_S, env=env,
                                      cwd=root / "work", **new_group_options())
            except subprocess.TimeoutExpired:
                logging.getLogger(__name__).warning("gsv_server --list-devices timed out")
                return None
            if done.returncode != 0:
                logging.getLogger(__name__).warning("gsv_server --list-devices exited %s", done.returncode)
                return None
            _LISTINGS[key] = done.stdout.decode("utf-8", "replace")
        return _LISTINGS[key]


def server_ready(body):
    """Whether gsv_server's /health body says its engine is ready and its sidecar answers."""
    return body.get("ok") is True and body.get("engine") == "ready" and body.get("sidecar") is True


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
    at the first ask that may list and judges a speed, kept for agentd's life."""

    def __init__(self, server_bin, state_dir):
        self.server_bin = Path(server_bin).absolute()
        self.state_dir = state_dir
        self._lock = threading.Lock()
        self._listed = False
        self._slow = None

    def slow(self, list_now=False):
        """True or False once listed; None before, or while _judge cannot tell. list_now: list if not yet."""
        if list_now:
            with self._lock:
                if not self._listed:
                    self._slow = self._judge()
                    self._listed = self._slow is not None
        return self._slow

    def _judge(self):
        root = Path(self.state_dir).absolute() / "gsv_cpp"
        for directory in (root, root / "work", root / "tmp"):
            make_private_dir(directory)
        try:
            listing = list_devices([plain_path(self.server_bin), "--list-devices"], root, _environment(root, {}))
        except OSError as error:
            logging.getLogger(__name__).warning("gsv_server --list-devices: %s", type(error).__name__)
            return None
        return None if listing is None else slow_device(listing)


class GsvCppProcesses(Supervisor):
    NAME = "gsv.cpp"
    SIDECAR_READY_S = 180.0  # the sidecar's own /g2p waits as long for its warm-up (text_sidecar.py:163)
    SERVER_READY_S = 300.0  # gsv_server loads the default voice before it listens (gsv_server.cpp:602-611)

    def __init__(self, server_bin, sidecar_python, sidecar_script, *, models_dir, library_dir, state_dir, env=None):
        """models_dir: the base model directory (--models); library_dir: the character library root, where voices'
        reference audio lives. Both are --allow-path. state_dir: agentd's; logs, the working directory and the
        temporary directory go under its gsv_cpp/. env: variables added to both processes' environment (the
        sidecar's GSV_G2PW_MODEL, GSV_BERT_DIR, NLTK_DATA and the like)."""
        super().__init__(Path(state_dir).absolute() / "gsv_cpp",
                         GsvCppStatus(STOPPED, None, None, None, None, None, None))
        # Absolute, as the children run in root/work; not resolved, which would leave a venv by its python's symlink.
        self.server_bin = Path(server_bin).absolute()
        self.sidecar_python = Path(sidecar_python).absolute()
        self.sidecar_script = Path(sidecar_script).absolute()
        self.models_dir = Path(models_dir).absolute()
        self.library_dir = Path(library_dir).absolute()
        self.env = dict(env or {})
        self._device = None

    def _run(self, stop, procs, ready_at):
        """One run of both processes until one exits (_Ended) or stop (_Stopped); procs gets each process as it
        starts, ready_at the monotonic time both were ready."""
        sidecar_port = _free_port()
        env = _environment(self.root, self.env)
        procs["sidecar"] = self._spawn("sidecar", [
            plain_path(self.sidecar_python), "-I", "-B", "-X", "utf8", plain_path(self.sidecar_script),
            "--host", HOST, "--port", str(sidecar_port), "--parent-pid", str(os.getpid())], env)
        self._set(sidecar_pid=procs["sidecar"].pid)
        if self._device is None:
            try:
                listing = list_devices(self._server_argv("--list-devices"), self.root, env)
            except OSError as error:
                raise _Ended(f"server_unavailable: {type(error).__name__}", final=True) from error
            self._device = choose_device(listing or "")  # a failed listing leaves these processes on the cpu
            self._set(device=self._device)
        # gsv_server loads its default voice without the sidecar and only logs whether it answers
        # (gsv_server.cpp:602-629); its /health asks it each time (:945). The sidecar listens before it warms up
        # (text_sidecar.py:217-218).
        port, token = _free_port(), secrets.token_urlsafe(32)
        procs["server"] = self._spawn("server", self._server_argv(
            "--models", plain_path(self.models_dir), "--device", self._device, "--host", HOST, "--port", str(port),
            "--sidecar", f"{HOST}:{sidecar_port}", "--token", token,
            "--allow-path", plain_path(self.models_dir), "--allow-path", plain_path(self.library_dir),
            "--log-dir", plain_path(self.root / "logs"), "--parent-pid", str(os.getpid())), env)
        self._set(server_pid=procs["server"].pid)
        self._await(stop, procs, sidecar_port, lambda body: body.get("ok") is True and body.get("ready") is True,
                    self.SIDECAR_READY_S, "sidecar")
        self._await(stop, procs, port, server_ready, self.SERVER_READY_S, "server")
        ready_at.append(time.monotonic())
        self._set(state=READY, reason=None, url=f"http://{HOST}:{port}", token=token)
        while not stop.wait(self.POLL_S):
            self._check_exits(procs)
        raise _Stopped

    def _server_argv(self, *args):
        return [plain_path(self.server_bin), *args]

    def _await(self, stop, procs, port, ready, limit, name):
        deadline = time.monotonic() + limit
        while True:
            self._check_exits(procs)
            body = health(f"http://{HOST}:{port}", None, self.HEALTH_S)
            if body is not None and ready(body):
                return
            lines = _output(procs[name])
            # The sidecar listens before it warms up, so a warm-up that died leaves it up and never ready. Python logs
            # a thread that ended in an exception as 'Exception in thread <name>:' and its traceback.
            died = next((i for i, line in enumerate(lines) if line.startswith("Exception in thread ")), None)
            if time.monotonic() >= deadline or died is not None and _exception(lines[died:]) is not None:
                raise _Ended(f"{name}_not_ready{_cause(lines)}", final=True)
            if stop.wait(self.READY_POLL_S):
                raise _Stopped
