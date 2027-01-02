import logging
from pathlib import Path
import threading

from fsutil import atomic_write_json
from infra.inputs import clean_secret, valid_header_secret
from infra.secrets import setting_secret
from infra.set_aside import load_json
from infra.urls import same_origin

LOG = logging.getLogger(__name__)
MAX_TOKEN = 4096
_UNREAD = object()


def header_token(token):
    """Whether token can go in an Authorization header as it is: None or printable ASCII without whitespace.
    http.client's refusal of anything else quotes the whole header."""
    return token is None or valid_header_secret(token)


class TokenSettings:
    """A service's settings with its token, which goes only to the origin it was saved for."""

    def _open(self, state_dir, secrets, name, url):
        """url: the service's address, None without one."""
        self.secrets, self.name, self.url = secrets, name, url
        self.path = Path(state_dir) / f"{name}-settings.json"
        self._lock = threading.RLock()
        self._token = _UNREAD
        saved, self._refused = load_json(self.path, LOG)
        saved = saved or {}
        # a bad field keeps the token reference: the next save must still be able to delete that secret
        self.token_ref = saved.get("token_ref") if isinstance(saved.get("token_ref"), str) else None
        self.token_url = saved.get("token_url") if isinstance(saved.get("token_url"), str) else "unknown:"  # fits no address
        return saved

    @staticmethod
    def _bad_token(body):
        token = body.get("token")
        return "token" in body and (not isinstance(token, str) or len(token) > MAX_TOKEN
                                    or not header_token(clean_secret(token)))

    def _said(self):
        """What the pages show of the token: whether one is in use, and whether one is kept for another address."""
        return {"token_set": self.token() is not None,
                "token_elsewhere": self.token_ref is not None and not same_origin(self.token_url, self.url)}

    def token(self):
        with self._lock:
            if not same_origin(self.token_url, self.url):
                return None
            if self._token is _UNREAD:
                value = self.secrets.get(self.token_ref) if self.token_ref else None
                self._token = value.decode("utf-8") if value else None
            return self._token

    def _save(self, saved, token):
        """token None keeps the saved one, "" removes it. The caller holds the lock."""
        if self._refused:
            raise PermissionError(f"{self.name}_settings_unreadable")
        value = clean_secret(token).encode("utf-8") if token is not None else None
        token_url = self.token_url if value is None else self.url or ""
        with setting_secret(self.secrets, self.token_ref, self.name + "-", value) as ref:
            if ref:
                saved.update(token_ref=ref, token_url=token_url)
            atomic_write_json(self.path, saved)
        self.token_ref, self.token_url = ref, token_url
        if value is not None:
            self._token = value.decode("utf-8") or None
