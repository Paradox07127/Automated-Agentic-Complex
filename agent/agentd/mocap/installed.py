"""The mocap service installed on this machine as the component service.mocap (--mocap-app), run while something uses it. The
component has a Python with its packages, InstantHMR's code and the models (tools/release/build_mocap_component.py); the
service's own code is the app's, so the two ends of its protocol always match."""
from collections import namedtuple
from contextlib import contextmanager
import os
from pathlib import Path
import re
import threading
import time

from infra.platform import COMPONENT_PLATFORM, child_environment, plain_path
from voice.providers.local_proc import (FAILED, HOST, READY, STOPPED, Supervisor, _cause, _Ended, _output, _Stopped,
                                        health)

AGENTD = Path(__file__).resolve().parents[1]
COMPONENT = "service.mocap"
WINDOWS = "windows-x64"
# What mocap/server.py prints once it listens, with the port the system gave it.
LISTENING = re.compile(rf"mocap service listening on (http://{re.escape(HOST)}:\d+) ")
# The fields of the voice engines' status, which Supervisor sets.
Status = namedtuple("Status", "state reason url token server_pid sidecar_pid")


def server_script():
    """mocap/server.py: in the app beside agentd under services/, else the checkout's."""
    packaged = AGENTD.parent / "services/mocap/server.py"
    return packaged if packaged.is_file() else AGENTD.parents[1] / "mocap/server.py"


class Server(Supervisor):
    """The service on a loopback port it binds itself, from the first running() until IDLE_S after the last one ended: its
    models take over 1 GB of memory. payload() is the installed component's payload directory, None without one."""
    NAME = "mocap"
    READY_S = 60.0  # seconds a start gets; the models load later, at the first picture
    IDLE_S = 300.0

    def __init__(self, root, payload, script=None, platform=COMPONENT_PLATFORM):
        super().__init__(Path(root), Status(STOPPED, None, None, None, None, None))
        self.payload = payload
        self.script = script or server_script()
        self.platform = platform
        self._use = threading.Lock()  # held through a start and an idle stop, which a start would otherwise miss
        self._users = 0
        self._idle = None  # the Timer of the idle stop

    @contextmanager
    def running(self):
        """The service's URL while the block runs, None when it did not start."""
        with self._use:
            self._users += 1
            if self._idle is not None:
                self._idle.cancel()
            self.start()
        try:
            status = self.wait_for(lambda s: s.state in (READY, FAILED, STOPPED), self.READY_S)
            yield status.url if status is not None else None
        finally:
            with self._use:
                self._users -= 1
                if self._users == 0:
                    self._idle = threading.Timer(self.IDLE_S, self._stop_idle)
                    self._idle.daemon = True
                    self._idle.start()

    def _stop_idle(self):
        with self._use:
            if self._users == 0:
                self.stop()

    def _held(self):
        return self._closed or self.payload() is None

    def _command(self, payload):
        """(argv, environment) of the service on the free port the system gives it."""
        # -B: the app's folder, which the script is in, is signed and stays as it is.
        args = ["-I", "-B", "-X", "utf8", plain_path(self.script), "--backend", "instant", "--port", "0",
                "--weights-dir", plain_path(payload / "weights"), "--instanthmr-dir", plain_path(payload / "InstantHMR")]
        env = child_environment(self.root / "tmp")
        if self.platform == WINDOWS:
            env["PATH"] = plain_path(payload / "cuda") + os.pathsep + env["PATH"]  # where onnxruntime looks for CUDA
            # agentd's job object ends the service with agentd.
            return [plain_path(payload / "python/python.exe"), *args, "--device", "cuda"], env
        return [str(payload / "python/bin/python3.12"), *args, "--parent-pid", str(os.getpid())], env

    def _run(self, stop, procs, ready_at):
        payload = self.payload()
        if payload is None:
            raise _Ended("not_installed", final=True)
        proc = procs["server"] = self._spawn("server", *self._command(payload))
        self._set(server_pid=proc.pid)
        # The address its own output names: a port taken by another program before the service bound it is never asked.
        url, deadline = None, time.monotonic() + self.READY_S
        while url is None or health(url + "/v1", None, self.HEALTH_S) is None:
            self._check_exits(procs)
            url = url or next((found[1] for line in _output(proc) if (found := LISTENING.match(line))), None)
            if time.monotonic() >= deadline:
                raise _Ended(f"server_not_ready{_cause(_output(proc))}", final=True)
            if stop.wait(self.READY_POLL_S):
                raise _Stopped
        ready_at.append(time.monotonic())
        self._set(state=READY, reason=None, url=url)
        while not stop.wait(self.POLL_S):
            self._check_exits(procs)
        raise _Stopped
