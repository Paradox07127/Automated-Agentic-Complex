"""The motion backend switch: `game` plays the pack's authored gestures, `generated` asks the motion service for a clip.
The service's address is agentd's --motion-url. `ambient`: with the generated backend she pre-generates idle motions of her
own now and then (motion/ambient.py)."""
from infra.token_settings import TokenSettings

BACKENDS = ("game", "generated")
DEFAULT = {"backend": "game", "ambient": True}


class MotionSettings(TokenSettings):
    def __init__(self, state_dir, secrets):
        saved = self._open(state_dir, secrets, "motion")
        self.backend = saved.get("backend") if saved.get("backend") in BACKENDS else DEFAULT["backend"]
        self.ambient = saved["ambient"] if isinstance(saved.get("ambient"), bool) else DEFAULT["ambient"]

    def _fields(self):
        return {"backend": self.backend, "ambient": self.ambient}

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
        if self._bad_token(body):
            return 400, {"error": "invalid_token"}
        if "ambient" in body and not isinstance(body["ambient"], bool):
            return 400, {"error": "invalid_ambient"}
        with self._lock:
            saved = {"backend": body["backend"], "ambient": body.get("ambient", self.ambient)}
            self._save(saved, body.get("token"))
            self.backend, self.ambient = saved["backend"], saved["ambient"]
        return 200, self.public()
