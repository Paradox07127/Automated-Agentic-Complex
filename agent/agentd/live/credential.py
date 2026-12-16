"""The official Realtime API has its own key per state directory, separate from the chat kernels."""
from pathlib import Path
import threading

from infra.secrets import ModelError, setting_secret
from infra.tokens import read_token, write_secret


class LiveCredential:
    def __init__(self, directory, secrets):
        self.path = Path(directory) / "live-openai.ref"
        self.secrets = secrets
        self.lock = threading.Lock()

    def _reference(self):
        try:
            return "live-" + read_token(self.path)
        except FileNotFoundError:
            return None

    def read(self):
        with self.lock:
            ref = self._reference()
            value = self.secrets.get(ref) if ref else None
            return value.decode() if value else ""

    def save(self, value):
        with self.lock:
            with setting_secret(self.secrets, self._reference(), "live-", value.encode()) as ref:
                if ref:
                    write_secret(self.path, ref.removeprefix("live-"))
                else:
                    self.path.unlink(missing_ok=True)
