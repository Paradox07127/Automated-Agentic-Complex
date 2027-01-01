import logging
import sqlite3
import threading

from daemon.constants import LINE_ENTRIES
from daemon.lifecycle import line_end
from infra.store import checkpoint
from sessions.registry import remember

LOG = logging.getLogger(__name__)


class MemorySyncMixin:
    def _finish_erasures(self, *, reason="memory_changed"):
        if episodes := self.episodes.pending_erasures():
            self._delete_derived(episodes)
        if pending := self.memory.pending_erasures():
            self._memories_changed(pending, reason=reason)
        if self.jobs_held:
            with self._switch_lock:
                if not self.jobs_held or self.closing:
                    return
                self.jobs_held = False
                try:
                    self.character_agent.job_runner.start()
                except Exception:
                    self.jobs_held = True
                    raise
                if "finish_erasures" in self.degraded:
                    self.degraded.remove("finish_erasures")

    def forget_said(self):
        """Something she knew or saw is gone or excluded: no line of her own that waits, and no model, takes up her words of
        before."""
        if self.thoughts is not None:
            self.thoughts.unword()
        if self.proactive_log is not None:
            self.proactive_log.withhold()
        if self.character_agent is not None:
            self.character_agent.forget_thoughts()

    def forget_thoughts(self, since=0):
        """Her thoughts since then can quote what is gone: their words go from the log, the unread and the replay."""
        gone = set(self.proactive_log.forget_texts("thought", since))
        if not since:  # an unread one can be older than the log, which keeps 30 days
            gone.update(self.inbox.unread_ids("thought"))
        self.inbox.drop_unread(*gone)
        self.feed.redact(lambda item: None if item.get("event") == "inbox" and item["data"].get("unread_line_id") in gone else item)

    def _facts_deleted(self, fact_ids):
        self.delete_facts(fact_ids, lambda: None)

    def delete_facts(self, fact_ids, delete):
        """By the user: what was said and done with them stays. The work that read them stops before delete() takes them, so
        that a failure leaves them to be deleted again, and once more after it, for work that read one in between."""
        self.character_agent.forget_facts(set(fact_ids))
        delete()
        self.character_agent.forget_facts(set(fact_ids))
        self.forget_said()
        checkpoint(self.memory)

    def _delete_derived(self, episode_ids, hides=None, revoked=()):
        pending = self.episodes.pending_erasures() if episode_ids is None else episode_ids
        gone = episode_ids and {f"episode:{ident}" for ident in episode_ids}
        if gone is None or gone:
            self.worklog.forget_days(lambda source: source.startswith("episode:") if gone is None else source in gone)
        facts = self.memory.delete_derived(episode_ids, revoked, hides)
        for fact_id in facts:
            self.feed.publish("memory", {"action": "deleted", "fact_id": fact_id})
        if facts:
            checkpoint(self.memory)
        self.episodes.finish_erasures(pending)
        return facts

    def _forget_derived(self, episode_ids, wait=True, *, reason="memory_changed", hides=None, revoked=()):
        """episode_ids None: from any; hides, revoked: from windows it hides and under those permissions too. wait False: the turns go on a thread, for a caller that may hold _mouth_lock."""
        facts = self._delete_derived(episode_ids, hides, revoked)
        if wait:
            self._finish_erasures(reason=reason)
        elif pending := self.memory.pending_erasures():
            threading.Thread(target=self._memories_changed, args=(pending,), kwargs={"reason": reason}, daemon=True).start()
        return facts

    def _memories_changed(self, fact_ids, *, reason="memory_changed"):
        """The facts went with what was seen: the words made from them go too."""
        fact_ids = set(fact_ids)
        self.forget_said()
        controller = self.character_agent
        speaking = set() if controller is None else controller.cancel(reason, fact_ids=fact_ids)
        line_ids = set().union(*map(self.memory.lines, fact_ids))
        for line in tuple(self._live_lines):
            if line.line_id in line_ids:
                line.set()
            elif (knowledge := line.trace.get("knowledge")) is not None and fact_ids & knowledge.fact_ids():
                line_ids.add(line.line_id)
        line_ids.update(speaking)
        with self.memory.lock:
            line_ids.update(line for line, facts in self.memory.reading.items() if fact_ids & facts)
        erased = True
        if line_ids:
            erased = self._erase_lines(line_ids)
            self.forget_said()  # her own lines are worded with the chat, which has lost these turns only now
        checkpoint(self.memory)
        if erased and controller is not None:
            self.memory.finish_erasures(fact_ids)

    def _erase_lines(self, line_ids):
        """Whether the diagnostics lost them too; the chat, which a model reads, has or this raises."""
        def scrub(item):
            data = item["data"]
            if data.get("line_id") not in line_ids and data.get("run_id") not in line_ids:
                return item
            if item.get("event") == "line" and data["final"]:
                return {**item, "data": line_end(data)}

        with self._write_lock:
            live = {line.line_id: line for line in tuple(self._live_lines) if line.line_id in line_ids}
            for line_id in sorted(line_ids, key=live.__contains__):  # those still to be recorded last: only the newest are kept
                remember(self._erased, line_id, True, LINE_ENTRIES)
            for line in live.values():
                line.running = None
            self.feed.redact(scrub)
            self.diag.redact(lambda item: None if item["data"].get("turn_id") in line_ids else item)
        with self._turn_lock:
            if self._voiced is not None and self._voiced[0] in line_ids:
                self.cancel_run_speech(self._voiced[0])
            self._forget_speech(line_ids)
        with self._mouth_lock:
            for line_id in line_ids:
                self.history.retract(line_id)
            try:
                if self.trace is not None:
                    self.trace.forget(line_ids)
            except sqlite3.Error:
                LOG.exception("trace_forget_failed")
                return False
        return True

    def _context_changed(self, kind, *, reason="context_changed", since=None):
        with self._turn_lock:
            # A side reply whose run is over may still wait for its turn to speak, or speak.
            for side in tuple(self._live_lines):
                if side.side and kind in side.kinds:
                    side.context_cut = True
                    side.set()
            voiced = self._voiced and self._voiced_lines.get(self._voiced[0])
            if voiced is not None and voiced.side and kind in voiced.kinds:
                self.cancel_run_speech(voiced.line_id)
        self.character_agent.cancel(reason, context_kind=kind, since=since)
        line = self._line
        live = line in self._live_lines and not line.is_set()
        if kind not in line.kinds or not (live or self.speech is not None and self._voiced is not None
                                     and self._voiced[0] == line.line_id and self.speech.busy()):
            return False
        if live:
            line.context_cut = True
        return self.cancel_turn("context_cleared")[2]["line"]
