"""The app's own services that run with the Python and models of a component the user installs."""
from collections import namedtuple
from contextlib import contextmanager
import os
from pathlib import Path
import re
import shutil
import time

from infra import plugins
from infra.platform import COMPONENT_PLATFORM, child_environment, make_private_dir, plain_path
from infra.service_http import ServiceError
from voice.providers.local_proc import (FAILED, HOST, READY, STOPPED, Supervisor, _cause, _Ended, _output,
                                        _Stopped, component_version, health)

AGENTD = Path(__file__).resolve().parents[1]
# What a service prints once it listens, with the port the system gave it.
LISTENING = re.compile(rf"(?:mocap service )?listening on (?:http://)?({re.escape(HOST)}:\d+)(?:\s|$)")
Status = namedtuple("Status", "state reason url token server_pid sidecar_pid")


class InstalledService(Supervisor):
    """NAME is also the folder of its server.py; PLUGIN: the feature it runs for; IDLE_S: seconds it stays unused."""
    PLUGIN = ""
    READY_S = 60.0  # seconds a start gets
    IDLE_S = 300.0

    def __init__(self, root, payload, script=None):
        """payload(): the installed component's payload directory, None without one."""
        super().__init__(Path(root), Status(STOPPED, None, None, None, None, None), lambda: self.IDLE_S)
        self.payload = payload
        packaged = AGENTD.parent / "services" / self.NAME / "server.py"
        self.script = script or (packaged if packaged.is_file() else AGENTD.parents[1] / self.NAME / "server.py")

    @contextmanager
    def running(self, timeout=None):
        """(URL, token) of the service while the block runs, (None, None) when it did not start within timeout seconds,
        READY_S by default."""
        self.stream(1)
        try:
            status = self.wait_for(lambda s: s.state in (READY, FAILED) or self.paused(),
                                   self.READY_S if timeout is None else timeout)
            yield (status.url, status.token) if status is not None else (None, None)
        except ServiceError as error:
            if error.reason == "http_500":
                self.failed()
            raise
        finally:
            self.stream(-1)

    def engine(self):
        payload = self.payload()
        return {"version": component_version(payload / "server")} if payload is not None else {}

    def rest(self):
        """Stops it, unless it is in use, until it is next used; a use before the stop has begun takes it back."""
        with self._cond:
            if self._thread is not None and not self._streams:
                self._wanted = False
                self._cond.notify_all()

    def _wait(self, seconds):
        with self._cond:
            try:
                super()._wait(seconds)
            except _Stopped:  # under the lock, so that no use takes the address of what now ends
                self._set(state=STOPPED, reason=None, url=None, token=None)
                raise

    def held(self):
        return not plugins.on(self.PLUGIN)

    def _options(self, payload, env):
        """(server.py's arguments to run on payload, the token it asks for or None); env gets what else it needs."""
        raise NotImplementedError

    def _command(self, payload):
        env = child_environment(self.root / "tmp")
        options, token = self._options(payload, env)
        # -B: the app's folder, which the script is in, is signed and stays as it is.
        args = ["-I", "-B", "-X", "utf8", plain_path(self.script), "--port", "0", *options]
        if COMPONENT_PLATFORM == "windows-x64":
            return [plain_path(payload / "python/python.exe"), *args], env, token
        return [str(payload / "python/bin/python3.12"), *args, "--parent-pid", str(os.getpid())], env, token

    def _run(self, procs, ready_at):
        payload = self.payload()
        if payload is None:
            raise _Ended("not_installed", final=True)
        shutil.rmtree(self.root / "tmp", ignore_errors=True)  # the files of a run that was killed
        make_private_dir(self.root / "tmp")
        command, env, token = self._command(payload)
        proc = procs["server"] = self._spawn("server", command, env)
        self._set(server_pid=proc.pid)
        # The address its own output names: a port taken by another program before the service bound it is never asked.
        url, deadline = None, time.monotonic() + self.READY_S
        while url is None or health(url + "/v1", token, self.HEALTH_S) is None:
            self._check_exits(procs)
            url = url or next((f"http://{found[1]}" for line in _output(proc) if (found := LISTENING.match(line))), None)
            if time.monotonic() >= deadline:
                raise _Ended(f"server_not_ready{_cause(_output(proc))}", final=True, stage="startup", **self._ends(proc, "timed_out"))
            self._wait(self.READY_POLL_S)
        self._watch(procs, ready_at, url, token)
