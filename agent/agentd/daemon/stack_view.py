import logging
import threading
import time

from brain.egress import redact
from infra.fault import fault
from personal.timed import reminder_revision

LOG = logging.getLogger(__name__)
DONE_LIFE = 20.0
BRIEF_LIFE = 30.0
DELIVERY_LIFE = 30.0  # from the end of the work: an older one is no news
NOTES_KEEP = 512
SAFETY_READ = 30.0  # seconds between full reads without an event
ASKS = ("approvals", "questions")  # what waits for the user's word
STACK_EVENTS = ("approval", "work", "agent_interaction", "timed")
INBOX_FIRST = ("reminder_due", "reminder_missed", "store_restored")


class Unavailable(Exception):
    pass


def ms(seconds):
    return round((seconds or 0) * 1000)


def _note(kind, text, session_id=None, **task):
    return {"kind": kind, "text": text, "session_id": session_id, **task}


class StackView:
    """The cards the bubble draws, and the title of ended work for the shell's sound and system notification."""

    def __init__(self, feed, sources, notify, inbox, clock=time.time):
        """A source gives a list, None when agentd runs without it, or Unavailable."""
        self._inbox = inbox
        self._feed = feed
        self._sources = sources
        self._notify = notify
        self._clock = clock
        self._lock = threading.RLock()
        self._entries = {}
        self._notes = []
        self._note_runs = {}
        self._away = set()
        self._unposted = set()
        self._held = None  # clock time since when she plays cards
        self._last = self._view()

    def refresh(self):
        with self._lock:
            now = self._clock()
            for read, sync in (("approvals", self._sync_approvals), ("questions", self._sync_questions),
                               ("work", self._sync_deliveries), ("reminders", self._sync_reminders)):
                try:
                    rows = getattr(self._sources, read)(*([self._news_from(now)] if read == "work" else []))
                except Unavailable:
                    continue
                except Exception as error:
                    LOG.warning("stack: %s not read", read, exc_info=True, extra=fault(error))
                    continue
                sync(rows or [], now)
            self._let_go("announce-", self._entries)
            self.sweep()

    def _sync_approvals(self, rows, now):
        self._sync("approvals", [
            {"card": {"id": a["request_id"], "kind": "approval", "fetched_at": ms(now), "approval": a},
             "key": a["generation"], "at": ms(a["created_at"]), **({"run_id": a["work"]["run_id"]} if a["work"] else {"level": "waiting"})}
            for a in rows])

    def _sync_questions(self, rows, now):
        self._sync("questions", [
            {"card": {"id": q["request_id"], "kind": "question", "request": q}, "key": q["revision"],
             "at": ms(q["created_at"]), "run_id": q["run_id"]} for q in rows])

    def _news_from(self, now):
        """The end of the oldest work whose card may still show: what ended before the card table or during it has its time after it."""
        return min([self._held or now, *(e["at"] / 1000 for e in self._entries.values() if e["part"] == "deliveries")]) - DELIVERY_LIFE

    def _sync_deliveries(self, rows, now):
        self._let_go("d-", {f"d-{row['run_id']}" for row in rows})
        fresh = []
        for row in rows:
            ident, until = f"d-{row['run_id']}", row["ended_at"] + DELIVERY_LIFE
            if row["withdrawn"] or until <= (self._held or now) and ident not in self._entries or ident in self._away:
                continue
            title, task = row["title"], f"{row['kind']}:{row['id']}"
            level = "error" if row["state"] == "failed" else "done"
            fresh.append({"card": {"id": ident, "kind": "delivery", "title": title, "task_id": task},
                          "key": row["ended_at"], "at": ms(row["ended_at"]), "until": until,
                          "run_id": row["run_id"], "level": level, "note": _note(level, redact(title, contacts=False)[0], task_id=task)})
        self._sync("deliveries", fresh)

    def _sync_reminders(self, rows, now):
        current = {c["id"]: (revision, c) for c in rows if (revision := reminder_revision(c)) is not None}
        covered = set()
        for ident, e in list(self._entries.items()):
            revisions = e["card"].get("timed_revisions")
            if e["part"] != "announce" or not revisions:
                continue
            kept = {k: v for k, v in revisions.items() if k in current and current[k][0] == v}
            if not kept:
                del self._entries[ident]
                continue
            if kept != revisions:
                title = "\n".join(e["texts"].get(k, current[k][1]["text"]) for k in kept)
                e["card"] = {**e["card"], "timed_revisions": kept, "title": title}
                if "note" in e:
                    e["note"] = _note("reminder", redact(title, contacts=False)[0])
            covered.update(kept)
        fresh, active = [], set()
        for key, (revision, c) in current.items():
            # A late system notification receipt or a closed bubble belongs to just one firing.
            ident = f"rem-{key}-{revision}"
            active.add(ident)
            shown = self._entries.get(ident)
            if shown and c["seen_at"] is not None:
                fresh.append(shown)  # seen on this card, which stays until the user closes it
            elif c["state"] == "due" and key not in covered and ident not in self._away:
                fresh.append({"card": {"id": ident, "kind": "notice", "variant": "reminder", "title": c["text"],
                                       "timed_revisions": {key: revision}},
                              "key": (revision, c["text"]), "at": ms(c["at"]), "level": "reminder",
                              "note": _note("reminder", redact(c["text"], contacts=False)[0])})
        self._sync("reminders", fresh)
        self._let_go("rem-", active)

    def _sync(self, part, fresh):
        for e in fresh:
            ident = e["card"]["id"]
            shown = self._entries.get(ident)
            if shown is None or shown["key"] != e["key"]:
                self._entries[ident] = {**e, "part": part, "collapsed": shown is not None and shown["collapsed"]}
        listed = {e["card"]["id"] for e in fresh}
        for ident in [i for i, e in self._entries.items() if e["part"] == part and i not in listed]:
            del self._entries[ident]

    def _let_go(self, prefix, kept):
        for marks in (self._away, self._unposted):
            marks.difference_update({i for i in marks if i.startswith(prefix) and i not in kept})

    def announce(self, data):
        with self._lock:
            replaced = () if data["kind"] in INBOX_FIRST else self._inbox.announced(data)
            for ident in replaced:
                if ident in self._entries and self._entries[ident]["card"].get("variant") == "brief":
                    del self._entries[ident]
            self._place(data, self._clock())
            self._changed()

    def _place(self, a, now):
        ident, terminal, reminder = f"announce-{a['seq']}", a.get("state") == "terminal", a["kind"].startswith("reminder_")
        kind = "reminder" if reminder else "done" if a["kind"] in ("focus_done", "focus_round", "focus_back", "dailies_done") else "error" if a["level"] == "P1" \
            else "done" if terminal else "external" if a["kind"].startswith("integration_") else "brief"
        settings = self._notify()
        # The end of a break calls the user back, as a reminder does.
        level = "reminder" if a["kind"] == "focus_back" else kind
        mode = "card" if kind == "external" else settings["modes"].get(level, "silent")
        if mode == "silent" or reminder and a.get("silent"):
            return
        noted = settings["system"] and kind not in ("brief", "external")
        if settings["hidden"] and not noted:
            return
        until = None
        task = {"task_id": f"task:{a['origin']}"} if a["kind"] == "task_interrupted" else {}
        if kind == "error":
            card = {"id": ident, "kind": "error", "task_id": a.get("session_id") or "", **task, "title": a["headline"],
                    "reason": a.get("detail") or ""}
        elif kind == "done":
            card = {"id": ident, "kind": "notice", "variant": "done", "title": a["headline"]}
            if a.get("origin") is not None:
                card["task_id"] = f"task:{a['origin']}"
            elif a["kind"] == "dailies_done":
                card["task_id"] = ""  # no page tells more
            until = now + DONE_LIFE
        elif kind == "reminder":
            card = {"id": ident, "kind": "notice", "variant": "reminder", "title": a["headline"],
                    "timed_revisions": a["timed_revisions"]}
            for c, revision in a["timed_revisions"].items():
                self._entries.pop(f"rem-{c}-{revision}", None)
        else:
            card = {"id": ident, "kind": "notice", "variant": "usage" if a["kind"] == "usage_near_cap" else "brief",
                    "title": a["headline"]}
            until = now + BRIEF_LIFE
        if kind != "error" and a.get("detail") is not None:
            card["body"] = a["detail"]
        self._entries[ident] = {"card": card, "part": "announce", "at": ms(now), "until": until, "level": level, "mode": mode, "collapsed": False,
                                "texts": a.get("timed_texts", {})}
        if noted:
            self._entries[ident]["note"] = _note(kind, redact(a["headline"], contacts=False)[0], a.get("session_id"), **task)

    def collapse(self, ident):
        with self._lock:
            e = self._entries.get(ident)
            if e is None:
                return False
            if e["part"] == "announce":
                del self._entries[ident]
            else:
                e["collapsed"] = True
            self._changed()
            return True

    def presented(self, ident, posted):
        with self._lock:
            e = self._entries.get(ident)
            if e is None or not self._noted(e):
                return False
            if not posted:
                self._unposted.add(ident)
                self._changed()
                return True
            silent = self._mode(e) == "silent"
            del self._entries[ident]
            self._away.add(ident)
            if not silent:
                self._notes = [*(x for x in self._notes if x != ident), ident][-NOTES_KEEP:]
                self._note_runs[ident] = e.get("run_id")
                self._note_runs = {x: run for x, run in self._note_runs.items() if x in self._notes}
                for timed, rev in e["card"].get("timed_revisions", {}).items():
                    try:
                        self._sources.seen(timed, rev)
                    except Exception as error:
                        LOG.warning("stack: reminder %s not marked seen", timed, exc_info=True, extra=fault(error))
            self._changed()
            return True

    def forget_runs(self, run_ids):
        with self._lock:
            for ident in [i for i, e in self._entries.items() if e.get("run_id") in run_ids]:
                del self._entries[ident]
            self._notes = [x for x in self._notes if self._note_runs.get(x) not in run_ids]
            self._changed()

    def _noted(self, e):
        return "note" in e and e["card"]["id"] not in self._unposted \
            and (e["part"] == "announce" or self._notify()["system"])

    def _mode(self, e):
        mode = e["mode"] if e["part"] == "announce" else self._notify()["modes"].get(e.get("level", "own"), "silent")
        return "card" if mode == "sound" and e.get("rung") or mode == "silent" and not self._noted(e) else mode

    def hold(self, on):
        """While she plays cards only what waits for the user's word shows; the rest comes after them for the time it had left."""
        with self._lock:
            if on == (self._held is not None):
                return
            now = self._clock()
            if on:
                self._held = now
                for e in self._entries.values():
                    if e["part"] not in ASKS:
                        e["rung"] = True  # the shell takes a card that comes back for a new one
            else:
                settings = self._notify()
                modes = settings["modes"]
                for ident, e in list(self._entries.items()):
                    if e["part"] == "announce" and not settings["system"]:
                        e.pop("note", None)
                    if e["part"] == "announce" and not e.get("rung") and e["level"] != "external":
                        e["mode"] = modes[e["level"]]
                        if e["mode"] == "silent":
                            del self._entries[ident]
                    if e.get("until") is not None:
                        e["until"] += now - max(self._held, e["at"] / 1000)
                self._held = None
            self._changed()

    def _ends(self):
        """{id: the time its card goes by itself}"""
        return {} if self._held is not None else {i: e["until"] for i, e in self._entries.items() if e.get("until") is not None}

    def sweep(self):
        with self._lock:
            now = self._clock()
            for ident in [i for i, until in self._ends().items() if until <= now]:
                del self._entries[ident]
            self._changed()

    def view(self):
        with self._lock:
            return {**self._view(), "now": ms(self._clock())}

    def _view(self):
        return {"cards": [self._render(e) for e in self._entries.values() if self._held is None or e["part"] in ASKS], "notes": list(self._notes)}

    def _render(self, e):
        noted = self._noted(e)
        return {**e["card"], "at": e["at"], **({"collapsed": True} if e["collapsed"] else {}),
                "presentation": {"mode": self._mode(e), "system_note": noted, **({"note": e["note"]} if noted else {})}}

    def _changed(self):
        view = self._view()
        if view != self._last:
            self._last = view
            # Each view replaces the one before it: a replay holds no card that has left.
            self._feed.redact(lambda item: None if item.get("event") == "stack" else item)
            self._feed.publish("stack", {**view, "now": ms(self._clock())})

    def follow(self, stopped):
        seq, last = self._feed.seq, self._clock()
        self.refresh()
        while True:
            with self._lock:  # an end set after this comes with a stack event, which ends the wait
                due = min([last + SAFETY_READ, *self._ends().values()])
            self._feed.wait(seq, max(0, due - self._clock()))
            if stopped.is_set():
                return
            read = False
            for item in self._feed.since(seq):
                seq = item["seq"]
                if item.get("event") == "announce":
                    self.announce(item["data"])
                elif item.get("event") in STACK_EVENTS:
                    read = True
            if read or self._clock() - last >= SAFETY_READ:
                last = self._clock()
                self.refresh()
            else:
                self.sweep()
