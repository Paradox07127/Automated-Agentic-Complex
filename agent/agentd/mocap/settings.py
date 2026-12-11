"""Persisted settings and Bearer credential for the external video mocap service (--mocap-url)."""
import json
import logging
from pathlib import Path
import threading

from fsutil import atomic_write_json
from infra.secrets import setting_secret

LOG = logging.getLogger(__name__)
ENGINES = ("auto", "instant", "gemx_fah")
DEFAULT = {
    "engine": "auto",
    "anime_style": True,
    "include_hands": True,
    "include_face": True,
}
MAX_TOKEN = 4096


class MocapSettings:
    def __init__(self, state_dir, secrets):
        self.secrets = secrets
        self.path = Path(state_dir) / "mocap-settings.json"
        self._lock = threading.RLock()
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            if not isinstance(error, FileNotFoundError):
                LOG.warning("mocap settings unreadable: %r", error)
            saved = {}
        saved = saved if isinstance(saved, dict) else {}
        self.token_ref = saved.get("token_ref") if isinstance(saved.get("token_ref"), str) else None
        self.engine = saved.get("engine") if saved.get("engine") in ENGINES else DEFAULT["engine"]
        self.anime_style = bool(saved.get("anime_style")) if isinstance(saved.get("anime_style"), bool) else DEFAULT["anime_style"]
        self.include_hands = bool(saved.get("include_hands")) if isinstance(saved.get("include_hands"), bool) else DEFAULT["include_hands"]
        self.include_face = bool(saved.get("include_face")) if isinstance(saved.get("include_face"), bool) else DEFAULT["include_face"]

    def token(self):
        """The service token, or None when none is saved."""
        with self._lock:
            value = self.secrets.get(self.token_ref) if self.token_ref else None
        return value.decode("utf-8") if value else None

    def public(self):
        """GET /mocap/settings payload without exposing the secret token."""
        with self._lock:
            return {
                "engine": self.engine,
                "anime_style": self.anime_style,
                "include_hands": self.include_hands,
                "include_face": self.include_face,
                "token_set": self.token() is not None,
            }

    def update(self, body):
        """PUT /mocap/settings {engine?, anime_style?, include_hands?, include_face?, token?}."""
        if not isinstance(body, dict):
            return 400, {"error": "invalid_payload"}
        engine = body.get("engine", self.engine)
        if engine not in ENGINES:
            return 400, {"error": "invalid_engine"}
        for key in ("anime_style", "include_hands", "include_face"):
            if key in body and not isinstance(body[key], bool):
                return 400, {"error": f"invalid_{key}"}
        token = body.get("token")
        if "token" in body and (not isinstance(token, str) or len(token) > MAX_TOKEN):
            return 400, {"error": "invalid_token"}

        with self._lock:
            saved = {
                "engine": engine,
                "anime_style": body.get("anime_style", self.anime_style),
                "include_hands": body.get("include_hands", self.include_hands),
                "include_face": body.get("include_face", self.include_face),
            }
            value = token.strip().encode("utf-8") if token is not None else None
            with setting_secret(self.secrets, self.token_ref, "mocap-", value) as ref:
                if ref:
                    saved["token_ref"] = ref
                atomic_write_json(self.path, saved)
            self.token_ref = saved.get("token_ref")
            self.engine = saved["engine"]
            self.anime_style = saved["anime_style"]
            self.include_hands = saved["include_hands"]
            self.include_face = saved["include_face"]
        return 200, self.public()

    def clear_token(self):
        """Remove the saved token when the configured service endpoint moves."""
        self.update({"token": ""})
