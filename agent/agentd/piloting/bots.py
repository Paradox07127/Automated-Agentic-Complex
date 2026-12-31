"""The user's own bots, which agentd goes out to when the user lets one drive her."""
import logging
import threading
import uuid

from fsutil import atomic_write_json
from infra.secrets import setting_secret
from infra.set_aside import load_json
from infra.urls import api_url_problem

LOG = logging.getLogger(__name__)
FIELDS = ("name", "kind", "url", "model", "user_id")


class Bots:
    def __init__(self, path, secrets):
        self.path, self.secrets, self._lock = path, secrets, threading.Lock()
        self._bots = load_json(path, LOG)[0] or {}  # id -> FIELDS and key_ref, None without a key

    def shown(self):
        return [{"id": ident, **{key: bot[key] for key in FIELDS}, "has_key": bot["key_ref"] is not None} for ident, bot in self._bots.items()]

    def get(self, ident):
        """(its fields, its key or ""), or None."""
        bot = self._bots.get(ident)
        if bot is None:
            return None
        key = self.secrets.get(bot["key_ref"]) if bot["key_ref"] else None
        return bot, key.decode() if key else ""

    def save(self, body):
        """Why it is not saved, or None. body without id adds one; key None keeps the key it has, "" removes it."""
        url, key = body["url"].strip(), body.get("key")
        if not url.startswith(("ws://", "wss://") if body["kind"] == "onebot" else ("http://", "https://")):
            return "malformed"
        if (problem := api_url_problem(url.replace("ws", "http", 1) if body["kind"] == "onebot" else url)) is not None:
            return problem
        with self._lock:
            ident = body.get("id") or uuid.uuid4().hex
            name, before = body["name"].strip(), self._bots.get(ident)
            if any(bot["name"] == name for other, bot in self._bots.items() if other != ident):
                return "name_taken"
            ref = before and before["key_ref"]
            with setting_secret(self.secrets, ref, "bot-", None if key is None else key.strip().encode()) as ref:
                self._save({**self._bots, ident: {"name": name, "kind": body["kind"], "url": url, "model": body.get("model", "").strip(),
                                                  "user_id": body.get("user_id"), "key_ref": ref}})
        return None

    def remove(self, ident):
        with self._lock:
            bot = self._bots.get(ident)
            if bot is None:
                return
            with setting_secret(self.secrets, bot["key_ref"], "bot-", b""):
                self._save({kept: other for kept, other in self._bots.items() if kept != ident})

    def _save(self, bots):
        atomic_write_json(self.path, bots)
        self._bots = bots
