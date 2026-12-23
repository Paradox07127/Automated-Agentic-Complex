"""Persisted settings and Bearer credential for the external video mocap service (--mocap-url)."""
from infra.token_settings import TokenSettings

ENGINES = ("auto", "instant", "gemx_fah")
DEFAULT = {
    "engine": "auto",
    "anime_style": True,
    "include_hands": True,
    "include_face": True,
}


class MocapSettings(TokenSettings):
    def __init__(self, state_dir, secrets):
        saved = self._open(state_dir, secrets, "mocap")
        self.engine = saved.get("engine") if saved.get("engine") in ENGINES else DEFAULT["engine"]
        for key in ("anime_style", "include_hands", "include_face"):
            setattr(self, key, saved[key] if isinstance(saved.get(key), bool) else DEFAULT[key])

    def _fields(self):
        return {key: getattr(self, key) for key in DEFAULT}

    def public(self):
        """GET /mocap/settings payload without exposing the secret token."""
        with self._lock:
            return {**self._fields(), "token_set": self.token() is not None}

    def update(self, body):
        """PUT /mocap/settings {engine?, anime_style?, include_hands?, include_face?, token?}."""
        if not isinstance(body, dict):
            return 400, {"error": "invalid_payload"}
        if body.get("engine", self.engine) not in ENGINES:
            return 400, {"error": "invalid_engine"}
        for key in ("anime_style", "include_hands", "include_face"):
            if key in body and not isinstance(body[key], bool):
                return 400, {"error": f"invalid_{key}"}
        if self._bad_token(body):
            return 400, {"error": "invalid_token"}

        with self._lock:
            if self._refused:
                return 409, {"error": "settings_unreadable"}
            saved = {**self._fields(), **{key: body[key] for key in DEFAULT if key in body}}
            self._save(saved, body.get("token"))
            for key in DEFAULT:
                setattr(self, key, saved[key])
        return 200, self.public()
