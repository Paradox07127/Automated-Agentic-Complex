from contextlib import suppress
import logging
import time

from infra import plugins
from infra.loop_failures import LoopFailures
from character.moment import RESULT, TIMED
from daemon.tracing import trace_error
from personal.timed import repeats
from sessions.registry import APPS

FAILURES = LoopFailures(logging.getLogger(__name__))


class TimedMixin:
    """What her one list of later things does when its time comes, and how it is changed."""
    _later = ()  # (seq, {id: revision}) of due reminders to say once the dance, or the user's words and her answer, end

    def _timed_waiting(self):
        timed = self.timed
        return timed is not None and not self.closing and (bool(self.broker.pending()) or timed.next_due() <= timed.clock()
                                                           or bool(self._later) and not self.spatial.dancing())

    def _timed_due(self):
        if self._later and not self.spatial.dancing():
            self._say_later()
        waits = [time.time() - a["created_at"] for a in self.broker.pending()]
        if waits:
            self.timed.happened("approval_waiting", minutes=max(waits) / 60)
        if self.timed.next_due() > self.timed.clock():
            return
        controller = self.character_agent
        # With its plug-in on, work waits for the program that does it.
        items, missed, work = self.timed.due(not plugins.on("personal_agent") or controller is not None and controller.jobs is not None)
        words = self._headlines()
        for item in missed:
            self._announce_reminders("reminder_missed", RESULT, words["missed_time"].format(
                text=item["text"], time=time.strftime("%H:%M", time.localtime(item["at"]))), [item])
        for item in work:
            with FAILURES("run_timed"), suppress(ValueError):  # its entry keeps why
                self.run_timed(item)
        if not items:
            return
        delivered = self._announce_reminders("reminder_due", TIMED, words["due"].format(
            items=words["separator"].join(i["text"] for i in items)), items)
        if delivered:
            self.focus.count("reminders", len(items))
        for item in items:
            if delivered or repeats(item):
                self.timed.told(item)

    def _announce_reminders(self, kind, level, headline, items):
        return self.announce({"ts": time.time(), "level": level, "kind": kind, "headline": headline, "project": None,
                              "session_id": None, "detail": None, "origin": items[0]["id"],
                              "timed_revisions": {item["id"]: item["revision"] for item in items},
                              **({"silent": True} if self._reminders_off() else {})})

    def _say_later(self):
        if self.gate.check("reminder_due", TIMED) == "user_speaking" or self.speech is not None and self.speech.busy():
            return
        later, self._later = self._later, ()
        revisions = {ident: revision for _, due in later for ident, revision in due.items()}
        items = [item for item in self.timed.list(("due", "done", "on")) if item["handled_at"] is None
                 and item["id"] in revisions and item["revision"] == revisions[item["id"]] + (item["state"] != "due")]
        if not items or self._reminders_off() or not self._announces_aloud() \
                or not self.gate.admit("reminder_due", TIMED)[0]:
            return
        words = self._headlines()
        self._voice_announcement(later[-1][0], words["due"].format(items=words["separator"].join(c["text"] for c in items)),
                                 "reminder_due")
        self.focus.count("reminders", len(items))
        for item in items:
            if item["state"] == "due":
                self.timed.told(item)

    def _work_place(self, conversation_id, scope_id):
        """The character of conversation_id, None without one; ValueError when timed work cannot run there."""
        conversation = None
        if conversation_id is not None:
            conversation = self.history.conversations.get(conversation_id)
            if not conversation:
                raise ValueError("conversation_unavailable")
        if scope_id is not None:
            if self.character_agent is None:
                raise ValueError("plugin_off")
            self.character_agent.workspace.validate_scope(scope_id)
        return conversation and conversation["character_id"]

    def add_timed(self, conversation_id=None, scope_id=None, **entry):
        if entry.get("does") == "work":
            if not plugins.on("personal_agent"):
                raise ValueError("plugin_off")
            self._work_place(conversation_id, scope_id)
            entry.update(conversation_id=conversation_id, scope_id=scope_id)
        return self.timed.add(**entry)

    def change_timed(self, ident, changes, scope_id=None):
        """A reminder that becomes work gets its place as new work does: this conversation and scope_id."""
        item = self.timed.get(ident)
        if changes.get("does") == "work" and item["does"] == "tell":
            changes = {"conversation_id": self.history.conversations.active, "scope_id": scope_id, **changes}
        if {**item, **changes}["does"] == "work":
            place = item if changes.get("state") == "on" else {}
            self._work_place(*({**place, **changes}.get(name) for name in ("conversation_id", "scope_id")))
        return self.timed.update(ident, changes)

    def delete_timed(self, ident):
        """The entry it was. The answer kept against a resend holds its text and goes too."""
        item = self.timed.delete(ident)
        with self._receipts_lock:
            for key in [key for key, receipt in self._receipts.items() if receipt["done"].is_set() and receipt["answer"]
                        and (receipt["answer"][1].get("entry") or {}).get("id") == ident]:
                del self._receipts[key]
            if self.receipts_db is not None:
                with self.receipts_db as db:
                    db.execute("DELETE FROM idempotency_receipts WHERE length(request) = 64"
                               " AND json_extract(answer, '$[1].entry.id') = ?", (ident,))
        return item

    def run_timed(self, item, ahead=False):
        """Starts the work of an entry; its job. ahead: the user wants it now, whatever its time."""
        controller, halt = self.character_agent, False
        try:
            if controller is None or not plugins.on("personal_agent"):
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

    def _timed_session_done(self, announcement):
        if self.timed is None:
            return
        session_id = announcement.get('session_id')
        session = self.sessions.sessions.get(session_id) if self.sessions is not None else None
        task = self.tasks.get(self._origin(announcement)) if self._origin(announcement) else None
        target = getattr(session, 'target', None) or (task or {}).get('target')
        if target in APPS:
            self.timed.happened("session_done", agent=target, session_id=session_id, project=announcement.get("project"), dispatched=True)
