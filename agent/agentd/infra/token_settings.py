"""A service's settings file state_dir/<name>-settings.json whose Bearer token lives in the secret store by reference."""
import json
import logging
import os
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
            # Past reading: moved aside like voice-tuning.json, and the defaults are saved anew.
            aside, n = self.path.with_name(self.path.name + ".unreadable"), 1
            while aside.exists():
                n += 1
                aside = self.path.with_name(f"{self.path.name}.unreadable-{n}")
            try:
                os.replace(self.path, aside)
                LOG.warning("%s settings unreadable; moved to %s", name, aside.name)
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
        """The service token, or None when none is saved."""
        with self._lock:
            if self._token is _UNREAD:
                value = self.secrets.get(self.token_ref) if self.token_ref else None
                self._token = value.decode("utf-8") if value else None
            return self._token

    def _save(self, saved, token):
        """Write saved with the token's reference; token None keeps the saved one, "" removes it. The caller holds the lock.
        PermissionError while the file read at the start could not be opened: saved holds defaults, not its fields."""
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
        """Remove the saved token when the configured service endpoint moves; _fields() is the subclass's saved fields.
        False, removing nothing, while the file could not be opened: this run sends no token, as it read no reference."""
        with self._lock:
            if self._refused:
                LOG.warning("%s endpoint moved while its settings could not be opened; token not cleared", self.name)
                return False
            self._save(self._fields(), "")
            return True
