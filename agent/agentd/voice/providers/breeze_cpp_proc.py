"""The local Breeze engine's process: breeze-server (synthesis over HTTP) on a free loopback port under a Supervisor.
It is ready once its /health says the model is loaded. It gets agentd's pid as --parent-pid and
exits when agentd does."""
from collections import namedtuple
import os
from pathlib import Path
import re
import secrets

from infra.platform import MODEL_MEMORY, child_environment, plain_path
from voice.providers.gsv_cpp_proc import GsvCppStatus, VoiceSpeed, slow_card
from voice.providers.local_proc import HOST, READY, STARTING, STOPPED, Supervisor, _free_port, component_version, listing

# One device of `breeze-server --list-devices`; type: its ggml type (CPU, GPU, iGPU, ACCEL, META).
Device = namedtuple("Device", "type name description free_gib total_gib")
# A graphics card of up to this much memory cannot hold the whole model beside the desktop, the renderer and a game.
SMALL_CARD_GIB = 8.5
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

    def __init__(self, server, model_path, state_dir, idle_s, save_memory=lambda: "auto"):
        """save_memory(): the voice_save_memory setting."""
        super().__init__(Path(state_dir).absolute() / "breeze_cpp",
                         GsvCppStatus(STOPPED, None, None, None, None, None, None), idle_s)
        # Absolute, as the server runs in root/work.
        self.server = Path(server).absolute()
        self.model_path = Path(model_path).absolute()
        self.save_memory = save_memory
        self._saves = None  # what save_memory() was when the server started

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

    def start(self):
        """A server that runs by another save_memory() than now is replaced, unless a line is under way: then by a later start()."""
        with self._cond:
            if self._status.state == READY and not self._streams and self._saves != self.save_memory():
                self._ending = True
                self._set(state=STARTING, url=None, token=None)
            super().start()

    def _placement(self, env):
        """breeze-server's arguments for a graphics card with memory of its own, env completed: the text encoder, a fifth
        to a quarter of the model, reads a clause before its audio begins, so it can run on the CPU at the cost of a later
        start. Its word table alone costs nothing there. NVIDIA's driver takes several GiB of its own for the
        coopmat2 extension; without it speech is made a little slower."""
        if MODEL_MEMORY != "win_vram_gib":
            return []
        env["BREEZE_TE_EMBED_CPU"] = "1"
        if self._saves == "auto":
            try:
                card = run_device(list_devices(self.server, self.root.parent))
            except OSError:  # _spawn tells it
                card = None
            saves = card is not None and card.type == "GPU" and card.total_gib <= SMALL_CARD_GIB
        else:
            saves = self._saves == "on"
        if not saves:
            return []
        env["GGML_VK_DISABLE_COOPMAT2"] = "1"
        return ["--te-cpu"]

    def _run(self, procs, ready_at):
        port, token = _free_port(), secrets.token_urlsafe(32)
        self._saves, env = self.save_memory(), child_environment(self.root / "tmp")
        # No --webui, --cors or --voices-dir: references are registered in memory only. --split-chars 0: each clause
        # comes whole. --no-warmup: a throwaway generation would hold the first line up longer than it saves it.
        procs["server"] = self._spawn("server", [
            plain_path(self.server), plain_path(self.model_path), "--host", HOST, "--port", str(port), "--ws-port", "-1",
            "--split-chars", "0", "--parallel", "1", "--no-warmup", "--token", token, "--parent-pid", str(os.getpid()),
            *self._placement(env)], env)
        self._set(server_pid=procs["server"].pid)
        self._await(procs, "server", port, token, _loaded, self.READY_S)
        self._watch(procs, ready_at, f"http://{HOST}:{port}", token)


def _loaded(body):
    return body is not None and body.get("loaded") is True
