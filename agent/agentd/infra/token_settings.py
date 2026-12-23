import json
import logging
from pathlib import Path
import threading

from fsutil import atomic_write_json
from infra.secrets import setting_secret
from infra.set_aside import set_aside

LOG = logging.getLogger(__name__)
MAX_TOKEN = 4096
_UNREAD = object()


class TokenSettings:
    def _open(self, state_dir, secrets, name):
        """Returns the saved dict for the subclass's own fields."""
        self.secrets, self.name = secrets, name
        self.path = Path(state_dir) / f"{name}-settings.json"
        self._lock = threading.RLock()
        self._token = _UNREAD
        self._refused = False  # the file could not be opened: nothing is written over it this run
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            saved = {}
        except OSError as error:
            LOG.warning("%s settings could not be opened; not written this run: %r", name, error)
            saved, self._refused = {}, True
        except ValueError:
            saved = None
        if not isinstance(saved, dict):
            try:
                set_aside(self.path)
                self.path.unlink()
                LOG.warning("%s settings unreadable; moved aside", name)
            except OSError as error:
                LOG.warning("%s settings unreadable and not moved aside; not written this run: %r", name, error)
                self._refused = True
            saved = {}
        # a bad field keeps the token reference: the next save must still be able to delete that secret
        self.token_ref = saved.get("token_ref") if isinstance(saved.get("token_ref"), str) else None
        return saved

    @staticmethod
    def _bad_token(body):
        token = body.get("token")
        return "token" in body and (not isinstance(token, str) or len(token) > MAX_TOKEN)

    def token(self):
        with self._lock:
            if self._token is _UNREAD:
                value = self.secrets.get(self.token_ref) if self.token_ref else None
                self._token = value.decode("utf-8") if value else None
            return self._token

    def _save(self, saved, token):
        """token None keeps the saved one, "" removes it. The caller holds the lock."""
        if self._refused:
            raise PermissionError(f"{self.name}_settings_unreadable")
        value = token.strip().encode("utf-8") if token is not None else None
        with setting_secret(self.secrets, self.token_ref, self.name + "-", value) as ref:
            if ref:
                saved["token_ref"] = ref
            atomic_write_json(self.path, saved)
        self.token_ref = ref
        if value is not None:
            self._token = value.decode("utf-8") or None

    def clear_token(self):
        """_fields(): the subclass's saved fields. False while the file could not be opened."""
        with self._lock:
            if self._refused:
                LOG.warning("%s endpoint moved while its settings could not be opened; token not cleared", self.name)
                return False
            self._save(self._fields(), "")
            return True
