"""A service's settings file state_dir/<name>-settings.json whose Bearer token lives in the secret store by reference."""
import json
import logging
from pathlib import Path
import threading

from fsutil import atomic_write_json
from infra.secrets import setting_secret

LOG = logging.getLogger(__name__)
MAX_TOKEN = 4096
_UNREAD = object()


class TokenSettings:
    def _open(self, state_dir, secrets, name):
        """Read the file and the token reference; returns the saved dict for the subclass's own fields."""
        self.secrets, self.name = secrets, name
        self.path = Path(state_dir) / f"{name}-settings.json"
        self._lock = threading.RLock()
        self._token = _UNREAD  # the decoded token, read from the secret store once
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            if not isinstance(error, FileNotFoundError):
                LOG.warning("%s settings unreadable: %r", name, error)
            saved = {}
        saved = saved if isinstance(saved, dict) else {}
        # a bad field keeps the token reference: the next save must still be able to delete that secret
        self.token_ref = saved.get("token_ref") if isinstance(saved.get("token_ref"), str) else None
        return saved

    @staticmethod
    def _bad_token(body):
        token = body.get("token")
        return "token" in body and (not isinstance(token, str) or len(token) > MAX_TOKEN)

    def token(self):
        """The service token, or None when none is saved."""
        with self._lock:
            if self._token is _UNREAD:
                value = self.secrets.get(self.token_ref) if self.token_ref else None
                self._token = value.decode("utf-8") if value else None
            return self._token

    def _save(self, saved, token):
        """Write saved with the token's reference; token None keeps the saved one, "" removes it. The caller holds the lock."""
        value = token.strip().encode("utf-8") if token is not None else None
        with setting_secret(self.secrets, self.token_ref, self.name + "-", value) as ref:
            if ref:
                saved["token_ref"] = ref
            atomic_write_json(self.path, saved)
        self.token_ref = ref
        if value is not None:
            self._token = value.decode("utf-8") or None

    def clear_token(self):
        """Remove the saved token when the configured service endpoint moves; _fields() is the subclass's saved fields."""
        with self._lock:
            self._save(self._fields(), "")
