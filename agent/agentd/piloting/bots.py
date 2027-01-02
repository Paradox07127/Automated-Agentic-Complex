"""The user's own bots, which agentd goes out to when the user lets one drive her."""
from urllib.parse import urlsplit
import uuid

from infra.inputs import clean_model_id, clean_secret, clean_url, valid_header_secret
from infra.secrets import setting_secret
from infra.urls import api_url_problem
from piloting.saved import Saved

FIELDS = ("name", "kind", "url", "model", "user_id")
PORTS = {"http": 80, "ws": 80, "https": 443, "wss": 443}


def service(bot):
    """Who is behind a bot's address: its key and the talk with it go to nobody else."""
    at = urlsplit(bot["url"])
    return f"{bot['kind']} {at.scheme}://{at.hostname}:{at.port or PORTS[at.scheme]}"


class Bots(Saved):
    """id -> FIELDS and key_ref, None without a key"""

    def __init__(self, path, secrets):
        super().__init__(path)
        self.secrets = secrets

    def shown(self):
        return [{"id": ident, **{key: bot[key] for key in FIELDS}, "has_key": bot["key_ref"] is not None} for ident, bot in self._all().items()]

    def saved(self, ident):
        return self._all().get(ident)

    def get(self, ident):
        """(its id and fields, its key or ""), or None."""
        bot = self.saved(ident)
        if bot is None:
            return None
        key = self.secrets.get(bot["key_ref"]) if bot["key_ref"] else None
        return {"id": ident, **bot}, key.decode() if key else ""

    def save(self, body):
        """Why it is not saved, or None. body without id adds one; key None keeps the key it has while its service is the same, "" removes it."""
        onebot = body["kind"] == "onebot"
        url = clean_url(body["url"], schemes=("ws", "wss") if onebot else ("http", "https"),
                        endpoint_suffixes=() if onebot else ("/chat/completions", "/responses"))
        key = body.get("key")
        if key is not None:
            key = clean_secret(key)
            if not valid_header_secret(key):
                return "invalid_api_key"
        if not url.startswith(("ws://", "wss://") if onebot else ("http://", "https://")):
            return "malformed"
        if (problem := api_url_problem(url.replace("ws", "http", 1) if onebot else url)) is not None:
            return problem
        bot = {"name": body["name"].strip(), "kind": body["kind"], "url": url,
               "model": clean_model_id(body.get("model", "")), "user_id": body.get("user_id")}
        with self._lock:
            bots, ident = self._all(), body.get("id") or uuid.uuid4().hex
            before = bots.get(ident)
            if any(other["name"] == bot["name"] for known, other in bots.items() if known != ident):
                return "name_taken"
            if key is None and before is not None and service(before) != service(bot):
                key = ""
            with setting_secret(self.secrets, before and before["key_ref"], "bot-", None if key is None else key.encode()) as ref:
                self._write({**bots, ident: {**bot, "key_ref": ref}})
        return None

    def remove(self, ident):
        with self._lock:
            bots = self._all()
            if ident in bots:
                with setting_secret(self.secrets, bots[ident]["key_ref"], "bot-", b""):
                    self._write({kept: bot for kept, bot in bots.items() if kept != ident})
