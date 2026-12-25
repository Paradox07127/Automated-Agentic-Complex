import logging
import sqlite3
import threading

from daemon.constants import LINE_ENTRIES
from infra.store import checkpoint
from sessions.registry import remember

LOG = logging.getLogger(__name__)


class MemorySyncMixin:
    def forget_said(self):
        """Something she knew or saw is gone or excluded: no line of her own that waits, and no model, takes up her words of
        before."""
        if self.thoughts is not None:
            self.thoughts.unword()
        if self.proactive_log is not None:
            self.proactive_log.withhold()
        if self.character_agent is not None:
            self.character_agent.forget_thoughts()

    def _use_facts(self, line, facts):
        """facts: those the reply was given; which of them it says is recorded once its words are known."""
        with self._write_lock:
            self._turn_facts = {"line": line, "facts": [(fact["fact_id"], fact["version"], fact["text"]) for fact in facts]}

    def _facts_deleted(self, fact_ids):
        self.delete_facts(fact_ids, lambda: None)

    def delete_facts(self, fact_ids, delete):
        """By the user: what was said and done with them stays. The work that read them stops before delete() takes them, so
        that a failure leaves them to be deleted again."""
        self.character_agent.forget_facts(set(fact_ids))
        delete()
        self.forget_said()
        checkpoint(self.memory)

    def _forget_derived(self, episode_ids, wait=True, *, reason="memory_changed", hides=None, revoked=()):
        """episode_ids None: from any; hides, revoked: from windows it hides and under those permissions too. wait False: the turns go on a thread, for a caller that may hold _mouth_lock."""
        gone = episode_ids and {f"episode:{ident}" for ident in episode_ids}
        if gone is None or gone:
            self.worklog.forget_days(lambda source: source.startswith("episode:") if gone is None else source in gone)
        facts = self.memory.delete_derived(episode_ids, revoked, hides)
        for fact_id in facts:
            self.feed.publish("memory", {"action": "deleted", "fact_id": fact_id})
        if facts:
            checkpoint(self.memory)
            if wait:
                self._memories_changed(facts, reason=reason)
            else:
                threading.Thread(target=self._memories_changed, args=(facts,), kwargs={"reason": reason}, daemon=True).start()
        return facts

    def _memories_changed(self, fact_ids, *, reason="memory_changed"):
        """The facts went with what was seen: the words made from them go too."""
        fact_ids = set(fact_ids)
        self.forget_said()
        speaking = set() if self.character_agent is None else self.character_agent.cancel(reason, fact_ids=fact_ids)
        with self._write_lock:
            for run_id in speaking:
                remember(self._erased, run_id, True, LINE_ENTRIES)
        said = [line_id for fact_id in fact_ids for line_id in self.memory.lines(fact_id)]
        turn = self._turn_facts
        if turn is not None and turn["line"] in self._live_lines and fact_ids & {fact_id for fact_id, *_ in turn["facts"]}:
            said.append(turn["line"].line_id)
        if not said and not speaking:
            return checkpoint(self.memory)  # background work may have lost its words
        with self._mouth_lock:
            line_ids = list(dict.fromkeys(said))
            for line_id in line_ids:
                with self._write_lock:  # before the retract: a receipt after it keeps nothing of the line
                    self._cut_lines.pop(line_id, None)
                    remember(self._erased, line_id, True, LINE_ENTRIES)
                try:
                    self.history.retract(line_id, blank=True)
                except sqlite3.Error:  # the other lines still go; their rows and the window must not wait on it
                    LOG.exception("history_retract_failed")
            if self.trace is not None:
                try:
                    self.trace.forget([*line_ids, *speaking])
                except sqlite3.Error:
                    LOG.exception("trace_forget_failed")
        self.forget_said()  # her own lines are worded with the chat, which has lost these turns only now
        checkpoint(self.memory)

    def _context_changed(self, kind, *, reason="context_changed", since=None):
        self.character_agent.cancel(reason, context_kind=kind, since=since)
        line = self._line
        live = line in self._live_lines and not line.is_set()
        if kind not in line.kinds or not (live or self.speech is not None and self._voiced is not None
                                     and self._voiced[0] == line.line_id and self.speech.busy()):
            return False
        if live:
            line.context_cut = True
        return self.cancel_turn("context_cleared")[2]["line"]
