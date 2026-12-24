from infra.token_settings import TokenSettings

OPTIONS = ("include_hands", "include_face")


class MocapSettings(TokenSettings):
    def __init__(self, state_dir, secrets, url=None, earlier_url=None):
        saved = self._open(state_dir, secrets, "mocap", url, earlier_url)
        for key in OPTIONS:
            setattr(self, key, saved[key] if isinstance(saved.get(key), bool) else True)

    def _fields(self):
        return {key: getattr(self, key) for key in OPTIONS}

    def public(self):
        with self._lock:
            return {**self._fields(), "token_set": self.token() is not None}

    def update(self, body):
        if self._bad_token(body):
            return 400, {"error": "invalid_token"}

        with self._lock:
            if self._refused:
                return 409, {"error": "settings_unreadable"}
            saved = {**self._fields(), **{key: body[key] for key in OPTIONS if key in body}}
            self._save(saved, body.get("token"))
            for key in OPTIONS:
                setattr(self, key, saved[key])
        return 200, self.public()
