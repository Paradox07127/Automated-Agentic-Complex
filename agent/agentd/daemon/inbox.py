"""未读 and 最近消息, kept in a file under the shell's launch id: an agentd restart keeps them, a new launch does not."""
import logging
import os
import re
import secrets
import threading
import time

from fsutil import atomic_write_json, read_json

LOG = logging.getLogger(__name__)
UNREAD_LIMIT = 5
RECENT_LIMIT = 20
FEED_ID = re.compile(r"announce-\d+")  # an id this run's feed seq names


def forget_set_aside(path):
    """The copies of path set aside as unreadable go; returns those that stayed, or a folder that cannot be listed."""
    if path is None:
        return []
    try:
        names = os.listdir(path.parent)  # glob takes a folder it cannot list for an empty one
    except FileNotFoundError:
        return []
    except OSError:
        return [path.parent]
    left = []
    aside_name = re.compile(re.escape(path.name) + r"\.unreadable(-\d+)?")
    for aside in (path.parent / name for name in names if aside_name.fullmatch(name)):
        try:
            aside.unlink(missing_ok=True)
        except OSError:
            left.append(aside)
    return left


class Inbox:
    def __init__(self, publish, clock=time.time):
        self._publish = publish
        self._clock = clock
        self._lock = threading.Lock()
        self._path = None
        self._held = False  # the file did not open and stays: it is not written over this run
        self._launch = None
        self._run = secrets.token_hex(4)
        self._unread = []  # {kind, id, text}, newest first
        self._recent = []  # {id, text, at, session_id, unread}, newest first; at in epoch seconds
        self._progress = {}  # announce slot -> ids of its entries since its last terminal
        self._cleared = 0  # the feed seq of the last clear: the follower may still hold announcements up to it

    def keep(self, path, launch):
        """launch: None for an agentd the shell did not start."""
        damaged = False
        try:
            saved = read_json(path)
        except FileNotFoundError:
            saved = {}
        except OSError:
            LOG.warning("inbox file could not be opened; taken as empty and not written this run")
            saved, self._held = {}, True
        except ValueError:
            saved = None
        with self._lock:
            self._path, self._launch = path, launch
            if not isinstance(saved, dict):
                damaged = True
            elif launch is not None and saved.get("launch") == launch:
                try:
                    self._restore(saved)
                except (KeyError, TypeError, AttributeError):
                    damaged = True
                    self._unread, self._recent, self._progress = [], [], {}
            if damaged:
                aside, n = path.with_name(path.name + ".unreadable"), 1
                while aside.exists():
                    n += 1
                    aside = path.with_name(f"{path.name}.unreadable-{n}")
                try:
                    os.replace(path, aside)
                    LOG.warning("inbox file unreadable; moved to %s, taken as empty", aside.name)
                except OSError:
                    LOG.warning("inbox file unreadable and not moved aside; taken as empty and not written this run")
                    self._held = True
            self._save()

    def view(self):
        with self._lock:
            return self._view()

    def announced(self, data):
        """A terminal one takes back the entries its slot posted since the last one."""
        ident = f"announce-{data['seq']}"
        slot = data.get("session_id") or data.get("project") or data["kind"]
        with self._lock:
            if data["seq"] <= self._cleared:
                return
            if data["state"] == "terminal":
                gone = self._progress.pop(slot, [])
                self._recent = [x for x in self._recent if x["id"] not in gone]
            else:
                self._progress.setdefault(slot, []).append(ident)
            entry = {"id": ident, "text": data["headline"], "at": self._clock(), "session_id": data.get("session_id"),
                     "unread": True}
            self._recent = [entry, *(x for x in self._recent if x["id"] != ident)][:RECENT_LIMIT]
            kept = {x["id"] for x in self._recent}
            self._progress = {k: ids for k, v in self._progress.items() if (ids := [i for i in v if i in kept])}
            self._changed()

    def add_unread(self, item):
        with self._lock:
            entry = {"kind": item["kind"], "id": item["id"], "text": item["text"]}
            self._unread = [entry, *(x for x in self._unread if x["id"] != entry["id"])][:UNREAD_LIMIT]
            self._changed()
            return self._view()

    def open_unread(self):
        with self._lock:
            if not self._unread:
                return None
            item = self._unread.pop(0)
            self._changed()
            return item

    def drop_unread(self, ident):
        with self._lock:
            kept = [x for x in self._unread if x["id"] != ident]
            if len(kept) != len(self._unread):
                self._unread = kept
                self._changed()

    def forget_unread(self):
        """False when a file may still hold them."""
        with self._lock:
            self._unread = []
            saved = self._changed()
            return not forget_set_aside(self._path) and saved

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

    def clear(self, seq):
        """Returns the set-aside files that stayed."""
        with self._lock:
            self._cleared = seq
            self._unread, self._recent, self._progress = [], [], {}
            if self._path is not None:
                self._path.unlink(missing_ok=True)  # not _save, which only logs a file it could not write
            left = forget_set_aside(self._path)
            self._publish("inbox", self._view())
            return left

    def follow(self, feed, stopped):
        """main runs it on its own thread."""
        seq = feed.seq
        while not stopped.is_set():
            feed.wait(seq, None)
            for item in feed.since(seq):
                seq = item["seq"]
                if item.get("event") == "announce":
                    self.announced(item["data"])

    def _view(self):
        newest = self._unread[0] if self._unread else None
        return {"unread": newest and {"count": len(self._unread), "text": newest["text"]},
                "recent": [dict(x) for x in self._recent]}

    def _changed(self):
        saved = self._save()
        self._publish("inbox", self._view())
        return saved

    def _save(self):
        """False when a kept file was not written over."""
        if self._path is None:
            return True
        if self._held:
            return False
        try:
            atomic_write_json(self._path, {"launch": self._launch, "run": self._run, "unread": self._unread,
                                           "recent": self._recent, "progress": self._progress}, ensure_ascii=False)
        except OSError as error:
            LOG.warning("inbox not saved: %s", error)
            return False
        return True

    def _restore(self, saved):
        def mark(ident):
            return f"{ident}.{saved['run']}" if FEED_ID.fullmatch(ident) else ident
        self._unread = [{"kind": x["kind"], "id": x["id"], "text": x["text"]} for x in saved["unread"]]
        self._recent = [{"id": mark(x["id"]), "text": x["text"], "at": x["at"], "session_id": x["session_id"],
                         "unread": x["unread"]} for x in saved["recent"]]
        self._progress = {slot: [mark(i) for i in ids] for slot, ids in saved["progress"].items()}
