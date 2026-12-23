"""The desktop stack's cards from agentd's own records: approvals, questions, deliveries, coding reviews, due reminders and
the feed's announcements, with how each shows (`presentation`) and the feed `stack` event after each change. Collapsed
cards and history live in memory only. The shell adds the cards it raises itself, plays the sounds and posts the system
notifications, and says which ones the system showed (`presented`)."""
import logging
import threading
import time

LOG = logging.getLogger(__name__)
AGENT_NAMES = {"claude": "Claude Code", "codex": "Codex", "agentd": "Agentic Complex"}
ELSEWHERE = "已在别处处理"
EXPIRED = "已过期"
LINGER = 8.0
HISTORY_LIMIT = 20
DONE_LIFE = 20.0
BRIEF_LIFE = 30.0
DELIVERY_LIFE = 30.0
ANNOUNCED_KEEP = 512  # announcement seqs remembered, so a repeated one is placed once
NOTES_KEEP = 512
SAFETY_READ = 30.0  # seconds between full reads without an event
COMMITMENT_STATES = ("armed", "triggered", "fulfilled", "cancelled")
WAITS = ("approval", "question", "review", "codingReview")
STACK_EVENTS = ("approval", "task", "delivery", "agent_interaction", "commitment")


class Unavailable(Exception):
    """A read failed: the cards it gave last stay."""


def ms(seconds):
    return round((seconds or 0) * 1000)


def _occurrences(value):
    return {k: v for k, v in value.items() if type(v) is int and v > 0} if isinstance(value, dict) else {}


def _questions(q):
    return (q.get("data") or {}).get("questions") or []


def _is_decided(d):
    return d["state"] in ("accepted", "rejected")


def _is_hidden(row):
    return row.get("redacted") is True or (row.get("delivery") or {}).get("redacted") is True


def _is_decidable(row):
    d = row.get("delivery")
    return not _is_hidden(row) and d is not None and not _is_decided(d) and row["state"] in ("needs_review", "succeeded")


def _verification(value):
    return "auto" if value == "automatic_checks" else "unverified"


def _approval_title(a):
    return f"{a.get('tool_name') or ''}: {a.get('tool_summary') or ''}"


def _approval_since(a, fetched_at):
    """fetched_at − (window_s − seconds_left): the broker keeps no epoch start."""
    return ms(fetched_at) - ms(a["window_s"] - a["seconds_left"])


def approval_card(a, fetched_at):
    agent = AGENT_NAMES.get(a.get("source") or "", a.get("source") or "")
    dispatch = a.get("kind") == "dispatch"
    d, scope = a.get("dispatch"), a.get("session_scope")
    item = {
        "id": a["request_id"], "kind": "approval", "task_id": f"task:{a['request_id']}" if dispatch else None,
        "title": _approval_title(a), "source": f"{agent} · {a['display_session']}" if a.get("display_session") else agent,
        "since": _approval_since(a, fetched_at), "generation": a["generation"],
        "approval_kind": "dispatch" if dispatch else "tool", "agent": a.get("source") or "",
        "display_session": a.get("display_session"), "session_id": a.get("session_id") or "", "tool": a.get("tool_name") or "",
        "summary_truncated": a["summary_truncated"], "cwd": a.get("cwd"), "dangerous": a["dangerous"], "options": a["options"],
        "session_scope": {"kind": scope["kind"], "detail": scope.get("detail") or ""} if scope else None,
        "dispatch": {"target": d.get("target") or "", "cwd": d.get("cwd") or "", "prompt": d.get("prompt") or "",
                     "source": d.get("source") or "", "utterance": d.get("utterance"), "modes": d.get("modes") or [],
                     "mode": d.get("mode") or "", "verify_cmd": d.get("verify_cmd")} if d else None,
        "status": a["status"], "window_s": a["window_s"], "seconds_left": a["seconds_left"], "fetched_at": ms(fetched_at),
        "scope_ok": "allow_session" in a["options"],
    }
    for field, key in (("tool_summary", "cmd"), ("content_preview", "content_preview"), ("summary_length", "orig_len"),
                       ("danger_rule", "danger_rule"), ("trace_id", "trace_id")):
        if a.get(field) is not None:
            item[key] = a[field]
    if a.get("content_preview_truncated"):  # the names the page's approval card reads
        item["content_truncated"], item["content_len"] = True, a["content_preview_length"]
    # Own sessions and dispatches open their task; anything else is an external terminal session.
    own = dispatch or (a.get("display_session") or "").startswith("own:")
    return {"id": a["request_id"], "kind": "approval", "item": item, "session": "task" if own else "terminal", "task_id": None}


