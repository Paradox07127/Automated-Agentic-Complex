"""The motion backend switch: `game` plays the pack's authored gestures, `generated` asks the motion service for a clip.
The service's address is agentd's --motion-url. `ambient`: with the generated backend she pre-generates idle motions of her
own now and then (motion/ambient.py). `parameters`: how the service generates, by provider.PARAMETERS; one absent is the
service's own default."""
import math

from infra.token_settings import TokenSettings
from motion.provider import PARAMETERS

BACKENDS = ("game", "generated")
DEFAULT = {"backend": "game", "ambient": True}


def _parameters(value):
    """Whether value is {name of PARAMETERS: number}, steps a whole one."""
    return isinstance(value, dict) and set(value) <= set(PARAMETERS) and all(
        type(v) is int or k != "steps" and type(v) is float and math.isfinite(v) for k, v in value.items())


class MotionSettings(TokenSettings):
    def __init__(self, state_dir, secrets):
        saved = self._open(state_dir, secrets, "motion")
        self.backend = saved.get("backend") if saved.get("backend") in BACKENDS else DEFAULT["backend"]
        self.ambient = saved["ambient"] if isinstance(saved.get("ambient"), bool) else DEFAULT["ambient"]
        self.parameters = saved["parameters"] if _parameters(saved.get("parameters")) else {}

    def _fields(self):
        return {"backend": self.backend, "ambient": self.ambient, "parameters": self.parameters}

    def public(self):
        """GET /motion/settings: the settings without the token."""
        with self._lock:
            return {"backend": self.backend, "token_set": self.token() is not None, "ambient": self.ambient,
                    "parameters": self.parameters}

    def update(self, body, ranges=None):
        """PUT /motion/settings {backend, token?, ambient?, parameters?}: (status, reply). A token "" removes the saved one;
        ambient or parameters left out stay as saved, parameters given replace all the saved ones. ranges: {name: {min, max}}
        the service declared, which parameters given keep within."""
        if not isinstance(body, dict) or "backend" not in body or set(body) - {"backend", "token", "ambient", "parameters"}:
            return 400, {"error": "invalid_payload"}
        if body["backend"] not in BACKENDS:
            return 400, {"error": "invalid_backend"}
        if self._bad_token(body):
            return 400, {"error": "invalid_token"}
        if "ambient" in body and not isinstance(body["ambient"], bool):
            return 400, {"error": "invalid_ambient"}
        if "parameters" in body and not (_parameters(body["parameters"]) and all(
                r["min"] <= body["parameters"].get(k, r["min"]) <= r["max"] for k, r in (ranges or {}).items())):
            return 400, {"error": "invalid_parameters"}
        with self._lock:
            if self._refused:
                return 409, {"error": "settings_unreadable"}
            saved = {"backend": body["backend"], "ambient": body.get("ambient", self.ambient),
                     "parameters": body.get("parameters", self.parameters)}
            self._save(dict(saved), body.get("token"))
            self.backend, self.ambient, self.parameters = saved["backend"], saved["ambient"], saved["parameters"]
        return 200, self.public()
