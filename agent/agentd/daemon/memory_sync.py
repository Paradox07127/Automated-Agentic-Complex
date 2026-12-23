import logging
import sqlite3
import threading

from daemon.constants import LINE_ENTRIES
from infra.store import checkpoint
from sessions.registry import remember

LOG = logging.getLogger(__name__)

# what a proactive line's reason code or a ritual's kind picks facts by; None: by activity alone
FACT_QUERIES = {"back": "回来", "birthday": "生日", "morning": "早上 早安", "report": "今天 工作 汇报"}


class MemorySyncMixin:
    def _fact_query(self, text, source, reason):
        if source not in ("proactive", "ritual", "tap"):
            return text
        kind = reason and (reason.get("kind") or reason.get("code"))
        scene = self.activity()
        return " ".join(filter(None, (FACT_QUERIES.get(kind), scene and scene["activity"])))

    def _use_facts(self, trace, cancel, mouth, query, source):
        derived = trace["remember"] and self.page_text_allowed() and source not in ("proactive", "ritual", "tap")
        facts = mouth.pick_facts(query, derived=derived, character_id=self.character)
        used = [(f["fact_id"], f["version"]) for f in facts["trusted"] + facts["low_trust"]]
        with self._write_lock:
            if trace["reset"] != self.reset_generation:
                return
            self._turn_facts = {"line_id": trace["turn_id"], "cancel": cancel, "facts": set(used),
                                "texts": {}}
            if self.memory is not None and used:
                self._turn_facts["texts"] = {fact_id: self.memory.text(fact_id) for fact_id, _ in used}
                self.memory.touch(fact_id for fact_id, _ in used)
                self.memory.record_uses(used, trace["turn_id"], "injected")

    def _forget_derived(self, episode_ids, wait=True, *, reason="memory_changed", hides=None, revoked=()):
        """episode_ids None: from any; hides, revoked: from windows it hides and under those permissions too. wait False: the turns go on a thread, for a caller that may hold _mouth_lock."""
        if self.memory is None:
            return []
        gone = episode_ids and {f"episode:{ident}" for ident in episode_ids}
        if gone is None or gone:
            self.stored_worklog().forget_days(lambda source: source.startswith("episode:") if gone is None else source in gone)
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

    def _memories_changed(self, fact_ids, said=None, *, reason="memory_changed"):
        """The facts are deleted. said: the line_ids whose reply said one, None to read them from memory."""
        fact_ids = set(fact_ids)
        revoked = self.memory.revoked_with(fact_ids) if self.memory is not None else set()
        for fact_id in revoked - fact_ids:
            self.feed.publish('memory', {'action': 'deleted', 'fact_id': fact_id})
            if said is not None:
                said = said + self.memory.lines(fact_id)
        fact_ids |= revoked
        if self.memory is not None:  # the episodes the facts cited went with them
            with self.memory.lock:
                episodes = {f"episode:{ident}" for ident, in self.memory.db.execute("SELECT id FROM episodes")}
            self.stored_worklog().forget_days(lambda source: source.startswith("episode:") and source not in episodes)
        speaking = set() if self.character_agent is None else self.character_agent.cancel(reason, fact_ids=fact_ids)
        with self._write_lock:
            for run_id in speaking:
                remember(self._erased, run_id, True, LINE_ENTRIES)
        turn = self._turn_facts
        if turn is not None and not fact_ids & {used for used, _ in turn["facts"]}:
            turn = None
        if said is None:
            said = [line_id for fact_id in fact_ids for line_id in self.memory.lines(fact_id)] \
                if self.memory is not None else []
        if turn is None and not said and not speaking:
            return
        history = self.stored_history()
        with self._mouth_lock:
            line_ids = list(dict.fromkeys(said + ([turn["line_id"]] if turn is not None else [])))
            for line_id in line_ids:
                with self._write_lock:  # before the retract: a receipt after it keeps nothing of the line
                    self._cut_lines.pop(line_id, None)
                    remember(self._erased, line_id, True, LINE_ENTRIES)
                if history is not None:
                    try:
                        history.retract(line_id, blank=True)
                    except sqlite3.Error:  # the other lines still go; their rows and the window must not wait on it
                        LOG.exception("history_retract_failed")
            if self.trace is not None:
                try:
                    self.trace.forget([*line_ids, *speaking])
                except sqlite3.Error:
                    LOG.exception("trace_forget_failed")

    def _context_changed(self, kind, *, reason="context_changed", since=None):
        if self.character_agent is not None:
            self.character_agent.cancel(reason, context_kind=kind, since=since)
        line = self._line_cancel
        live = line in self._live_lines and not line.is_set()
        line_id, kinds = self._line_context.get(line, (None, ()))
        if kind not in kinds or not (live or self.speech is not None and self._voiced is not None
                                     and self._voiced[0] == line_id and self.speech.busy()):
            return False
        if live:
            self._context_cut.add(line)
        return self.cancel_turn("context_cleared")[2]["line"]
