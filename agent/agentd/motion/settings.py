import math

from infra.token_settings import TokenSettings
from motion.provider import PARAMETERS

BACKENDS = ("game", "generated")


def _parameters(value):
    return isinstance(value, dict) and set(value) <= set(PARAMETERS) and all(
        type(v) is int or k != "steps" and type(v) is float and math.isfinite(v) for k, v in value.items())


class MotionSettings(TokenSettings):
    def __init__(self, state_dir, secrets, url=None, earlier_url=None):
        saved = self._open(state_dir, secrets, "motion", url, earlier_url)
        self.backend = saved.get("backend") if saved.get("backend") in BACKENDS else "generated"
        self.parameters = saved["parameters"] if _parameters(saved.get("parameters")) else {}

    def _fields(self):
        return {"backend": self.backend, "parameters": self.parameters}

    def public(self):
        with self._lock:
            return {"token_set": self.token() is not None, **self._fields()}

    def update(self, body, ranges=None):
        if self._bad_token(body):
            return 400, {"error": "invalid_token"}
        if "parameters" in body and not (_parameters(body["parameters"]) and all(
                r["min"] <= body["parameters"].get(k, r["min"]) <= r["max"] for k, r in (ranges or {}).items())):
            return 400, {"error": "invalid_parameters"}
        with self._lock:
            if self._refused:
                return 409, {"error": "settings_unreadable"}
            saved = {"backend": body.get("backend", self.backend), "parameters": body.get("parameters", self.parameters)}
            self._save(dict(saved), body.get("token"))
            self.backend, self.parameters = saved["backend"], saved["parameters"]
        return 200, self.public()
