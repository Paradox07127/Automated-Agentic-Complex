import logging
import re
import secrets
import sqlite3
import threading
import time

from fsutil import atomic_write_json
from infra.set_aside import load_json, move_aside

LOG = logging.getLogger(__name__)
UNREAD_LIMIT = 5
RECENT_LIMIT = 20
FEED_ID = re.compile(r"announce-\d+")


def _unread_item(item, topic):
    entry = {"kind": item["kind"], "id": item["id"], "text": item["text"]}
    if item["kind"] == "line" and isinstance(topic, str) and topic:
        entry["conversation_id"] = topic
    return entry


class Inbox:
    def __init__(self, publish):
        self._publish = publish
        self._lock = threading.Lock()
        self._path = None
        self._held = False  # the file did not open and stays: it is not written over this run
        self._launch = None
        self._run = secrets.token_hex(4)
        self._unread = []
        self._withdrawn = set()  # line ids
        self._pending = set()  # topic deletes whose file write must be retried
        self._recent = []  # {id, text, at, session_id, unread}, newest first; at in epoch seconds
        self._progress = {}
        self._letters = []  # as Letters.messages gives them

    def keep(self, path, launch):
        """launch: None for an agentd the shell did not start."""
        saved, self._held = load_json(path, LOG)
        with self._lock:
            self._path, self._launch = path, launch
            if saved and launch is not None and saved.get("launch") == launch:
                try:
                    self._restore(saved)
                except (KeyError, TypeError, AttributeError):
                    self._unread, self._recent, self._progress = [], [], {}
                    try:
                        LOG.warning("inbox file unreadable; moved to %s, taken as empty", move_aside(path).name)
                    except OSError:
                        LOG.warning("inbox file unreadable and not moved aside; taken as empty and not written this run")
                        self._held = True
            self._save()

    def view(self):
        with self._lock:
            return self._view()

    def announced(self, data):
        """The ids of the progress rows it replaced."""
        ident = f"announce-{data['seq']}"
        slot = data.get("session_id") or data.get("project") or data["kind"]
        with self._lock:
            gone = []
            if data["state"] == "terminal":
                gone = self._progress.pop(slot, [])
                self._recent = [x for x in self._recent if x["id"] not in gone]
            else:
                self._progress.setdefault(slot, []).append(ident)
            entry = self._add(ident, data["headline"], data.get("session_id"))
            if "timed_texts" in data:
                entry["reminders"] = {"kind": data["kind"], "texts": dict(data["timed_texts"])}
            kept = {x["id"] for x in self._recent}
            self._progress = {k: ids for k, v in self._progress.items() if (ids := [i for i in v if i in kept])}
            self._changed()
            return gone

    def forget_reminder(self, ident, headline):
        with self._lock:
            affected = [row for row in self._recent if row.get("reminders") and ident in row["reminders"]["texts"]]
            for row in affected:
                reminders = row["reminders"]
                del reminders["texts"][ident]
                if reminders["texts"]:
                    row["text"] = headline(reminders["kind"], reminders["texts"].values())
                else:
                    self._recent.remove(row)
            if affected:
                self._changed()

    def notice(self, ident, text):
        """The shell's own entry; a later one of the same id takes its place."""
        with self._lock:
            self._add(ident, text, None)
            self._changed()
            return self._view()

    def letters(self, messages):
        with self._lock:
            self._letters = messages
            self._changed()

    def add_unread(self, item, owner=None):
        with self._lock:
            if item["id"] not in self._withdrawn:
                entry = _unread_item(item, owner)
                self._unread = [entry, *(x for x in self._unread if x["id"] != entry["id"])][:UNREAD_LIMIT]
                self._changed()
            return self._view()

    def open_unread(self, conversations=None):
        with self._lock:
            if not self._unread:
                return None
            item = self._unread[0]
        topic = item.get("conversation_id")
        if conversations is not None and item["kind"] == "line" and topic is None:
            key = item["id"], item["text"]
            topic = conversations.unread_owners([key]).get(key)
        with self._lock:
            if not self._unread or self._unread[0] is not item:
                return None  # already answered
            self._unread.pop(0)
            self._changed()
            return _unread_item(item, topic)

    def unread_ids(self, kind):
        with self._lock:
            return [x["id"] for x in self._unread if x["kind"] == kind]

    def drop_unread(self, *idents):
        """For good: a bubble still up may report one of them later."""
        with self._lock:
            self._withdrawn.update(idents)
            kept = [x for x in self._unread if x["id"] not in idents]
            if len(kept) != len(self._unread):
                self._unread = kept
                self._changed()

    def mark_topic(self, topic, conversations, replay):
        """Before the history goes, tag any unbound copies we can prove are its own. A failed save leaves it intact."""
        with self._lock:
            lines = [x for x in self._unread if x["kind"] == "line" and "conversation_id" not in x]
        # A copy that was opened or fell out of the inbox may still be in a replayed snapshot.
        copies = {(x["id"], x["text"]) for x in lines}
        for item in replay:
            data = item["data"]
            if item.get("event") == "inbox" and "unread_line_id" in data:
                copies.add((data["unread_line_id"], data["unread"]["text"]))
        marked = {key for key, owner in conversations.unread_owners(copies).items() if owner == topic}
        matches = [x for x in lines if (x["id"], x["text"]) in marked]
        if not matches:
            return marked
        with self._lock:
            for entry in matches:
                entry["conversation_id"] = topic
            if not self._save():
                for entry in matches:
                    del entry["conversation_id"]
                raise OSError("could not save the unread lines of the topic")
            return marked

    def forget_topics(self, topics):
        """After the history commit. A retry must also finish the file write when the topic itself is already gone."""
        with self._lock:
            kept = [x for x in self._unread if x.get("conversation_id") not in topics]
            if len(kept) == len(self._unread):
                return self._pending.isdisjoint(topics) or self._save()
            self._unread = kept
            if self._changed():
                return True
            self._pending.update(topics)
            return False

    def finish_deletes(self, conversations):
        """A restart in this launch may have kept the inbox from just before a topic was deleted."""
        with self._lock:
            topics = {x["conversation_id"] for x in self._unread if x["kind"] == "line" and x.get("conversation_id")}
        try:
            self.forget_topics({topic for topic in topics if not conversations.exists(topic)})
        except sqlite3.Error as error:
            LOG.warning("could not read the topics of unread lines: %s", type(error).__name__)

    def read(self, ident):
        with self._lock:
            entry = next((x for x in self._recent if x["id"] == ident), None)
            if entry is None:
                return None
            entry["unread"] = False
            self._changed()
            return entry["session_id"]

    def read_all(self):
        with self._lock:
            for entry in self._recent:
                entry["unread"] = False
            self._changed()

    def _add(self, ident, text, session_id):
        entry = {"id": ident, "text": text, "at": time.time(), "session_id": session_id, "unread": True}
        self._recent = [entry, *(x for x in self._recent if x["id"] != ident)][:RECENT_LIMIT]
        return entry

    def _view(self):
        newest = self._unread[0] if self._unread else None
        recent = [{k: v for k, v in row.items() if k != "reminders"} for row in (*self._recent, *self._letters)]
        return {"unread": newest and {"count": len(self._unread), "text": newest["text"]},
                "recent": sorted(recent, key=lambda x: -x["at"])}

    def _changed(self):
        saved = self._save()
        view = self._view()
        if ids := [key for row in self._recent if row.get("reminders") for key in row["reminders"]["texts"]]:
            view["timed_ids"] = ids
        # Only the newest contributes words. Deleting it or its topic also removes this snapshot from /feed.
        if self._unread:
            newest = self._unread[0]
            if "conversation_id" in newest:
                view["conversation_id"] = newest["conversation_id"]
            else:
                view["unread_line_id"] = newest["id"]
        self._publish("inbox", view)
        return saved

    def _save(self):
        if self._path is None:
            return True
        if self._held:
            return False
        try:
            atomic_write_json(self._path, {"launch": self._launch, "run": self._run, "unread": self._unread,
                                           "recent": self._recent, "progress": self._progress}, ensure_ascii=False)
            self._pending.clear()
        except OSError as error:
            LOG.warning("inbox not saved: %s", error)
            return False
        return True

    def _restore(self, saved):
        def mark(ident):
            return f"{ident}.{saved['run']}" if FEED_ID.fullmatch(ident) else ident
        self._unread = [_unread_item(x, x.get("conversation_id")) for x in saved["unread"]]
        self._recent = [{"id": mark(x["id"]), "text": x["text"], "at": x["at"], "session_id": x["session_id"],
                         "unread": x["unread"], "reminders": x.get("reminders")} for x in saved["recent"]]
        self._progress = {slot: [mark(i) for i in ids] for slot, ids in saved["progress"].items()}