def question_card(q, now):
    """`item.source` is left to the page, which words it by `interaction_kind`."""
    data = q.get("data") or {}
    questions = [{"id": x["id"], "question": x["question"],
                  "options": [{"label": o["label"], "description": o["description"]} if o.get("description") is not None
                              else {"label": o["label"]} for o in x.get("options") or []]} for x in _questions(q)]
    job, expires, approval = data.get("job_id"), q.get("expires_at") or 0, q["kind"] == "approval"
    preview = data.get("preview") or {}
    own = preview.get("title") if preview.get("source") == "agentd" else None
    first = _questions(q)[0] if _questions(q) else {}
    item = {
        "id": q["request_id"], "kind": "question", "task_id": f"job:{job}" if job is not None else None,
        "title": own or first.get("question", ""), "source": "", "since": ms(q.get("created_at")),
        "resolved": q["state"] != "pending", "revision": q["revision"],
        "interaction_kind": "approval" if approval else "question", "state": q["state"], "questions": questions,
        "run_id": q.get("run_id") or "", "job_id": job, "generation": q.get("generation") or 0,
        "expires_at": None if expires == 0 else ms(expires), "conversation_id": q.get("conversation_id"),
        "options": [o["label"] for o in first.get("options") or []],
        "seconds_left": None if expires == 0 else max(0, expires - now),
    }
    if data.get("preview_text") is not None:
        item["preview_text"] = data["preview_text"]
    if approval:
        item["dangerous"] = data.get("dangerous") or False
        for key in ("danger_rule", "approval_answers"):
            if data.get(key) is not None:
                item[key] = data[key]
    return {"id": q["request_id"], "kind": "question", "item": item}


def _artifacts(artifacts):
    return [{"artifact_id": a.get("artifact_id") or "", "name": (a.get("path") or "").replace("\\", "/").rsplit("/", 1)[-1],
             "path": a.get("path") or "", "absolute_path": a.get("absolute_path") or "", "version": a.get("version") or 1,
             "sha256": a.get("sha256") or "", "self_checked": a.get("self_checked") or False} for a in artifacts or []]


def _delivery_title(row, d):
    return row.get("title") or d.get("title") or ""


def _delivery_json(row, d):
    def at(key):
        return ms(d[key]) if d.get(key) is not None else None
    return {
        "id": d["delivery_id"], "task_id": d.get("canonical_task_id") or row["canonical_task_id"],
        "version": d.get("delivery_version") or 1, "revision": d["revision"], "generation": d["generation"],
        "run_id": d.get("run_id") or row.get("run_id") or "", "job_id": d.get("job_id") or row.get("job_id"),
        "title": _delivery_title(row, d), "summary": d.get("summary") or "", "outcome": d.get("outcome") or "",
        "redacted": d.get("redacted") or False, "state": d["state"],
        "verification_source": _verification(d.get("verification_source") or row.get("verification_source")),
        "produced_at": ms(d.get("produced_at")), "presented_at": at("presented_at"), "viewed_at": at("viewed_at"),
        "decided_at": at("decided_at"), "artifacts": _artifacts(d.get("artifacts")),
    }


def review_card(row, d):
    """`item.source` is left to the page, which words it with the task's title."""
    title, ident = _delivery_title(row, d), f"r-{d['delivery_id']}"
    item = {"id": ident, "kind": "review", "task_id": d.get("canonical_task_id") or row["canonical_task_id"],
            "delivery_id": d["delivery_id"], "title": f"{title} v{d.get('delivery_version') or 1}", "source": "",
            "since": ms(d.get("presented_at") or d.get("produced_at")), "revision": d["revision"], "generation": d["generation"],
            "verification_source": _verification(d.get("verification_source") or row.get("verification_source"))}
    return {"id": ident, "kind": "review", "source": "delivery", "item": item, "delivery": _delivery_json(row, d),
            "summary": d.get("summary") or "", "lifeS": 60, "lifeTotalS": 60}


def delivery_card(row, d):
    return {"id": f"d-{d['delivery_id']}", "kind": "delivery", "delivery": _delivery_json(row, d),
            "title": _delivery_title(row, d), "summary": d.get("summary") or "", "lifeS": 20, "lifeTotalS": 20}


