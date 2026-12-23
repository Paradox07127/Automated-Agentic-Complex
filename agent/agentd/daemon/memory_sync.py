"""Facts a line uses and what follows a memory change."""
import logging
import sqlite3
import threading

from daemon.constants import LINE_ENTRIES
from infra.store import checkpoint
from sessions.registry import remember

LOG = logging.getLogger(__name__)

# what a proactive line's reason code or a ritual's kind picks facts by; None: by activity alone
FACT_QUERIES = {"back": "回来", "break": "休息", "water": "喝水", "birthday": "生日", "morning": "早上 早安",
                "report": "今天 工作 汇报"}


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
            self._turn_facts = {"line_id": trace["turn_id"], "cancel": cancel, "facts": set(used), "entry": None,
                                "texts": {}}
            if self.memory is not None and used:
                # text, not version: confirming bumps the version but keeps the words the reply was made from
                self._turn_facts["texts"] = {fact_id: self.memory.text(fact_id) for fact_id, _ in used}
                self.memory.touch(fact_id for fact_id, _ in used)
                self.memory.record_uses(used, trace["turn_id"], "injected")

    def _facts_changed(self, line_id):
        turn = self._turn_facts if self._turn_facts and self._turn_facts["line_id"] == line_id else None
        return turn is not None and self.memory is not None \
            and any(self.memory.text(fact_id) != text for fact_id, text in turn["texts"].items())

    def _forget_derived(self, episode_ids, wait=True, *, reason="memory_changed"):
        """episode_ids None: from any. wait False: the turns go on a thread, for a caller that may hold _mouth_lock."""
        if self.memory is None:
            return []
        briefs = getattr(self.character_agent, 'observation_briefs', None)
        if briefs is not None and episode_ids is None: briefs.clear()
        elif briefs is not None and episode_ids: briefs.forget_episodes(episode_ids)
        facts = self.memory.delete_derived(episode_ids)
        for fact_id in facts:
            self.feed.publish("memory", {"action": "deleted", "fact_id": fact_id})
        if facts:
            checkpoint(self.memory)
            if wait:
                self._memories_changed(facts, deleted=True, reason=reason)
            else:
                threading.Thread(target=self._memories_changed, args=(facts, True), kwargs={"reason": reason}, daemon=True).start()
        return facts

    def _memories_changed(self, fact_ids, deleted=False, said=None, *, reason="memory_changed"):
        """deleted: the rows' words go too. said: the line_ids whose reply said one, None to read them from memory."""
        fact_ids = set(fact_ids)
        revoked = self.memory.revoked_with(fact_ids) if self.memory is not None else set()
        extra = revoked - fact_ids
        if extra:
            for fact_id in extra:
                self.feed.publish('memory', {'action': 'deleted', 'fact_id': fact_id})
            if deleted:
                fact_ids |= extra
                if said is not None:
                    said = list(said) + [line for fact_id in extra for line in self.memory.lines(fact_id)]
            else:
                # a corrected fact remains valid user evidence; revoked siblings lose their text entirely
                self._memories_changed(extra, deleted=True, reason=reason)
        if self.character_agent is not None:
            self.character_agent.cancel(reason, fact_ids=fact_ids)
        turn = self._turn_facts
        if turn is not None and not fact_ids & {used for used, _ in turn["facts"]}:
            turn = None
        # residents are injected into every turn, so an older turn goes only if it said the fact
        if said is None:
            said = [line_id for fact_id in fact_ids for line_id in self.memory.lines(fact_id)] \
                if self.memory is not None else []
        if turn is None and not said:
            return
        if turn is not None:
            line = turn["cancel"]
            if line in self._live_lines and not line.is_set() or self.speech is not None \
                    and self._voiced is not None and self._voiced[0] == turn["line_id"] and self.speech.busy():
                self.cancel_turn("memory_changed")
        history = self.stored_history()
        with self._mouth_lock:
            self._apply_window_ops()  # first: a turn a receipt just kept is in the window to take back
            entries = []
            line_ids = list(dict.fromkeys(said + ([turn["line_id"]] if turn is not None else [])))
            for line_id in line_ids:
                with self._write_lock:  # before the retract: a receipt after it keeps nothing of the line
                    self._cut_lines.pop(line_id, None)
                    entries.append(self._line_entries.pop(line_id, None))
                    # a line still settling takes back its row, trace words and window turn as it writes them
                    remember(self._erased, line_id, deleted or self._erased.get(line_id, False), LINE_ENTRIES)
                if history is not None:
                    try:
                        history.retract(line_id, blank=deleted)
                    except sqlite3.Error:  # the other lines still go; their rows and the window must not wait on it
                        LOG.exception("history_retract_failed")
            if deleted and self.trace is not None:
                try:
                    self.trace.forget(line_ids)
                except sqlite3.Error:
                    LOG.exception("trace_forget_failed")
            if turn is not None:
                entries.append(turn["entry"])
            entries = [entry for entry in entries if entry is not None]
            self._apply_window_ops()  # a turn a receipt kept since the first apply goes with the rest
            if entries and self.mouth is not None:
                # each request rebuilds the window's turn lists but keeps their messages
                self.mouth.history[:] = [t for t in self.mouth.history if not any(t[0] is e[0] for e in entries)]

    def _context_changed(self, kind, *, reason="context_changed", since=None):
        """since: what was seen from then on (0: all of it) was deleted too. True when a line was cut."""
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
