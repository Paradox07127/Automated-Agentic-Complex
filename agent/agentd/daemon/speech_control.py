import logging
import sqlite3
import time

from daemon.constants import SPEECH_TRACES, LINE_ENTRIES
from personal.memory import mentions
from voice.speech import PLAYER_GONE, PLAYING
from sessions.registry import remember
from traces.trace_store import new_span_id
from infra.localtime import ms_since, wall

LOG = logging.getLogger(__name__)

# by None: no trace; look: its pending look is cancelled; relay_reason None: the caller's; slots: announcements that wait, own: hers alone.
# sides: the side lines it ends. begun: those that have said a word; one still at work sets the reminder it was asked for.
_ENDS_TURN = {"line": True, "look": True, "new_turn": True, "speech": "immediate", "relay_reason": "client_cancel",
              "notify": "always", "slots": False, "warm": False, "sides": "all"}
_SPEECH_ONLY = {"by": None, "line": False, "look": False, "new_turn": False, "speech": "immediate",
                "relay_reason": "client_cancel", "notify": "cut", "slots": False, "warm": False, "sides": None}
CUTS = {"barge_in": {**_ENDS_TURN, "by": "ptt", "slots": "own", "warm": True, "sides": "begun"},
        "client_cancel": {**_ENDS_TURN, "by": "text", "slots": True},
        "stop": {**_ENDS_TURN, "by": "stop_command", "slots": True},
        "supersede": {**_ENDS_TURN, "by": "supersede", "look": False, "speech": "policy",
                      "relay_reason": "superseded", "notify": "immediate_cut", "sides": "begun"},
        "switch": {**_ENDS_TURN, "by": "character_switch", "relay_reason": "superseded"},
        "context_cleared": {**_ENDS_TURN, "by": "system"},
        "mute": _SPEECH_ONLY,
        "hide": _SPEECH_ONLY,
        "tap": {**_SPEECH_ONLY, "relay_reason": None},
        "barge_in_keep": {**_ENDS_TURN, "by": "ptt", "line": False, "new_turn": False, "slots": "own", "warm": True,
                          "sides": "begun"},
        "stop_keep": {**_ENDS_TURN, "by": "stop_command", "line": False, "new_turn": False, "slots": True}}
KEEPS = {"barge_in": "barge_in_keep", "client_cancel": "stop_keep", "stop": "stop_keep"}
FORGETS_MOTIONS = {"client_cancel", "stop", "stop_keep", "switch", "context_cleared"}
STOP_WAIT, STOP_POLL = 5.0, 0.02
HOLD_S = 10.0  # seconds a hold lasts after the shell last asked for it


