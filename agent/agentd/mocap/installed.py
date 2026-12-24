import os

from components.service import InstalledService
from infra.platform import COMPONENT_PLATFORM, plain_path

COMPONENT = "service.mocap"


class Server(InstalledService):
    """Its models load at the first picture."""
    NAME, PLUGIN = "mocap", "motion_capture"

    def _options(self, payload, env):
        args = ["--weights-dir", plain_path(payload / "weights"), "--instanthmr-dir", plain_path(payload / "InstantHMR")]
        if COMPONENT_PLATFORM == "windows-x64":
            env["PATH"] = plain_path(payload / "cuda") + os.pathsep + env["PATH"]
            args += ["--device", "cuda"]
        return args, None
