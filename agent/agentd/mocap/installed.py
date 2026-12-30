import os

from components.service import InstalledService
from infra.platform import COMPONENT_PLATFORM, plain_path

COMPONENT = "service.mocap"
OLDEST = "1.3"  # the first with the websockets server.py is written for; the shell's is in protocol/ui-bridge/components.mts


class Server(InstalledService):
    """It listens at once and loads its models meanwhile."""
    NAME, PLUGIN = "mocap", "motion_capture"

    def _options(self, payload, env):
        args = ["--weights-dir", plain_path(payload / "weights"), "--instanthmr-dir", plain_path(payload / "InstantHMR")]
        if COMPONENT_PLATFORM == "windows-x64":
            env["PATH"] = plain_path(payload / "cuda") + os.pathsep + env["PATH"]
            args += ["--device", "cuda"]
        return args, None
