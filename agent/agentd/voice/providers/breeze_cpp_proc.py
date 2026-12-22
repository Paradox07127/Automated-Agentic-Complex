"""The local Breeze engine's process: breeze-server (synthesis over HTTP) on a free loopback port, started, watched,
restarted and stopped from one supervisor thread.

breeze-server loads its model and warms up by itself, logging a failed warm-up only; it is ready once its /health says
the model is loaded. Every route, /health too, takes the run's token. Its exit restarts it after a backoff; too many
crashes in a row, a /health that never says loaded or a program that cannot be started is final (failed) until the next
start(). It gets agentd's pid as --parent-pid and exits when agentd does."""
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
from voice.providers.gsv_cpp_proc import VoiceSpeed, slow_card
from voice.providers.local_proc import (FAILED, HOST, READY, STOPPED, Supervisor, _cause, _Ended, _free_port, _output,
                                        _Stopped, health)

LIST_S = 30.0  # seconds for breeze-server --list-devices
_LISTINGS = {}  # (server, state_dir) -> list_devices' devices
_LISTINGS_LOCK = threading.Lock()

# The fields of GsvCppStatus, so the code around a local engine reads either; breeze-server has no sidecar.
BreezeCppStatus = namedtuple("BreezeCppStatus", "state reason url token device server_pid sidecar_pid")
# One device of `breeze-server --list-devices`: its ggml type (CPU, GPU, iGPU, ACCEL, META), name and description, and
# its free and total memory in GiB.
Device = namedtuple("Device", "type name description free_gib total_gib")
_DEVICE_LINE = re.compile(r"^(\S+)\s+(\S+)\s+(.*?)\s+\(([\d.]+)/([\d.]+) GiB free\)\s*$")


def list_devices(server, state_dir):
    """The devices breeze-server can run on, as `server --list-devices` run under state_dir's breeze_cpp/work prints
    them; [] when it timed out or failed. For one server and state_dir it runs until one listing succeeds.
    OSError when it cannot be started. breeze-server runs on the first GPU, else the first iGPU, else the CPU."""
    key = (str(Path(server).absolute()), str(Path(state_dir).absolute()))
    with _LISTINGS_LOCK:
        if key not in _LISTINGS:
            devices = _list_devices(server, state_dir)
            if devices is None:
                return []
            _LISTINGS[key] = devices
        return _LISTINGS[key]


def _list_devices(server, state_dir):
    root = Path(state_dir).absolute() / "breeze_cpp"
    for directory in (root, root / "work", root / "tmp"):
        make_private_dir(directory)
    try:
        done = subprocess.run([plain_path(Path(server).absolute()), "--list-devices"], stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=LIST_S, env=child_environment(root / "tmp"),
                              cwd=root / "work", **new_group_options())
    except subprocess.TimeoutExpired:
        logging.getLogger(__name__).warning("breeze-server --list-devices timed out")
        return None
    if done.returncode != 0:
        logging.getLogger(__name__).warning("breeze-server --list-devices exited %s", done.returncode)
        return None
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
    """VoiceSpeed for breeze-server: slow on the CPU, else as slow_card judges the card it runs on; unknown (None) while
    the listing fails or names no device."""

    def _judge(self):
        try:
            devices = list_devices(self.server_bin, self.state_dir)
        except OSError as error:
            logging.getLogger(__name__).warning("breeze-server --list-devices: %s", type(error).__name__)
            return None
        if not devices:
            return None
        card = run_device(devices)
        return card is None or slow_card(card.type, f"{card.name} {card.description}")


class BreezeCppProcesses(Supervisor):
    NAME = "breeze-server"
    READY_S = 300.0  # breeze-server loads its model and warms up before /health says loaded

    def __init__(self, server, model_path, state_dir):
        """server: the breeze-server program; model_path: the GGUF it runs; state_dir: agentd's, under whose breeze_cpp/
        go the logs, the working directory and the temporary directory."""
        super().__init__(Path(state_dir).absolute() / "breeze_cpp",
                         BreezeCppStatus(STOPPED, None, None, None, None, None, None))
        # Absolute, as the server runs in root/work.
        self.server = Path(server).absolute()
        self.model_path = Path(model_path).absolute()
        self._unloaded = False  # unload() holds the server off until load()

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

    def _held(self):
        return self._closed or self._unloaded

    def _run(self, stop, procs, ready_at):
        """One run of the server until it exits (_Ended) or stop (_Stopped); procs gets it as it starts, ready_at the
        monotonic time it was ready."""
        port, token = _free_port(), secrets.token_urlsafe(32)
        # No --webui, --cors or --voices-dir: references are registered in memory only. --split-chars 0: each clause
        # comes whole.
        procs["server"] = self._spawn("server", [
            plain_path(self.server), plain_path(self.model_path), "--host", HOST, "--port", str(port), "--ws-port", "-1",
            "--split-chars", "0", "--parallel", "1", "--token", token, "--parent-pid", str(os.getpid())],
            child_environment(self.root / "tmp"))
        self._set(server_pid=procs["server"].pid)
        deadline = time.monotonic() + self.READY_S
        while not _loaded(health(f"http://{HOST}:{port}", token, self.HEALTH_S)):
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


def _loaded(body):
    """Whether breeze-server's /health body says its model is loaded."""
    return body is not None and body.get("loaded") is True
