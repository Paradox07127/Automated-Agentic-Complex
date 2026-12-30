from contextlib import contextmanager
import secrets
import time

from components.service import InstalledService
from fsutil import atomic_write_text
from infra.platform import COMPONENT_PLATFORM, plain_path
from infra.service_http import ServiceError
from motion.provider import HttpMotionProvider
from voice.providers.local_proc import FAILED

COMPONENT = "service.motion"
OLDEST = "1.2"  # the first whose models server.py reads; the shell's is in protocol/ui-bridge/components.mts
# The component of each motion model but ARDY, which COMPONENT itself holds; also in protocol/ui-bridge/components.mts.
WEIGHTS = {"hymotion": "motion.hymotion", "hymotion-lite": "motion.hymotion-lite"}


class Server(InstalledService):
    NAME, PLUGIN = "motion", "motion_generation"
    READY_S = 120.0  # it listens once the motion model is loaded

    def __init__(self, root, payload, script=None, model=lambda: "ardy", weights=lambda id: None, warms=lambda: True):
        """model(): the motion model it runs; weights(id): the payload directory of an installed component of WEIGHTS;
        warms(): whether its text encoder may load before there is a prompt."""
        super().__init__(root, lambda: payload() if self.model() not in WEIGHTS or self._weights() else None, script)
        self.model, self.weights, self.warms = model, weights, warms

    def _weights(self):
        return self.weights(WEIGHTS[self.model()])

    def engine(self):
        return {**super().engine(), "model": self.model(), "device": "cuda" if COMPONENT_PLATFORM == "windows-x64" else "mps"}

    @contextmanager
    def ready(self, timeout=None):
        """running(), with a ServiceError in place of (None, None)."""
        with self.running(timeout) as (url, token):
            if url is None:
                raise ServiceError("ensure_failed" if self.status().state == FAILED else "timeout")
            yield url, token

    def _options(self, payload, env):
        token, token_file, models = secrets.token_urlsafe(32), self.root / "token", payload / "models"
        atomic_write_text(token_file, token)
        env.update(CHECKPOINTS_DIR=plain_path(models), HF_HUB_OFFLINE="1", PYTORCH_ENABLE_MPS_FALLBACK="1")
        model = self.model()
        files = ["--hymotion", plain_path(self._weights())] if model in WEIGHTS else ["--text-model", plain_path(models / "Multilingual-kimodo")]
        cuda = COMPONENT_PLATFORM == "windows-x64"
        # On a Mac the encoder loads almost at once, and beside the motion model it leaves far more memory in use.
        warm = ["--warm"] if cuda and self.warms() else []
        return ["--backend", model, "--device", "cuda" if cuda else "mps", "--token-file", plain_path(token_file), *files, *warm], token


class InstalledProvider(HttpMotionProvider):
    """Asks server, whose address and token are those of each call; the url and token it is given are not used, but that
    what the service declared is kept by that url."""

    def __init__(self, server):
        super().__init__()
        self.server = server

    def _call(self, url, path, token, timeout, data=None, **limits):
        deadline = time.monotonic() + timeout
        with self.server.ready(timeout) as (address, own):
            return super()._call(address, path, own, max(deadline - time.monotonic(), 0.001), data, **limits)
