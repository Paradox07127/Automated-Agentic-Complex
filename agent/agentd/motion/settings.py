"""The motion backend switch: `game` plays the pack's authored gestures, `generated` asks the motion service for a clip.
The service's address is agentd's --motion-url. `ambient`: with the generated backend she pre-generates idle motions of her
own now and then (motion/ambient.py)."""
import json
import logging
from pathlib import Path
import threading

from fsutil import atomic_write_json
from infra.secrets import setting_secret

LOG = logging.getLogger(__name__)
BACKENDS = ("game", "generated")
DEFAULT = {"backend": "game", "ambient": True}
MAX_TOKEN = 4096


class MotionSettings:
    def __init__(self, state_dir, secrets):
        self.secrets = secrets
        self.path = Path(state_dir) / "motion-settings.json"
        self._lock = threading.RLock()
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            if not isinstance(error, FileNotFoundError):
                LOG.warning("motion settings unreadable: %r", error)
            saved = DEFAULT
        saved = saved if isinstance(saved, dict) else DEFAULT
        # a bad backend keeps the token reference: the next save must still be able to delete that secret
        self.token_ref = saved.get("token_ref") if isinstance(saved.get("token_ref"), str) else None
        self.backend = saved.get("backend") if saved.get("backend") in BACKENDS else DEFAULT["backend"]
        self.ambient = saved["ambient"] if isinstance(saved.get("ambient"), bool) else DEFAULT["ambient"]

    def token(self):
        """The service token, or None when none is saved."""
        with self._lock:
            value = self.secrets.get(self.token_ref) if self.token_ref else None
        return value.decode() if value else None

    def public(self):
        """GET /motion/settings: the settings without the token."""
        with self._lock:
            return {"backend": self.backend, "token_set": self.token() is not None, "ambient": self.ambient}

    def update(self, body):
        """PUT /motion/settings {backend, token?, ambient?}: (status, reply). A token "" removes the saved one; without
        ambient the saved one stays."""
        if not isinstance(body, dict) or "backend" not in body or set(body) - {"backend", "token", "ambient"}:
            return 400, {"error": "invalid_payload"}
        if body["backend"] not in BACKENDS:
            return 400, {"error": "invalid_backend"}
        token = body.get("token")
        if "token" in body and (not isinstance(token, str) or len(token) > MAX_TOKEN):
            return 400, {"error": "invalid_token"}
        if "ambient" in body and not isinstance(body["ambient"], bool):
            return 400, {"error": "invalid_ambient"}
        with self._lock:
            saved = {"backend": body["backend"], "ambient": body.get("ambient", self.ambient)}
            value = token.strip().encode() if token is not None else None
            with setting_secret(self.secrets, self.token_ref, "motion-", value) as ref:
                if ref:
                    saved["token_ref"] = ref
                atomic_write_json(self.path, saved)
            self.backend, self.ambient, self.token_ref = saved["backend"], saved["ambient"], ref
        return 200, self.public()

    def clear_token(self):
        """Remove the saved token."""
        self.update({"backend": self.backend, "token": ""})