def coding_card(t):
    """A coding task waiting for 验收; a result's `reason` goes out as is for the page to word, else its output tail is the
    summary. The delivery fields are placeholders the page does not send back."""
    ident, task, title, since = f"c-{t['task_id']}", f"task:{t['task_id']}", t.get("title") or "", ms(t.get("updated_at"))
    result = t.get("result") or {}
    summary = "" if result.get("reason") is not None else result.get("output_tail") or ""
    agent = AGENT_NAMES.get(t["target"], t["target"])
    item = {"id": ident, "kind": "review", "task_id": task, "delivery_id": "", "title": title, "source": f"{agent} │ {title}",
            "since": since, "revision": 0, "generation": 0, "verification_source": "unverified"}
    delivery = {"id": "", "task_id": task, "version": 1, "revision": 0, "generation": 0, "run_id": result.get("run_id") or "",
                "job_id": None, "title": title, "summary": summary, "outcome": "", "redacted": False, "state": "produced",
                "verification_source": "unverified", "produced_at": since, "presented_at": None, "viewed_at": None,
                "decided_at": None, "artifacts": _artifacts(result.get("artifacts"))}
    card = {"id": ident, "kind": "review", "source": "coding", "item": item, "delivery": delivery, "summary": summary,
            "lifeS": 60, "lifeTotalS": 60}
    if result.get("reason") is not None:
        card["reason"] = result["reason"]
    return card


