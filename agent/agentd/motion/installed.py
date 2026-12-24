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
RUN_DIR = "motion-run"  # in the state directory; its log holds the prompts


class Server(InstalledService):
    NAME, PLUGIN = "motion", "motion_generation"
    READY_S = 120.0  # it listens once the motion model is loaded; the text models load at the first prompt
    IDLE_S = 900.0  # as long as the service keeps its text models: a motion has no time for a new start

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
        env.update(CHECKPOINTS_DIR=plain_path(models), HF_HUB_OFFLINE="1")
        if COMPONENT_PLATFORM == "windows-x64":
            encoder = ["--device", "cuda", "--text-encoder", "llama",
                       "--text-model", plain_path(models / "Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf"),
                       "--llama-server", plain_path(payload / "llama.cpp/llama-server.exe"),
                       "--text-projection", plain_path(payload / "projection/qwen3_8b_projection.safetensors")]
        else:
            env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
            encoder = ["--device", "mps", "--text-encoder", "adapter",
                       "--text-model", plain_path(models / "Qwen3-Embedding-0.6B"),
                       "--text-projection", plain_path(models / "kimodo-qwen3-0.6b-adapter/adapter.safetensors"),
                       "--translate-model", plain_path(models / "Qwen3.5-2B-8bit")]
        return ["--backend", "ardy", "--token-file", plain_path(token_file), *encoder], token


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