class SpeechControlMixin:
    def of_her_own(self, turn_id):
        """Whether she says it unasked: an announcement or a proactive line."""
        return turn_id.startswith("announce-") or turn_id in self._proactive_lines

    def playback(self, speech_id, state, sample, rate, reason):
        applied, why = self.speech.receipt(speech_id, state, sample, rate, reason)
        self._playback_traced(speech_id, state, reason)
        if applied:
            clause = self.speech.clause_ref(speech_id) if state == "ended" else None
            if clause is not None:
                self.spatial.motion_clause_end((clause["utterance_id"], clause["clause_id"]))
            self.spatial.motion({"kind": "voice", "on": self.speech.busy()})
            if state in ("started", "failed"):
                asked = self.speech.added_as(speech_id)
                self.live.reached(asked, started=state == "started")
                self.guide.reached(asked)
            if state == "started":
                self._played_turn = self.speech.turn_of(speech_id)
                self.spatial.wake()
        utterance_id = self.speech.utterance_of(speech_id)
        if applied and state == "ended" \
                and (any(clause["state"] == "cancelled" for clause in self.speech.utterance(utterance_id))
                     or self.speech.was_cut(utterance_id) or self.speech.turn_of(speech_id) in self._cut_lines):
            self._dropped((self.speech.turn_of(speech_id), utterance_id, None))
        if not applied or state != "interrupted" or reason in PLAYER_GONE \
                and not self.speech.was_cut(utterance_id):
            return applied, why
        self._settle(self.speech.turn_of(speech_id), self.speech.heard_utterance(utterance_id))
        return applied, why

    def _settle(self, line_id, heard):
        if line_id.startswith("announce-") or line_id in self._hushed:
            return
        heard = heard if heard.strip() else ""
        # before the row: a line still streaming applies it once written
        remember(self._heard, line_id, heard, LINE_ENTRIES)
        with self._write_lock:  # a retract or a clear pops the line first, and nothing brings it back after that
            facts = self._cut_lines.pop(line_id, None) if heard else None
            taken_back = False
            try:
                if heard:
                    self.history.interrupt(line_id, heard, cut=facts is not None)
                else:
                    taken_back = self.history.retract(line_id)
            except sqlite3.Error:
                LOG.exception("history_write_failed")
            if facts is not None:
                self.memory.record_uses([(fact_id, version) for fact_id, version, text in facts if mentions(heard, text)],
                                        line_id, "mentioned")
            if taken_back and line_id not in self._erased:
                remember(self._cut_lines, line_id, self._line_facts(line_id), LINE_ENTRIES)

    def retire_foreground(self):
        controller = self.character_agent
        with controller._lock:
            runtime, controller.runtime = controller.runtime, None
            controller._runtime_config = None
            if runtime is not None:
                runtime.close()

    def reload_conversation(self):
        self.retire_foreground()
        if self.character_agent.on_configured:
            self.character_agent.on_configured()

    def window(self):
        """[(turn_id, [user, assistant])] of the last turns she remembers, oldest first."""
        if self.mouth is None:
            return []
        names = {cid: card["name"] for cid, card in self.characters.named_cards().items()}
        return self.history.window(self.character, self.mouth.max_turns, names)

    def _line_facts(self, line_id):
        turn = self._turn_facts
        return turn["facts"] if turn is not None and turn["line"].line_id == line_id else []

    def _dropped(self, voiced):
        if voiced is None:
            return
        turn_id, utterance_id, _ = voiced
        if not self.speech_readers or not self.speech.was_cut(utterance_id):
            return
        played = [clause["played"] for clause in self.speech.utterance(utterance_id)]
        if any(state in PLAYING for state in played):
            return
        if any(state != "ended" for state in played) or turn_id in self._cut_lines or turn_id in self._heard:
            self._settle(turn_id, self.speech.heard_utterance(utterance_id))

    def _begin_utterance(self, turn_id, generation, trace_id, policy):
        """(the relay that speaks it, its utterance_id); the relay None once she has no voice."""
        with self._voiced_lock:
            before, relay = self._voiced, self.speech
            if relay is None:
                return None, None
            utterance_id = relay.begin_utterance(turn_id, generation, trace_id, policy)
            self._voiced = (turn_id, utterance_id, policy)
            self._dropped(before)
        return relay, utterance_id

    def _cancel_speech(self, reason, immediate=False):
        return self.speech is not None and self.speech.cancel(reason, immediate)

    def _speech_cancelled(self, speech_id, reason, relay=None):
        """relay: the one that spoke it, None for the one she speaks through."""
        relay = relay or self.speech
        speech_id = speech_id if isinstance(speech_id, str) else None
        self.registry.publish_event("speech_cancelled", {
            "session_epoch": relay.epoch if relay is not None else None,
            "turn_generation": self.turn_generation, "speech_id": speech_id,
            "utterance_id": relay.utterance_of(speech_id) if speech_id is not None else None,
            "reason": reason})

    def _clause_intent(self, line_id, intent, emotion, generation, trace_id, clause):
        """clause None: a line shown only as text. While she dances it carries no intent or emotion."""
        clause = clause or dict.fromkeys(("utterance_id", "clause_id", "spoken_text_revision"))
        if self.spatial.dancing():
            intent, emotion = "none", None
        event = {"line_id": line_id, **clause, "intent": intent, "emotion": emotion, "turn_generation": generation,
                 "trace_id": trace_id}
        self.registry.publish_event("clause_intent", event)
        remember(self._clause_intents, clause["clause_id"], event, SPEECH_TRACES)
        self.spatial.motion_clause((clause["utterance_id"], clause["clause_id"]), intent)

    def hold_speech(self, on):
        """on: the user may be about to speak, so she stays silent for HOLD_S while her turn goes on. Without on, or once
        that time is over, she says the clause it cut again and goes on."""
        if self.speech is None:
            return
        if not on:
            return self.speech.release()
        again = self.speech.hold(HOLD_S)
        for ref in again:
            if ref["clause_id"] in self._clause_intents:
                self.registry.publish_event("clause_intent", {**self._clause_intents[ref["clause_id"]], **ref})
        if again:
            self.spatial.motion({"kind": "voice", "on": False})

    def _text_line(self, line_id, generation, trace_id, hold_ms=None):
        ended = {} if hold_ms is None else {"hold_ms": hold_ms}
        self.registry.publish_event("text_line", {"line_id": line_id, "turn_generation": generation,
                                                  "trace_id": trace_id, "state": "ended" if ended else "started",
                                                  **ended})
        self.spatial.motion({"kind": "text_line", "on": not ended})

    def _new_turn(self):
        with self._turn_lock:
            self.turn_generation += 1
            if self.speech is not None:
                self.speech.generation = self.turn_generation
            return self.turn_generation

    def _sides(self):
        return [line for line in tuple(self._live_lines) if line.side]

    def runs_that_read(self, kinds):
        """The runs of the lines that are live, or were last of the main session, whose context held one of kinds."""
        return {line.line_id for line in (*tuple(self._live_lines), self._line, self._last_delivered) if line.kinds & set(kinds)}

    def cancel_turn(self, reason, generation=None, line_id=None):
        """("stale_line", None) unless line_id is None or names a line still live or speaking."""
        with self._turn_lock:
            if line_id is not None:
                current = {line.line_id for line in (self._line, *self._sides()) if line in self._live_lines and not line.is_set()}
                if self.speech is not None and self._voiced is not None and self.speech.busy():
                    current.add(self._voiced[0])
                if line_id not in current:
                    return "stale_line", None
            return self._cut(reason, generation)

    def _keeping(self, kind, line_id=None):
        if not self.character_agent.busy():
            return kind
        if line_id is not None:
            spare = line_id != self._line.line_id
        else:
            spare = any(not side.is_set() and side.plain is None for side in self._sides())  # not a result told beside her work
        return KEEPS[kind] if kind == "barge_in" or spare else kind

    def stop_turn(self, kind, generation=None, line_id=None):
        """("not_stopped",) when the harness run of a line it ended still runs STOP_WAIT seconds later."""
        with self._turn_lock:
            kind = self._keeping(kind, line_id)
            ending = {line.line_id for line in ([self._line] if CUTS[kind]["line"] else []) + self._ending_sides(kind)
                      if line in self._live_lines}
            result = self.cancel_turn(kind, generation, line_id)
            if result[0] == "stale_line" and line_id in ending and self._harness_runs({line_id}):
                result = "cancelled", self.turn_generation, {"line": False, "speech": False, "observation": False}
            if result[0] == "cancelled" and kind in ("client_cancel", "stop"):
                self.character_agent.drop_waiting()
        deadline = time.monotonic() + STOP_WAIT
        while result[0] == "cancelled" and self._harness_runs(ending):
            if time.monotonic() >= deadline:
                return ("not_stopped",)
            time.sleep(STOP_POLL)
        return result

    def _harness_runs(self, line_ids):
        agent = self.character_agent
        if not line_ids:
            return False
        with agent._lock:
            runtimes = [agent.runtime, *(runtime for _, runtime in agent._side_runtimes.values())]
        return any(runtime is not None and getattr(runtime.active, "run_id", None) in line_ids for runtime in runtimes)

    def _ending_sides(self, kind):
        which = CUTS[kind]["sides"]
        return [side for side in self._sides()
                if which == "all" or which and (not (running := side.running) or running["reply"])]

    def _end_sides(self, sides, reason):
        cut = any(not side.is_set() for side in sides)
        for side in sides:
            side.set()
        if sides:
            self.character_agent.cancel_sides(sides, reason)
        return cut

    def hush(self):
        """She goes on without her voice: what is left of her lines is only shown."""
        with self._turn_lock:
            going = [line for line in tuple(self._live_lines) if not line.is_set()]
            for line in going:
                line.held = True
            if self._voiced is not None:
                line_id = self._voiced[0]
                # one cut before still waits for the receipt that says what was heard of it
                if self.speech is not None and self.speech.busy() or any(line.line_id == line_id for line in going):
                    remember(self._hushed, line_id, True, LINE_ENTRIES)
                self.cancel_run_speech(line_id)
            with self._announce_lock:
                self._announce_slots.clear()

    def cancel_run_speech(self, run_id):
        with self._turn_lock:
            voiced = self._voiced
            if voiced is None or voiced[0] != run_id: return
            speech = self._cancel_speech('client_cancel', immediate=True)
            self._dropped(voiced)
            if speech: self._speech_cancelled(speech, 'client_cancel')

    def _cut(self, kind, generation=None, reason=None):
        row = CUTS[kind]
        reason = reason or row["relay_reason"]
        # held throughout: a line that starts meanwhile is not the one this cut ends
        with self._turn_lock:
            if generation is not None and generation != self.turn_generation:
                return "stale", self.turn_generation
            self.guide.clear(kind)
            self._stops += bool(row["slots"])
            if kind in KEEPS.values():
                self.character_agent.tools.desktop.stop(kind)
            sides = self._ending_sides(kind)
            if row["by"] is not None:
                self._cancel_requested(row["by"], ([self._line] if row["line"] else []) + sides)
            line, cut = self._line, False
            if row["line"]:
                cut = line in self._live_lines and not line.is_set()
                line.set()
                if cut and row["sides"] == "begun" and line.line_id == self._greeting_line:
                    self._greeting_owed = True  # said once she has answered them, unless its words had come
                if line in self._live_lines:
                    self.character_agent.cancel("turn_cancelled")
            cut = self._end_sides(sides, reason) or cut
            going = [side for side in self._sides() if not side.is_set()]
            if row["by"] == "ptt":
                for side in going:
                    side.held = True  # the user is speaking: its answer is only shown
            voiced = self._voiced
            # before the generation moves: a clause_end stream must be kept before its relay sees the new one
            speech = self._cancel_speech(reason, immediate=row["speech"] == "immediate")
            if row["line"] or speech:
                self._dropped(voiced)
            if row["by"] == "ptt" and self.speech is not None:
                self.speech.release()
            if row["new_turn"] and not going:  # a line of an older generation is stale
                self._new_turn()
            if kind in FORGETS_MOTIONS and self.motion is not None:
                self.motion.forget_owed()
            if {"always": True, "cut": bool(speech),
                    "immediate_cut": bool(speech) and voiced is not None and voiced[2] == "immediate"}[row["notify"]]:
                self._speech_cancelled(speech, reason)
            if row["slots"] == "own":
                self._user_took_over()
            elif row["slots"]:
                with self._announce_lock:
                    self._announce_slots.clear()
            if row["warm"] and not self.muted:
                if self.voice is not None:
                    self.voice.wake()
            looks = ({self._look, *self._looks} - {None}) if row["look"] else set()
            if row["look"]:
                self._looks.clear()
            observation = any([self.capture.cancel(look, "turn_cancelled") for look in looks])
            return "cancelled", self.turn_generation, {"line": cut, "speech": bool(speech),
                                                       "observation": observation}

    def _cancel_requested(self, by, lines):
        """Call once, before the generation moves."""
        if by != "system":
            for line in lines:
                line.user_cut = True
        trace = self._turn_trace
        if trace is None or trace["cancel"] is not None \
                or trace["done"] and not (self.speech is not None and self.speech.busy()):
            return
        span, at = new_span_id(), time.monotonic()
        self._step(trace, "cancel.requested", span, attrs={"by": by, "target": "turn"})
        trace["cancel"] = (span, at)

    def _cancel_acked(self, trace):
        span, at = trace["cancel"] or (new_span_id(), None)
        self._step(trace, "cancel.acked", span, attrs={"target": "turn"},
                   duration_ms=0 if at is None else ms_since(at))

    def _speech_requested(self, trace, relay, speech_id, line_id, text):
        span, clause_id = new_span_id(), relay.clause_of(speech_id)
        with self._speech_trace_lock:
            event_id = self._step(trace, "speech.requested", span, texts={"text": text},
                                  attrs={"speech_id": speech_id, "clause_id": clause_id, "line_id": line_id})
            self._speaking = speech_id
            speech = {"trace": trace, "clause_id": clause_id, "span": span, "at": time.monotonic(), "last": event_id}
            remember(self._speech_traces, speech_id, speech, SPEECH_TRACES)
            early = self._early_speech.pop(speech_id, [])
            for kind, attrs, at in early:
                self._tts_event(speech, kind, speech_id, attrs, at)
        if relay is not self.speech or any(attrs.get("failed") for _, attrs, _ in early):
            self.guide.reached(speech_id)
        self.spatial.motion({"kind": "voice", "on": relay.busy()})

    def on_speech_event(self, kind, speech_id, attrs):
        at, now = time.monotonic(), wall(time.time())
        asked = speech_id if self.speech is None else self.speech.added_as(speech_id)
        self.voice.on_speech(kind, attrs)
        if kind == "speech.first_audio":
            self._audible.append(asked)
        if kind == "speech.failed":
            self.live.reached(asked, started=False)
            self.feed.publish("speech_failed", {"speech_id": speech_id, **attrs})
            kind, attrs = "speech.finished", {"total_samples": 0, "failed": True, **attrs}
        if kind == "speech.finished" and attrs.get("failed"):
            self._speech_failed = {"speech_id": speech_id, "reason": attrs.get("reason"), "at": now}
            self._tts_last = {"result": attrs.get("reason"), "at": now}
            turn = self.speech and self.speech.turn_of(speech_id)  # None: a relay agentd does not speak through
            if turn is None or turn not in self._speech_failed_turns:
                self._speech_failed_turns.append(turn)
                host = self.speech.host if self.speech is not None else "unknown"
                self.errors.record("speech_failed", f"{attrs.get('reason')} from {host}", turn_id=turn)
        elif kind == "speech.finished":
            self._tts_last = {"result": "cancelled" if attrs.get("cancelled") else "complete", "at": now}
        with self._speech_trace_lock:
            speech = self._speech_traces.get(asked)
            if speech is None:
                remember(self._early_speech, speech_id,
                         [*self._early_speech.get(speech_id, ()), (kind, attrs, at)], SPEECH_TRACES)
            else:
                self._tts_event(speech, kind, speech_id, attrs, at)
        if attrs.get("failed"):
            self.guide.reached(asked)

    def _playback_traced(self, speech_id, state, reason):
        """The receipt's playback.* event: one span from started to the end of each speech."""
        with self._speech_trace_lock:
            speech = self._speech_traces.get(self.speech.added_as(speech_id))
            if speech is None:
                return
            plays, now = speech.setdefault("plays", {}), time.monotonic()
            if speech_id in plays and plays[speech_id] is None:
                return  # it has ended
            if state == "started":
                plays[speech_id] = (new_span_id(), now)
            span, began = plays.get(speech_id) or (new_span_id(), now)
            over = state in ("ended", "interrupted", "failed")
            if over:
                plays[speech_id] = None
            attrs = {"speech_id": speech_id, "clause_id": speech["clause_id"]}
            if state in ("interrupted", "degraded"):
                attrs["reason"] = reason or "unknown"
            if state == "interrupted":
                attrs["planned_ms"] = None
            trace = speech["trace"]
            with self._write_lock:
                if self._traced(trace):
                    self._trace("playback.ended" if state == "failed" else f"playback.{state}", trace["trace_id"],
                                turn_id=trace["turn_id"], turn_generation=trace["generation"], span_id=span, attrs=attrs,
                                status={"failed": "failed", "interrupted": "cancelled"}.get(state, "ok"),
                                duration_ms=ms_since(began) if over else None)

    def _tts_event(self, speech, kind, speech_id, attrs, at):
        trace = speech["trace"]
        end = kind == "speech.finished"
        with self._write_lock:
            if not self._traced(trace):
                return
            event_id = self._trace(kind, trace["trace_id"], producer="tts", turn_id=trace["turn_id"],
                                   turn_generation=trace["generation"], span_id=speech["span"],
                                   parent_span_id=trace["span"], causation_id=speech["last"],
                                   status="failed" if attrs.get("failed") else "cancelled" if attrs.get("cancelled")
                                   else "ok",
                                   attrs={"speech_id": speech_id, "clause_id": speech["clause_id"], **attrs},
                                   duration_ms=max(0, round((at - speech["at"]) * 1000)) if end else None)
        speech["last"] = event_id or speech["last"]
