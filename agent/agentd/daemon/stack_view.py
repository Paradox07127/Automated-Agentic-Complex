import logging
import threading
import time

from character_agent.services.deliveries import awaits_review

LOG = logging.getLogger(__name__)
DONE_LIFE = 20.0
BRIEF_LIFE = 30.0
DELIVERY_LIFE = 30.0  # from its production: an older one is no news
NOTES_KEEP = 512
SAFETY_READ = 30.0  # seconds between full reads without an event
COMMITMENT_STATES = ("armed", "triggered", "fulfilled", "cancelled")
STACK_EVENTS = ("approval", "task", "delivery", "agent_interaction", "commitment")


class Unavailable(Exception):
    pass


def ms(seconds):
    return round((seconds or 0) * 1000)


def _occurrences(value):
    return {k: v for k, v in value.items() if type(v) is int and v > 0} if isinstance(value, dict) else {}


def _is_hidden(row):
    return row.get("redacted") is True or (row.get("delivery") or {}).get("redacted") is True


def _note(kind, text, session_id=None, trace_id=None, commitment_id=None, **task):
    return {"kind": kind, "text": text, "session_id": session_id, "trace_id": trace_id, "commitment_id": commitment_id, **task}


class StackView:
    """The cards the bubble draws, and a delivery's or review's title for the shell's sound and system notification."""

    def __init__(self, feed, sources, notify, inbox, clock=time.time):
        """A source gives a list, None when agentd runs without it, or Unavailable."""
        self._inbox = inbox
        self._feed = feed
        self._sources = sources
        self._notify = notify
        self._clock = clock
        self._lock = threading.RLock()
        self._entries = {}
        self._waiting = {}  # by source, how many wait for the user
        self._notes = []
        self._note_runs = {}
        self._away = {}
        self._unposted = {}
        self._last = self._view()

    def refresh(self):
        with self._lock:
            now = self._clock()
            for read, sync in (("approvals", self._sync_approvals), ("coding", self._sync_coding),
                               ("questions", self._sync_questions), ("tasks", self._sync_deliveries),
                               ("commitments", self._sync_reminders)):
                try:
                    rows = getattr(self._sources, read)()
                except Unavailable:
                    continue
                except Exception:
                    LOG.warning("stack: %s not read", read, exc_info=True)
                    continue
                sync(rows or [], now)
            self._let_go("announce-", self._entries)
            self.sweep()

    def _sync_approvals(self, rows, now):
        self._waiting["approvals"] = len(rows)
        self._sync("approvals", [
            {"card": {"id": a["request_id"], "kind": "approval", "fetched_at": ms(now), "approval": a},
             "key": a["generation"], "at": ms(a["created_at"]), "level": "waiting"} for a in rows])

    def _sync_questions(self, rows, now):
        pending = [q for q in rows if q["state"] == "pending"]
        self._waiting["questions"] = len(pending)
        self._sync("questions", [
            {"card": {"id": q["request_id"], "kind": "question", "request": q}, "key": q["revision"],
             "at": ms(q["created_at"]), "run_id": q["run_id"]} for q in pending if q["kind"] == "approval"])

    def _sync_coding(self, rows, now):
        self._waiting["coding"] = sum(t["state"] == "needs_review" and t["target"] != "character" for t in rows)

    def _sync_deliveries(self, rows, now):
        rows = [row for row in rows if row.get("delivery")]
        hidden = {f"d-{row['delivery']['delivery_id']}" for row in rows if _is_hidden(row)}
        self._notes = [x for x in self._notes if x not in hidden]
        listed = {f"d-{row['delivery']['delivery_id']}" for row in rows}
        self._let_go("d-", listed)
        fresh = []
        for row in rows:
            d = row["delivery"]
            if _is_hidden(row) or d["state"] in ("accepted", "rejected"):
                continue
            review, done, until = awaits_review(row), f"d-{d['delivery_id']}", d["produced_at"] + DELIVERY_LIFE
            if not review and (until <= now or done in self._away or d["state"] != "produced" and done not in self._entries):
                continue
            title, task = row.get("title") or d.get("title") or "", d.get("canonical_task_id") or row["canonical_task_id"]
            level = "error" if row["state"] == "failed" else "done"
            fresh.append({"card": {"id": f"r-{d['delivery_id']}" if review else done, "kind": "review" if review else "delivery",
                                   "title": title, "task_id": task},
                          "key": (d["revision"], d["generation"]), "at": ms(d["produced_at"]),
                          "run_id": d.get("run_id") or row.get("run_id"), "level": level if until > now else None,
                          **({} if review else {"until": until, "note": _note(level, title, task_id=task)})})
        self._waiting["tasks"] = sum(e["card"]["kind"] == "review" for e in fresh)
        self._sync("deliveries", fresh)

    def _sync_reminders(self, rows, now):
        def covered(c):
            return any(e["part"] == "announce" and e["card"].get("commitment_revisions", {}).get(c["id"]) == c["revision"]
                       for e in self._entries.values())
        fresh = []
        for c in rows:
            ident = f"rem-{c['id']}"
            shown = self._entries.get(ident)
            if shown and c["state"] == "fulfilled" and c["seen_at"] is not None and c["handled_at"] is None:
                fresh.append(shown)  # seen on this card, which stays until the user closes it
            elif c["state"] == "triggered" and not covered(c) and self._away.get(ident) != c["revision"]:
                fresh.append({"card": {"id": ident, "kind": "notice", "variant": "reminder", "title": c["text"],
                                       "commitment_id": c["id"], "commitment_revisions": {c["id"]: c["revision"]}},
                              "key": c["revision"], "at": ms(c.get("due_at")), "level": "reminder",
                              "note": _note("reminder", c["text"], commitment_id=c["id"])})
        self._sync("reminders", fresh)
        self._let_go("rem-", {f"rem-{c['id']}" for c in rows})
        open_ = {c["id"] for c in rows if c.get("handled_at") is None}
        for ident, e in list(self._entries.items()):
            if e["part"] != "announce":
                continue
            ids = [x for x in (e["card"].get("commitment_id"), *e["card"].get("commitment_revisions", {})) if x is not None]
            if ids and not any(x in open_ for x in ids):
                del self._entries[ident]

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
            for ident in [i for i in marks if i.startswith(prefix) and i not in kept]:
                del marks[ident]

    def announce(self, data):
        with self._lock:
            replaced = self._inbox.announced(data)
            if replaced is None:
                return
            for ident in replaced:
                if ident in self._entries and self._entries[ident]["card"].get("variant") == "brief":
                    del self._entries[ident]
            self._place(data, self._clock())
            self._changed()

    def _place(self, a, now):
        ident, terminal, reminder = f"announce-{a['seq']}", a.get("state") == "terminal", a["kind"].startswith("reminder_")
        kind = "reminder" if reminder else "done" if a["kind"] == "focus_done" else "error" if a["level"] == "P1" \
            else "done" if terminal else "brief"
        settings = self._notify()
        mode = settings["modes"].get(kind, "silent")
        if mode == "silent":
            return
        noted = settings["system"] and kind != "brief"
        if settings["hidden"] and not noted:
            return
        if a.get("silent") is True and reminder:
            mode = "card"
        due = _occurrences(a.get("commitment_revisions")) if a["kind"] == "reminder_due" else {}
        until = None
        if kind == "error":
            card = {"id": ident, "kind": "error", "task_id": a.get("session_id") or "", "title": a["headline"],
                    "reason": a.get("detail") or ""}
        elif kind == "done":
            card = {"id": ident, "kind": "notice", "variant": "done", "title": a["headline"]}
            if a.get("origin") is not None:
                card["task_id"] = f"task:{a['origin']}"
            until = now + DONE_LIFE
        elif kind == "reminder":
            card = {"id": ident, "kind": "notice", "variant": "reminder", "title": a["headline"]}
            if a["kind"] == "reminder_due":
                card["commitment_revisions"] = due
                if a.get("origin") is not None:
                    card["commitment_id"] = a["origin"]
            for c, revision in due.items():
                listed = self._entries.get(f"rem-{c}")
                if listed is not None and listed["key"] == revision:
                    del self._entries[f"rem-{c}"]
        else:
            card = {"id": ident, "kind": "notice", "variant": "usage" if a["kind"] == "usage_near_cap" else "brief",
                    "title": a["headline"]}
            until = now + BRIEF_LIFE
        if kind != "error" and a.get("detail") is not None:
            card["body"] = a["detail"]
        self._entries[ident] = {"card": card, "part": "announce", "at": ms(now), "until": until, "mode": mode, "collapsed": False}
        if noted:
            self._entries[ident]["note"] = _note(kind, a["headline"], a.get("session_id"), a.get("trace_id"),
                                                 a.get("origin") if reminder else None)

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
            revision = self._revision(e)
            if not posted:
                self._unposted[ident] = revision
                self._changed()
                return True
            silent = self._mode(e) == "silent"
            del self._entries[ident]
            self._away[ident] = revision
            if not silent:
                self._notes = [*(x for x in self._notes if x != ident), ident][-NOTES_KEEP:]
                self._note_runs[ident] = e.get("run_id")
                self._note_runs = {x: run for x, run in self._note_runs.items() if x in self._notes}
                for commitment, rev in e["card"].get("commitment_revisions", {}).items():
                    try:
                        self._sources.seen(commitment, rev)
                    except Exception:
                        LOG.warning("stack: reminder %s not marked seen", commitment, exc_info=True)
            self._changed()
            return True

    def clear(self, seq):
        with self._lock:
            for kept in (self._entries, self._waiting, self._notes, self._note_runs, self._away, self._unposted):
                kept.clear()
            self._changed()
            return self._inbox.clear(seq)

    def forget_runs(self, run_ids):
        with self._lock:
            for ident in [i for i, e in self._entries.items() if e.get("run_id") in run_ids]:
                del self._entries[ident]
            self._notes = [x for x in self._notes if self._note_runs.get(x) not in run_ids]
            self._changed()

    @staticmethod
    def _revision(e):
        return e["key"] if e["part"] == "reminders" else 0

    def _noted(self, e):
        return "note" in e and self._unposted.get(e["card"]["id"]) != self._revision(e) \
            and (e["part"] == "announce" or self._notify()["system"])

    def _mode(self, e):
        if e["part"] == "announce":
            return e["mode"]
        level = e.get("level")  # None: a role's own approval and an old review do not sound
        mode = self._notify()["modes"].get(level, "silent") if level else "card"
        return "card" if mode == "silent" and not self._noted(e) else mode

    def sweep(self):
        with self._lock:
            now = self._clock()
            for ident in [i for i, e in self._entries.items() if e.get("until") is not None and e["until"] <= now]:
                del self._entries[ident]
            self._changed()

    def view(self):
        with self._lock:
            return {**self._view(), "now": ms(self._clock())}

    def _view(self):
        return {"cards": [self._render(e) for e in self._entries.values()], "pending_count": sum(self._waiting.values()),
                "notes": list(self._notes)}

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
                due = min([last + SAFETY_READ, *(e["until"] for e in self._entries.values() if e.get("until") is not None)])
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
                    if item["event"] == "commitment":
                        self._settle_commitment(item["data"])
            if read or self._clock() - last >= SAFETY_READ:
                last = self._clock()
                self.refresh()
            else:
                self.sweep()

    def _settle_commitment(self, data):
        ident = (data.get("commitment") or {}).get("id")
        if not isinstance(ident, str) or data.get("action") not in ("cancelled", "snoozed", "completed"):
            return
        with self._lock:
            for x, e in list(self._entries.items()):
                if e["part"] == "announce" and e["card"].get("commitment_id") == ident:
                    del self._entries[x]
