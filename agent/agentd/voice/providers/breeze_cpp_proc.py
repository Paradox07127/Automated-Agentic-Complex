"""The local Breeze engine's process: breeze-server (synthesis over HTTP) on a free loopback port under a Supervisor.
It is ready once its /health says the model is loaded. It gets agentd's pid as --parent-pid and
exits when agentd does."""
from collections import namedtuple
import os
from pathlib import Path
import re
import secrets

from infra.platform import child_environment, plain_path
from voice.providers.gsv_cpp_proc import GsvCppStatus, VoiceSpeed, slow_card
from voice.providers.local_proc import HOST, STOPPED, Supervisor, _free_port, component_version, listing

# One device of `breeze-server --list-devices`; type: its ggml type (CPU, GPU, iGPU, ACCEL, META).
Device = namedtuple("Device", "type name description free_gib total_gib")
_DEVICE_LINE = re.compile(r"^(\S+)\s+(\S+)\s+(.*?)\s+\(([\d.]+)/([\d.]+) GiB free\)\s*$")


def _devices(listed):
    return [Device(*match.group(1, 2, 3), float(match[4]), float(match[5]))
            for line in listed.splitlines() if (match := _DEVICE_LINE.match(line))]


def list_devices(server, state_dir):
    """The devices breeze-server can run on; [] when their listing timed out or failed. OSError when it cannot be
    started."""
    root = Path(state_dir).absolute() / "breeze_cpp"
    argv = [plain_path(Path(server).absolute()), "--list-devices"]
    return _devices(listing(argv, root, child_environment(root / "tmp")) or "")


def run_device(devices):
    """The one of devices breeze-server runs on: its first GPU, else its first iGPU; None for the CPU."""
    return next((d for kind in ("GPU", "iGPU") for d in devices if d.type == kind), None)


class BreezeSpeed(VoiceSpeed):
    """VoiceSpeed for breeze-server; None also while the listing names no device."""
    FOLDER = "breeze_cpp"

    def _judge(self, listed):
        devices = _devices(listed)
        card = run_device(devices)
        if card is None:
            return True if devices else None
        return slow_card(card.type == "GPU", f"{card.name} {card.description}")


class BreezeCppProcesses(Supervisor):
    NAME = "breeze-server"
    READY_S = 300.0  # breeze-server loads its model before /health says loaded

    def __init__(self, server, model_path, state_dir, idle_s):
        super().__init__(Path(state_dir).absolute() / "breeze_cpp",
                         GsvCppStatus(STOPPED, None, None, None, None, None, None), idle_s)
        # Absolute, as the server runs in root/work.
        self.server = Path(server).absolute()
        self.model_path = Path(model_path).absolute()

    def engine(self):
        return {"version": component_version(self.server), "model": self.model_path.parent.name}

    def set_model(self, path):
        """Runs the model at path from now on: a running server is stopped first, as a graphics card may not hold two
        models, and started again on it."""
        running = self.status().state != STOPPED
        with self.pause():
            self.model_path = Path(path).absolute()
            if running:
                self.start()

    def _run(self, procs, ready_at):
        port, token = _free_port(), secrets.token_urlsafe(32)
        # No --webui, --cors or --voices-dir: references are registered in memory only. --split-chars 0: each clause
        # comes whole. --no-warmup: a throwaway generation would hold the first line up longer than it saves it.
        procs["server"] = self._spawn("server", [
            plain_path(self.server), plain_path(self.model_path), "--host", HOST, "--port", str(port), "--ws-port", "-1",
            "--split-chars", "0", "--parallel", "1", "--no-warmup", "--token", token, "--parent-pid", str(os.getpid())],
            child_environment(self.root / "tmp"))
        self._set(server_pid=procs["server"].pid)
        self._await(procs, "server", port, token, _loaded, self.READY_S)
        self._watch(procs, ready_at, f"http://{HOST}:{port}", token)


def _loaded(body):
    return body is not None and body.get("loaded") is True
