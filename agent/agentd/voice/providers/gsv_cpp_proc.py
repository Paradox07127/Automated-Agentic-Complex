"""The local gsv.cpp engine's two processes: text_sidecar.py (G2P over HTTP) and gsv_server (synthesis over HTTP), both
on free loopback ports under one Supervisor. The sidecar starts first, then gsv_server pointed at it without waiting for
it. Both get agentd's pid as --parent-pid and exit when agentd does."""
from collections import namedtuple
import logging
import os
from pathlib import Path
import re
import secrets
import threading

from infra.platform import child_environment, plain_path
from voice.providers.local_proc import HOST, STOPPED, Supervisor, _Ended, _free_port, component_version, listing

# device: the --device gsv_server runs on, None until listed; url and token: the running gsv_server's, None until ready.
GsvCppStatus = namedtuple("GsvCppStatus", "state reason url token device server_pid sidecar_pid")

# One line per GPU in `gsv_server --list-devices` (gsv_server.cpp:563-566): its ordinal, GPU or iGPU, and memory.
_DEVICE_LINE = re.compile(r"^\s*#(\d+)\s+(GPU|iGPU)\s+.*\(([\d.]+)/([\d.]+) GiB free\)\s*$")


def choose_device(listed):
    """(gsv_server's --device from its --list-devices output, whether it speaks slowly there): the discrete GPU with the
    most memory, else the first integrated one, else cpu."""
    gpus = [(match[2] == "GPU", float(match[4]), -int(match[1]), line)
            for line in listed.splitlines() if (match := _DEVICE_LINE.match(line))]
    if not gpus:
        return "cpu", True
    discrete, _, ordinal, line = max(gpus)
    # "gpu:N" names GPU #N on any ggml backend (gsv_device.h:7-10).
    return f"gpu:{-ordinal}", slow_card(discrete, line)


def slow_card(discrete, text):
    """Whether a local voice engine speaks slowly on the card that text describes: anything but a discrete NVIDIA GPU or
    Apple silicon."""
    return not (discrete and "NVIDIA" in text or re.search(r"\bApple\b", text))


def server_ready(body):
    return body.get("ok") is True and body.get("engine") == "ready" and body.get("sidecar") is True


class VoiceSpeed:
    """Whether the local engine would speak slowly on this machine, from one device listing kept for agentd's life."""
    FOLDER = "gsv_cpp"

    def __init__(self, server_bin, state_dir):
        self.server_bin, self.root = Path(server_bin).absolute(), Path(state_dir).absolute() / self.FOLDER
        self._lock = threading.Lock()
        self._slow = None

    def slow(self, list_now=False):
        """True or False once listed; None before, or while the listing fails. list_now: list if not yet."""
        if list_now:
            with self._lock:
                if self._slow is None:
                    try:
                        listed = listing([plain_path(self.server_bin), "--list-devices"], self.root,
                                         child_environment(self.root / "tmp"))
                    except OSError as error:
                        logging.getLogger(__name__).warning("%s --list-devices: %s", self.server_bin.name,
                                                            type(error).__name__)
                        listed = None
                    self._slow = None if listed is None else self._judge(listed)
        return self._slow

    def _judge(self, listed):
        return choose_device(listed)[1]


class GsvCppProcesses(Supervisor):
    NAME = "gsv.cpp"
    SIDECAR_READY_S = 180.0  # the sidecar's own /g2p waits as long for its warm-up (text_sidecar.py:163)
    SERVER_READY_S = 300.0  # gsv_server loads the default voice before it listens (gsv_server.cpp:602-611)

    def __init__(self, server_bin, sidecar_python, sidecar_script, *, models_dir, library_dir, state_dir, env, idle_s):
        """models_dir: the base model directory; library_dir: the character library root, where voices' reference audio
        lives; env: variables added to both processes' environment."""
        super().__init__(Path(state_dir).absolute() / "gsv_cpp",
                         GsvCppStatus(STOPPED, None, None, None, None, None, None), idle_s)
        # Absolute, as the children run in root/work; not resolved, which would leave a venv by its python's symlink.
        self.server = Path(server_bin).absolute()
        self.sidecar_python = Path(sidecar_python).absolute()
        self.sidecar_script = Path(sidecar_script).absolute()
        self.models_dir = Path(models_dir).absolute()
        self.library_dir = Path(library_dir).absolute()
        self.env = env

    def engine(self):
        device = self.status().device
        return {"version": component_version(self.server), "device": device and device.split(":")[0]}

    def _run(self, procs, ready_at):
        sidecar_port = _free_port()
        env = {"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "2", "ORT_NUM_THREADS": "2",
               **child_environment(self.root / "tmp"), **self.env}
        procs["sidecar"] = self._spawn("sidecar", [
            plain_path(self.sidecar_python), "-I", "-B", "-X", "utf8", plain_path(self.sidecar_script),
            "--host", HOST, "--port", str(sidecar_port), "--parent-pid", str(os.getpid())], env)
        self._set(sidecar_pid=procs["sidecar"].pid)
        device = self.status().device
        if device is None:
            try:
                listed = listing(self._server_argv("--list-devices"), self.root, env)
            except OSError as error:
                raise _Ended(f"server_unavailable: {type(error).__name__}", final=True, stage="launch", error=error) from error
            device = choose_device(listed or "")[0]  # a failed listing leaves these processes on the cpu
            self._set(device=device)
        port, token = _free_port(), secrets.token_urlsafe(32)
        procs["server"] = self._spawn("server", self._server_argv(
            "--models", plain_path(self.models_dir), "--device", device, "--host", HOST,
            "--port", str(port), "--sidecar", f"{HOST}:{sidecar_port}", "--token", token,
            "--allow-path", plain_path(self.models_dir), "--allow-path", plain_path(self.library_dir),
            "--log-dir", plain_path(self.root / "logs"), "--parent-pid", str(os.getpid())), env)
        self._set(server_pid=procs["server"].pid)
        self._await(procs, "sidecar", sidecar_port, None,
                    lambda body: body.get("ok") is True and body.get("ready") is True, self.SIDECAR_READY_S)
        self._await(procs, "server", port, None, server_ready, self.SERVER_READY_S)
        self._watch(procs, ready_at, f"http://{HOST}:{port}", token)

    def _server_argv(self, *args):
        return [plain_path(self.server), *args]
