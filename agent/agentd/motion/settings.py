from infra.token_settings import TokenSettings
from motion.provider import PARAMETERS
from observation.privacy import saved_settings

CHOICES = ("motion_realtime", "motion_model", *(f"motion_{name}" for name in PARAMETERS))


class MotionSettings(TokenSettings):
    def __init__(self, state_dir, secrets, url=None, earlier_url=None):
        self._open(state_dir, secrets, "motion", url, earlier_url)
        self.follow(saved_settings(None, CHOICES))

    def follow(self, saved):
        """config.json's settings by key, CHOICES among them."""
        self.backend = "generated" if saved["motion_realtime"] else "game"
        self.model = saved["motion_model"]
        self.parameters = {name: value for name in PARAMETERS if (value := saved[f"motion_{name}"]) != ""}

    def public(self):
        with self._lock:
            return self._said()

    def update(self, body):
        if self._bad_token(body):
            return 400, {"error": "invalid_token"}
        with self._lock:
            if self._refused:
                return 409, {"error": "settings_unreadable"}
            self._save({}, body["token"])
        return 200, self.public()