class StackView:
    def __init__(self, publish, sources, notify, clock=time.time):
        """publish(event, data): the /feed publish. sources: approvals(), coding(), questions(), tasks(), commitments(),
        each a list, None when agentd runs without it, or Unavailable; present(row, delivery) -> the delivery after its
        presented receipt or None; seen(commitment_id, revision). notify() -> {"modes": {kind: mode}, "system": bool,
        "hidden": bool}: config.json's notify_* (a sound only shows while quiet), system_notifications, and whether she
        is hidden."""
        self._publish = publish
        self._sources = sources
        self._notify = notify
        self._clock = clock
        self._lock = threading.RLock()
        self._entries = {}  # id -> entry, in arrival order
        self._history = []
        self._announced = {}  # announcement seq -> placed
        self._progress = {}  # announce slot -> ids of its progress cards
        self._notes = []  # ids of system notifications the shell posted that still stand
        self._note_runs = {}  # note id of a delivery -> the run that delivered it
        self._unlisted = set()  # ids of questions no longer listed whose preview the feed's stack events may still carry
        self._retired = set()  # delivery ids whose card ran out or went to a notification
        self._away = {}  # card id -> revision sent to a notification instead of the stack
        self._unposted = {}  # card id -> revision whose notification the system did not show
        self._presented = set()  # delivery_id#revision already reported presented
        self._watched = False  # a page read the stack: deliveries on it count as presented
        self._last = None
        self._cleared = 0  # the feed seq of the last clear: the follower may still hold announcements up to it

    # Reads

    def refresh(self, feed=None):
        """Reads every source; one that fails keeps its cards. feed: the one a delivery found hidden is taken out of."""
        with self._lock:
            now = self._clock()
            for part, read, sync in (("approvals", "approvals", self._sync_approvals), ("coding", "coding", self._sync_coding),
                                     ("questions", "questions", self._sync_questions),
                                     ("deliveries", "tasks", lambda rows, now: self._sync_deliveries(rows, now, feed)),
                                     ("reminders", "commitments", self._sync_reminders)):
                try:
                    rows = getattr(self._sources, read)()
                except Unavailable:
                    continue
                except Exception:
                    LOG.warning("stack: %s not read", part, exc_info=True)
                    continue
                sync(rows or [], now)
            self._sweep(now)
            self._let_go("announce-", self._entries)
            self._changed()
            self._scrub_previews(feed)

    def _sync_approvals(self, rows, now):
        self._sync("approvals", [(a["request_id"], str(a["generation"]), {"kind": "approval", "approval": a, "fetched_at": now},
                                  approval_card(a, now), _approval_since(a, now), _approval_title(a)) for a in rows], now)

    def _sync_questions(self, rows, now):
        self._sync("questions", [(q["request_id"], str(q["revision"]), {"kind": "question", "question": q}, question_card(q, now),
                                  ms(q.get("created_at")), (_questions(q)[0]["question"] if _questions(q) else ""))
                                 for q in rows if q["state"] == "pending"], now)

    def _sync_coding(self, rows, now):
        self._sync("coding", [(f"c-{t['task_id']}", str(t.get("updated_at") or 0), {"kind": "codingReview", "task": t},
                               coding_card(t), ms(t.get("updated_at")), t.get("title") or "")
                              for t in rows if t["state"] == "needs_review" and t["target"] != "character"], now)

    def _sync_deliveries(self, rows, now, feed=None):
        # A hidden one goes as a revoked one does, whether or not its redaction event came: not to history.
        self._forget({row["delivery"]["delivery_id"] for row in rows if row.get("delivery") and _is_hidden(row)} & self._held(), feed)
        listed = {row["delivery"]["delivery_id"] for row in rows if row.get("delivery")}
        self._retired &= listed
        self._presented = {mark for mark in self._presented if mark.rpartition("#")[0] in listed}
        self._let_go("d-", {f"d-{d}" for d in listed})
        fresh = []
        for row in rows:
            d = row.get("delivery")
            if _is_hidden(row) or not d or _is_decided(d):
                continue
            review, done = f"r-{d['delivery_id']}", f"d-{d['delivery_id']}"
            # A presented receipt already gave a newer revision than this read.
            known = self._delivery_of(self._entries.get(review) or self._entries.get(done))
            if known and known["generation"] == d["generation"] and known["revision"] > d["revision"]:
                d, row = known, {**row, "delivery": known}
            key, title = f"{d['delivery_id']}#{d['revision']}#{d['generation']}", _delivery_title(row, d)
            if _is_decidable(row):
                fresh.append((review, key, {"kind": "review", "row": row, "delivery": d}, review_card(row, d),
                              ms(d.get("presented_at") or d.get("produced_at")), f"{title} v{d.get('delivery_version') or 1}"))
            elif d["delivery_id"] not in self._retired and (d["state"] == "produced" or done in self._entries) \
                    and self._away.get(done) is None:
                fresh.append((done, key, {"kind": "delivery", "row": row, "delivery": d}, delivery_card(row, d),
                              ms(d.get("produced_at")), title))
        self._sync("deliveries", fresh, now)
        self._present_shown()

    def _sync_reminders(self, rows, now):
        def covered(c):  # a due announcement's card already stands for its commitment
            return any(e["part"] == "announce" and _occurrences(e["card"].get("commitment_revisions")).get(c["id"]) == c["revision"]
                       for e in self._entries.values())
        self._sync("reminders", [
            (f"rem-{c['id']}", str(c["revision"]), {"kind": "reminder", "commitment": c},
             {"id": f"rem-{c['id']}", "kind": "notice", "variant": "reminder", "title": c["text"], "commitment_id": c["id"],
              "commitment_revisions": {c["id"]: c["revision"]}, "repeats": c["repeat"] is not None}, ms(c.get("due_at")), c["text"])
            for c in rows if c["state"] == "triggered" and not covered(c) and self._away.get(f"rem-{c['id']}") != c["revision"]],
            now)
        self._let_go("rem-", {f"rem-{c['id']}" for c in rows})
        # Each due card whose commitments are all handled or gone leaves for history; one naming none stays.
        open_ = {c["id"] for c in rows if c.get("handled_at") is None}
        for ident, e in list(self._entries.items()):
            if e["part"] != "announce":
                continue
            ids = [x for x in (e["card"].get("commitment_id"), *_occurrences(e["card"].get("commitment_revisions"))) if isinstance(x, str)]
            if ids and not any(x in open_ for x in ids):
                self._to_history(ident, now)

    def _sync(self, part, fresh, now):
        for ident, key, record, card, at, title in fresh:
            until = now + DELIVERY_LIFE if part == "deliveries" and record["kind"] not in WAITS else None
            e = self._entries.get(ident)
            if e is not None:
                if e["key"] == key:
                    continue
                e.update(key=key, record=record, card=card, at=at, title=title, live=True, receipt=None, outcome=None, until=until)
            else:
                self._entries[ident] = self._entry(record, card, at, title, part, key, until)
        ids = {f[0] for f in fresh}
        for ident, e in list(self._entries.items()):
            if ident not in ids and e["part"] == part and e["live"]:
                self._vanish(ident, now)

    def _let_go(self, prefix, kept):
        """Forgets the notification marks of prefix's cards whose ids kept lacks: no source lists them any more."""
        for marks in (self._away, self._unposted):
            for ident in [i for i in marks if i.startswith(prefix) and i not in kept]:
                del marks[ident]

    @staticmethod
    def _entry(record, card, at, title, part, key, until=None):
        return {"record": record, "card": card, "at": at, "title": title, "part": part, "key": key, "live": True,
                "collapsed": False, "receipt": None, "outcome": None, "until": until}

    @staticmethod
    def _delivery_of(e):
        return e["record"]["delivery"] if e is not None and e["record"]["kind"] in ("review", "delivery") else None

    def _present_shown(self):
        """The presented receipt, once per revision, for each delivery card on a stack a page reads."""
        if not self._watched:
            return
        for e in list(self._entries.values()):
            r = e["record"]
            if not e["live"] or r["kind"] not in ("review", "delivery"):
                continue
            d = r["delivery"]
            mark = f"{d['delivery_id']}#{d['revision']}"
            if d["state"] != "produced" or d.get("presented_at") is not None or mark in self._presented:
                continue
            self._presented.add(mark)
            try:
                after = self._sources.present(r["row"], d)
            except Exception:
                LOG.warning("stack: delivery %s not marked presented", d["delivery_id"], exc_info=True)
                continue
            if after is not None:
                self._presented.add(f"{after['delivery_id']}#{after['revision']}")
                self._replace({**r["row"], "delivery": after}, after)

    def _replace(self, row, d):
        for ident in (f"r-{d['delivery_id']}", f"d-{d['delivery_id']}"):
            e = self._entries.get(ident)
            known = self._delivery_of(e)
            if not e or not e["live"] or not known or known["generation"] != d["generation"] or known["revision"] >= d["revision"]:
                continue
            review = e["record"]["kind"] == "review"
            e.update(record={"kind": e["record"]["kind"], "row": row, "delivery": d},
                     card=review_card(row, d) if review else delivery_card(row, d),
                     key=f"{d['delivery_id']}#{d['revision']}#{d['generation']}")

    # Announcements

    def announce(self, data):
        """A feed `announce`: a `reminder_*` is a reminder (`reminder_due` the card that completes its commitments, silent
        while quiet; `reminder_missed` names none, or the next read would clear it), the P1 `focus_done` recap a done notice, any other P1 an error card, a terminal
        one a done notice, the P2 `usage_near_cap` a usage notice shown as a brief one, the rest brief notices. A kind set
        to 不提示 shows nothing; while she is hidden only what may go to a system notification gets a card."""
        with self._lock:
            if data["seq"] <= self._cleared or data["seq"] in self._announced:
                return
            self._announced[data["seq"]] = True
            if len(self._announced) > ANNOUNCED_KEEP:
                del self._announced[next(iter(self._announced))]
            self._place(data, self._clock())
            self._changed()

    def _place(self, a, now):
        ident, terminal, reminder = f"announce-{a['seq']}", a.get("state") == "terminal", a["kind"].startswith("reminder_")
        kind = "reminder" if reminder else "done" if a["kind"] == "focus_done" else "error" if a["level"] == "P1" \
            else "done" if terminal else "brief"
        slot = a.get("session_id") or a.get("project") or a["kind"]
        if terminal:
            gone = self._progress.pop(slot, [])
            for old in gone:
                self._entries.pop(old, None)
            self._notes = [x for x in self._notes if x not in gone]
        elif kind == "brief" and a["kind"] != "usage_near_cap":
            # a terminal takes back only what is still a card or a standing system notification
            self._progress[slot] = [*(x for x in self._progress.get(slot, ()) if x in self._entries or x in self._notes),
                                    ident]
        presentation = self._presentation(kind, silent=reminder and a.get("silent") is True)
        if presentation is None:
            return
        due = _occurrences(a.get("commitment_revisions")) if a["kind"] == "reminder_due" else {}
        if self._notify()["hidden"] and not presentation["system_note"]:
            return  # there is no card spot next to her while she is hidden
        until = None
        if kind == "error":
            card = {"id": ident, "kind": "error", "task_id": a.get("session_id") or "", "title": a["headline"],
                    "reason": a.get("detail") or ""}
        elif kind == "done":
            card = {"id": ident, "kind": "notice", "variant": "done", "title": a["headline"]}
            if a.get("origin") is not None:  # outside a reminder, the dispatch's ledger task
                card["task_id"] = f"task:{a['origin']}"
            until = now + DONE_LIFE
        elif a["kind"] == "reminder_missed":
            card = {"id": ident, "kind": "notice", "variant": "reminder", "title": a["headline"]}
        elif kind == "reminder":
            # A reminder the store no longer lists, or cannot be read for, counts as not repeating.
            try:
                repeat = {c["id"]: c["repeat"] for c in self._sources.commitments() or ()} if due else {}
            except Unavailable:
                repeat = {}
            except Exception:
                LOG.warning("stack: reminders not read for announcement %s", a["seq"], exc_info=True)
                repeat = {}
            card = {"id": ident, "kind": "notice", "variant": "reminder", "title": a["headline"], "commitment_revisions": due,
                    "repeats": any(repeat.get(c) is not None for c in due)}
            if a.get("origin") is not None:
                card["commitment_id"] = a["origin"]
            # A merged card replaces only the listed firings it actually covers.
            for c, revision in due.items():
                listed = self._entries.get(f"rem-{c}")
                if listed is not None and listed["key"] == str(revision):
                    del self._entries[f"rem-{c}"]
        else:
            card = {"id": ident, "kind": "notice", "variant": "usage" if a["kind"] == "usage_near_cap" else "brief",
                    "title": a["headline"]}
            until = now + BRIEF_LIFE
        if kind != "error" and a.get("detail") is not None:
            card["body"] = a["detail"]
        if presentation["system_note"]:
            card["note"] = {"kind": kind, "session_id": a.get("session_id"), "trace_id": a.get("trace_id"),
                            "commitment_id": a.get("origin") if reminder else None}
        self._entries.pop(ident, None)
        self._entries[ident] = self._entry({"kind": "notice", "due": due, "mode": presentation["mode"]}, card, ms(now), a["headline"], "announce", ident, until)

    def _presentation(self, kind, silent=False):
        """How a card of announcement kind shows: its mode (a silent reminder never sounds) and whether the shell sends it
        to a system notification while she is hidden or a fullscreen app is in front; None for 不提示. 简报 never becomes
        a system notification."""
        settings = self._notify()
        mode = settings["modes"].get(kind, "silent")
        if silent and mode == "sound":
            mode = "card"
        if mode == "silent":
            return None
        return {"mode": mode, "system_note": settings["system"] and kind != "brief"}

    # The page's and the shell's steps

    def collapse(self, ident):
        """An error, notice or delivery card leaves for history; any other card folds into the page's queue bar. A
        reminder only folds: agentd lists it until it is snoozed or done. False for no such card."""
        with self._lock:
            e = self._entries.get(ident)
            if e is None:
                return False
            if e["record"]["kind"] in ("notice", "delivery"):
                self._to_history(ident, self._clock())
            else:
                e["collapsed"] = True
            self._changed()
            return True

    def presented(self, ident, posted):
        """The shell posted card ident's system notification (posted: the system showed it): the card leaves the stack and
        each commitment it stands for counts as seen. One the system did not show keeps its card. False for no such card
        or one that does not go to a notification. A silent one left with nothing posted: no commitment counts as seen."""
        with self._lock:
            e = self._entries.get(ident)
            if e is None or not self._note_of(e):
                return False
            revision = self._revision(e)
            if not posted:
                self._unposted[ident] = revision
                self._changed()
                return True
            r = e["record"]
            silent = self._shown_as(e)["mode"] == "silent"
            del self._entries[ident]
            self._away[ident] = revision
            if r["kind"] == "delivery":
                self._retired.add(r["delivery"]["delivery_id"])
            if silent:
                self._changed()
                return True
            self._notes = [*(x for x in self._notes if x != ident), ident][-NOTES_KEEP:]
            if r["kind"] == "delivery":
                self._note_runs[ident] = e["card"]["delivery"]["run_id"]
            self._note_runs = {x: run for x, run in self._note_runs.items() if x in self._notes}
            due = {r["commitment"]["id"]: r["commitment"]["revision"]} if r["kind"] == "reminder" else r.get("due") or {}
            for commitment, rev in due.items():
                try:
                    self._sources.seen(commitment, rev)
                except Exception:
                    LOG.warning("stack: reminder %s not marked seen", commitment, exc_info=True)
            self._changed()
            return True

    def clear(self, seq):
        """POST /reset: the cards, the history and what was remembered of them go, and no announcement the feed numbered up
        to seq is placed after."""
        with self._lock:
            self._cleared = seq
            for kept in (self._entries, self._history, self._announced, self._progress, self._notes, self._note_runs,
                         self._unlisted, self._retired, self._away, self._unposted, self._presented):
                kept.clear()
            self._changed()

    def forget_runs(self, run_ids, feed):
        """Chat history cleared: the delivery and question cards of run_ids, and their system notifications, go as a
        revoked delivery's do, those only the feed's stack events still carry too."""
        with self._lock:
            cards = [*(e["card"] for e in self._entries.values()), *(h["card"] for h in self._history)]
            if feed is not None:
                cards += [c for item in feed.since(0) if item.get("event") == "stack"
                          for c in (*item["data"]["cards"], *(h["card"] for h in item["data"]["history"]))]
            self._forget({c["delivery"]["id"] for c in cards if (c.get("delivery") or {}).get("run_id") in run_ids}
                         | {x[2:] for x, run in self._note_runs.items() if run in run_ids}, feed,
                         {c["id"] for c in cards if c["kind"] == "question" and c["item"]["run_id"] in run_ids})

    def _revoke(self, delivery_id, feed):
        """A delivery whose scope or permission was revoked: its cards, history and notification go, and with them the feed's
        `stack` events that still carry it."""
        self._forget({delivery_id}, feed)

    def _held(self):
        """The delivery ids a card, history entry or notification still carries."""
        cards = [*(e["card"] for e in self._entries.values()), *(h["card"] for h in self._history)]
        return {c["delivery"]["id"] for c in cards if c.get("delivery")} | {x[2:] for x in self._notes if x.startswith("d-")}

    def _forget(self, delivery_ids, feed, card_ids=frozenset()):
        """See _revoke; card_ids: other cards that go the same way; feed None leaves the feed as it is."""
        if not delivery_ids and not card_ids:
            return
        def carries(card):
            return (card.get("delivery") or {}).get("id") in delivery_ids or card["id"] in card_ids
        with self._lock:
            for ident in (*(f"{kind}-{d}" for d in delivery_ids for kind in ("r", "d")), *card_ids):
                self._entries.pop(ident, None)
            self._history = [h for h in self._history if not carries(h["card"])]
            self._notes = [x for x in self._notes if x not in {f"d-{d}" for d in delivery_ids}]
            self._changed()
        if feed is not None:
            feed.redact(lambda item: None if item.get("event") == "stack" and any(
                map(carries, (*item["data"]["cards"], *(h["card"] for h in item["data"]["history"])))) else item)

    def _revision(self, e):
        r = e["record"]
        return r["commitment"]["revision"] if r["kind"] == "reminder" else 0

    def _note_of(self, e):
        """Whether entry e goes to a system notification now: an announcement whose kind may, a new done delivery or a
        due reminder while system notifications are on, never one the system already refused."""
        ident = e["card"]["id"]
        if self._unposted.get(ident) == self._revision(e):
            return False
        r = e["record"]
        if r["kind"] == "notice":
            return "note" in e["card"]
        return r["kind"] in ("delivery", "reminder") and self._notify()["system"]

    def _vanish(self, ident, now, lapsed=False):
        """agentd no longer lists this card: a waiting one shows why for LINGER seconds (`lapsed`: past its deadline),
        anything else leaves for history."""
        e = self._entries[ident]
        r = e["record"]
        if r["kind"] == "approval":
            deadline = r["fetched_at"] + r["approval"]["seconds_left"]
            e["outcome"] = {"kind": "expired", "at": ms(now), "text": None} if deadline <= now \
                else {"kind": "elsewhere", "at": ms(now), "text": ELSEWHERE}
            e["receipt"] = None
        elif r["kind"] == "question":
            # What it asked about, a forget's facts too, is kept only while it is listed.
            if "preview_text" in e["card"]["item"]:
                e["card"] = {**e["card"], "item": {k: v for k, v in e["card"]["item"].items() if k != "preview_text"}}
                self._unlisted.add(ident)
            expires = r["question"].get("expires_at") or 0
            expired = lapsed or (expires > 0 and expires <= now)
            e["receipt"] = EXPIRED if expired else ELSEWHERE
            if r["question"]["kind"] == "approval":
                e["outcome"] = {"kind": "expired", "at": ms(now), "text": None} if expired \
                    else {"kind": "elsewhere", "at": ms(now), "text": ELSEWHERE}
        elif r["kind"] in ("review", "codingReview"):
            e["receipt"] = ELSEWHERE
        else:
            return self._to_history(ident, now)
        e.update(live=False, until=now + LINGER)

    def _to_history(self, ident, now):
        e = self._entries.pop(ident, None)
        if e is None:
            return
        if e["record"]["kind"] == "delivery":
            self._retired.add(e["record"]["delivery"]["delivery_id"])
        card = self._render(e)
        if e["record"]["kind"] == "question":  # what it asked about, a forget's facts too, is kept only while it is listed
            card["item"] = {k: v for k, v in card["item"].items() if k != "preview_text"}
        self._history.insert(0, {"id": f"h-{ident}-{ms(now)}", "at": ms(now), "title": e["title"], "card": card})
        del self._history[HISTORY_LIMIT:]

    def sweep(self, feed=None):
        """feed: the one a question that lapsed takes its preview out of."""
        with self._lock:
            self._sweep(self._clock())
            self._changed()
            self._scrub_previews(feed)

    def _scrub_previews(self, feed):
        """The preview_text of the questions no longer listed out of feed's stack events; feed None leaves them for
        the next call with one."""
        if feed is None or not self._unlisted:
            return
        gone, self._unlisted = self._unlisted, set()

        def strip(card):
            if card["id"] not in gone or "preview_text" not in card.get("item", {}):
                return card
            return {**card, "item": {k: v for k, v in card["item"].items() if k != "preview_text"}}
        feed.redact(lambda item: item if item.get("event") != "stack" else {**item, "data": {
            **item["data"], "cards": [strip(c) for c in item["data"]["cards"]],
            "history": [{**h, "card": strip(h["card"])} for h in item["data"]["history"]]}})

    def _sweep(self, now):
        """Cards whose time is up go to history; a question past its deadline lapses (no event says so)."""
        for ident, e in list(self._entries.items()):
            if e["until"] is not None and e["until"] <= now:
                self._to_history(ident, now)
            elif e["live"] and e["record"]["kind"] == "question":
                expires = e["record"]["question"].get("expires_at") or 0
                if 0 < expires <= now:
                    self._vanish(ident, now)

    # The view

    def view(self, watched=False):
        """`GET /stack` (watched: a page reads it, so its delivery cards count as presented) and the feed `stack` event."""
        with self._lock:
            if watched and not self._watched:
                self._watched = True
                self._present_shown()
            return {**self._view(), "now": ms(self._clock())}

    def _view(self):
        cards = [self._render(e, presentation=True) for e in self._entries.values()]
        pending = sum(1 for e in self._entries.values() if e["live"] and e["record"]["kind"] in WAITS)
        return {"cards": cards, "history": [dict(h) for h in self._history], "pending_count": pending, "notes": list(self._notes)}

    def _render(self, e, presentation=False):
        card = {k: v for k, v in e["card"].items() if k != "note"}
        card["at"] = e["at"]
        if e["collapsed"]:
            card["collapsed"] = True
        if e["receipt"] is not None:
            card["receipt"] = e["receipt"]
        if e["outcome"]:
            card["outcome"] = {k: v for k, v in e["outcome"].items() if k != "text" or v is not None}
        if presentation:
            card["presentation"] = self._shown_as(e)
        return card

    def _shown_as(self, e):
        r = e["record"]
        note = self._note_of(e)
        if r["kind"] == "notice":
            mode = r.get("mode", "card")
        elif r["kind"] == "approval":
            mode = self._notify()["modes"].get("waiting", "silent")
            mode = "card" if mode == "silent" else mode
        elif r["kind"] in ("delivery", "reminder"):
            # A silent one the shell sends away while she is hidden leaves without a notification; on the stack it is a card.
            mode = self._notify()["modes"].get("done" if r["kind"] == "delivery" else "reminder", "silent")
            mode = "card" if mode == "silent" and not note else mode
        else:
            mode = "card"
        shown = {"mode": mode, "system_note": note}
        if note:
            shown["note"] = self._note(e)
        return shown

    @staticmethod
    def _note(e):
        """What the system notification says: its kind for the title and group, the text, and what a click opens."""
        card, r = e["card"], e["record"]
        if r["kind"] == "notice":
            n = card["note"]
            return {"kind": n["kind"], "text": card["title"], "session_id": n["session_id"], "trace_id": n["trace_id"],
                    "commitment_id": n["commitment_id"]}
        if r["kind"] == "delivery":
            return {"kind": "done", "text": card["title"], "session_id": None, "trace_id": None, "commitment_id": None,
                    "task_id": card["delivery"]["task_id"]}
        return {"kind": "reminder", "text": card["title"], "session_id": None, "trace_id": None,
                "commitment_id": r["commitment"]["id"]}

    def _changed(self):
        view = self._view()
        if view != self._last:
            self._last = view
            self._publish("stack", {**view, "now": ms(self._clock())})

    def follow(self, feed, stopped):
        """Places each `announce` and reads again on each record change the feed publishes from now until stopped is set,
        every SAFETY_READ seconds without one, and sweeps each second; main runs it on its own thread."""
        seq, last = feed.seq, self._clock()
        self.refresh(feed)
        while not stopped.is_set():
            feed.wait(seq, 1.0)
            read = False
            for item in feed.since(seq):
                seq = item["seq"]
                if item.get("event") == "announce":
                    self.announce(item["data"])
                elif item.get("event") in STACK_EVENTS:
                    read = True
                    if item["event"] == "commitment":
                        self._settle_commitment(item["data"])
                    elif item["event"] == "delivery" and item["data"]["redacted"]:
                        self._revoke(item["data"]["delivery_id"], feed)
            if read or self._clock() - last >= SAFETY_READ:
                last = self._clock()
                self.refresh(feed)
            else:
                self.sweep(feed)

    def _settle_commitment(self, data):
        """A reminder cancelled, snoozed or completed elsewhere: its due card leaves for history at once."""
        ident = (data.get("commitment") or {}).get("id")
        if not isinstance(ident, str) or data.get("action") not in ("cancelled", "snoozed", "completed"):
            return
        with self._lock:
            now = self._clock()
            for x, e in list(self._entries.items()):
                if e["part"] == "announce" and e["card"].get("commitment_id") == ident:
                    self._to_history(x, now)
