from contextlib import suppress
import logging
import time

from infra import plugins
from infra.loop_failures import LoopFailures
from character.moment import RESULT, SOON_OVER, TIMED
from daemon.tracing import trace_error
from personal.timed import reminder_revision, repeats

FAILURES = LoopFailures(logging.getLogger(__name__))


class TimedMixin:
    """What her one list of later things does when its time comes, and how it is changed."""
    _later = ()  # (seq, {id: revision}) of due reminders to say once the user's words and her answer end
    timed_held = False  # while agentd starts: a replayed job can make work due before anything can be said
    jobs_held = False  # until startup has finished deleting what a job could read

    def _timed_waiting(self):
        timed = self.timed
        return timed is not None and not self.timed_held and not self.closing and (bool(self.broker.pending() or self._later)
                                                                                    or timed.next_due() <= timed.clock())

    def _timed_due(self):
        if self._later:
            self._say_later()
        waits = [time.time() - a["created_at"] for a in self.broker.pending()]
        if waits:
            self.timed.happened("approval_waiting", minutes=max(waits) / 60)
        if self.timed.next_due() > self.timed.clock():
            return
        controller = self.character_agent
        # With its plug-in on, work waits for the program that does it, and for the end of her card game.
        items, missed, work = self.timed.due(not plugins.on("personal_agent") or controller.jobs is not None and not self.jobs_held
                                              and not self.spatial.at_table())
        if missed:
            words = self._headlines()
            texts = {item["id"]: words["missed_time"].format(text=item["text"], time=time.strftime("%H:%M", time.localtime(item["at"])))
                     for item in missed}
            self._announce_reminders("reminder_missed", RESULT, missed, texts)
        if items:
            now = {item["id"]: reminder_revision(item) for item in self.timed.list(("due", "done", "on"))}
            items = [item for item in items if now.get(item["id"]) == item["revision"]]  # its card may be seen already
        if items:
            delivered = self._announce_reminders("reminder_due", TIMED, items, {i["id"]: i["text"] for i in items})
            if delivered:
                self.focus.count("reminders", len(items))
            for item in items:
                if delivered or repeats(item):
                    self.timed.told(item, pending=not delivered and (not self.avatar["visible"] or self.spatial.dancing()
                                                                                or self.spatial.at_table()))
        for item in work:
            with FAILURES("run_timed"), suppress(ValueError):  # its entry keeps why
                self.run_timed(item)

    def _reminder_headline(self, kind, texts):
        words = self._headlines()
        return words["missed" if kind == "reminder_missed" else "due"].format(items=words["separator"].join(texts))

    def _announce_reminders(self, kind, level, items, texts):
        headline = self._reminder_headline(kind, texts.values())
        return self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline, "project": None,
                              "session_id": None, "detail": None, "origin": items[0]["id"],
                              "timed_revisions": {item["id"]: item["revision"] for item in items}, "timed_texts": texts,
                              **({"silent": True} if self._reminders_off() else {})})

    def _say_later(self):
        if self.spatial.dancing():
            self._later = ()  # their cards tell them
            return
        if self.gate.check("reminder_due", TIMED) in SOON_OVER or self._streaming_lines or self.talks() or self.sounding():
            return
        later, self._later = self._later, ()
        revisions = {ident: revision for _, due in later for ident, revision in due.items()}
        items = self._unhandled(revisions)
        if not items:
            return
        if not self._reminders_off():
            if not self._announces_aloud() or not self.gate.admit("reminder_due", TIMED)[0]:
                return
            words = self._headlines()
            self._voice_announcement(later[-1][0], words["due"].format(items=words["separator"].join(c["text"] for c in items)),
                                     "reminder_due")
        self.focus.count("reminders", len(items))
        for item in items:
            if item["state"] == "due":
                self.timed.told(item)

    def _unhandled(self, revisions):
        """The reminders of these revisions that the user has not dealt with."""
        return [item for item in self.timed.list(("due", "missed", "done", "on"))
                if item["id"] in revisions and reminder_revision(item) == revisions[item["id"]]]

    def _work_place(self, conversation_id, scope_id):
        """The character of conversation_id, None without one; ValueError when timed work cannot run there."""
        conversation = None
        if conversation_id is not None:
            conversation = self.history.conversations.get(conversation_id)
            if not conversation:
                raise ValueError("conversation_unavailable")
        if scope_id is not None:
            self.character_agent.workspace.validate_scope(scope_id)
        return conversation and conversation["character_id"]

    def add_timed(self, conversation_id=None, scope_id=None, **entry):
        if entry.get("does") == "work":
            if not plugins.on("personal_agent"):
                raise ValueError("plugin_off")
            self._work_place(conversation_id, scope_id)
            entry.update(conversation_id=conversation_id, scope_id=scope_id)
        return self.timed.add(**entry)

    def change_timed(self, ident, changes, scope_id=None, editor=False):
        """A reminder that becomes work gets its place as new work does: this conversation and scope_id.
        editor: changes are what the user changed in a form that may have opened before the entry was last changed."""
        item = self.timed.get(ident)
        if changes.get("does") == "work" and item["does"] == "tell":
            if not plugins.on("personal_agent"):
                raise ValueError("plugin_off")
            changes = {"conversation_id": self.history.conversations.active, "scope_id": scope_id, **changes}
        if {**item, **changes}["does"] == "work":
            place = item if changes.get("state", "on" if editor else None) == "on" else {}
            self._work_place(*({**place, **changes}.get(name) for name in ("conversation_id", "scope_id")))
        with self.timed.lock:
            item = self.timed.get(ident)
            if editor and (({**item, **changes}["does"] == "tell" and changes.keys() & {"instruction", "conversation_id", "scope_id"})
                           or (item["clock"] is None and len(changes.keys() & {"clock", "days"}) == 1)):
                raise ValueError("timed_changed")
            return self.timed.update(ident, changes)

    def delete_timed(self, ident):
        """The entry it was. Its receipt goes too."""
        def scrub(event):
            data = event["data"]
            if event["event"] == "inbox" and ident in data.get("timed_ids", ()):
                return None
            if event["event"] != "announce" or ident not in data.get("timed_revisions", {}):
                return event
            texts = {key: text for key, text in data["timed_texts"].items() if key != ident}
            if not texts:
                return None
            return {**event, "data": {**data, "origin": next(iter(texts)), "timed_texts": texts,
                                     "timed_revisions": {key: data["timed_revisions"][key] for key in texts},
                                     "headline": self._reminder_headline(data["kind"], texts.values())}}

        with self._receipts_lock:
            item = self.timed.delete(ident)
            for key in [key for key, receipt in self._receipts.items() if receipt["answer"]
                        and (receipt["answer"][1].get("entry") or {}).get("id") == ident]:
                del self._receipts[key]
        self.inbox.forget_reminder(ident, self._reminder_headline)
        self.feed.redact(scrub)
        if any(ident in card.get("timed_revisions", {}) for card in self.stack_view.view()["cards"]):
            self.stack_view.refresh()
        return item

    def run_timed(self, item, ahead=False):
        """Starts the work of an entry; its job. ahead: the user wants it now, whatever its time."""
        if item["does"] == "tell":
            raise ValueError("not_work")
        controller, halt = self.character_agent, False
        try:
            if not plugins.on("personal_agent"):
                raise ValueError("plugin_off")
            try:
                character_id = self._work_place(item["conversation_id"], item["scope_id"])
            except ValueError:
                halt = True
                raise
            return controller.submit_job(item["text"], item["instruction"], item["instruction"], scope_id=item["scope_id"],
                                         character_id=character_id, conversation_id=item["conversation_id"],
                                         stored=lambda job_id: self.timed.ran(item, job_id, ahead))
        except Exception as exc:
            error = (trace_error(getattr(exc, "code", str(exc))) if isinstance(exc, ValueError) else None) or "unavailable"
            if error != "run_cancelled":  # it is changed or agentd ends: the next look decides again
                self.timed.failed(item, error, ahead, halt)
                if not ahead and error != "plugin_off":
                    self.announce({"ts": time.time(), "level": RESULT, "kind": "timed_failed",
                                   "headline": self._headlines()["work_failed"].format(title=self.egress.without_keys(item["text"])), "project": None,
                                   "session_id": item["id"], "detail": None, "origin": None})
            raise
