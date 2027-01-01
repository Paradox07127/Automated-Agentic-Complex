import logging
import sqlite3
import time

from character.binding import given_names
from daemon.constants import SPEECH_TRACES
from daemon.line import TEXT_HOLD_MAX_MS
from daemon.recorded import RecordedMixin
from voice.speech import PLAYER_GONE, TTS_GONE
from sessions.registry import remember
from traces.trace_store import new_span_id, new_trace_id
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
        "emote": {**_ENDS_TURN, "by": "supersede", "look": False, "relay_reason": "superseded", "sides": "begun"},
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


class SpeechControlMixin(RecordedMixin):
    def of_her_own(self, turn_id):
        """Whether she says it unasked: an announcement or a proactive line."""
        return turn_id.startswith("announce-") or turn_id in self._proactive_lines

    def relay_of(self, speech_id):
        """The relay that plays speech_id: of her recordings, else of her voice engine."""
        own = self.own_sounds
        return own.relay if own is not None and own.relay.turn_of(speech_id) is not None else self.speech

    def playback(self, speech_id, state, sample, rate, reason, relay=None):
        relay = relay or self.speech
        if self.own_sounds is not None and relay is self.own_sounds.relay:
            return relay.receipt(speech_id, state, sample, rate, reason)
        applied, why = relay.receipt(speech_id, state, sample, rate, reason)
        asked = relay.added_as(speech_id)
        self._playback_traced(asked, speech_id, state, reason)
        if applied:
            clause = relay.clause_ref(speech_id) if state == "ended" else None
            if clause is not None:
                self.spatial.motion_clause_end((clause["utterance_id"], clause["clause_id"]))
            self.spatial.motion({"kind": "voice", "on": relay.busy()})
            if state in ("started", "failed"):
                self.live.reached(asked, started=state == "started")
                self.guide.reached(asked)
            if state == "started":
                self._played_turn = relay.turn_of(speech_id)
                said = self._clause_intents.get((relay.clause_ref(speech_id) or {}).get("clause_id"))
                if said is not None:
                    self._bubble_said(said["line_id"], said["intent"], said["emotion"])
                self._look_up(said["intent"] if said is not None else "none")
                self.spatial.wake()
        utterance_id = relay.utterance_of(speech_id)
        if applied and (state == "interrupted" and reason not in PLAYER_GONE
                        or state in ("ended", "interrupted", "failed") and relay.was_cut(utterance_id)):
            self._settle(relay.turn_of(speech_id), utterance_id)
        return applied, why

    def _settle(self, line_id, utterance_id):
        line = self._voiced_lines.get(line_id)
        if line is None:
            return
        try:
            line.voice_cut(utterance_id)
        except sqlite3.Error:
            LOG.exception("history_write_failed")

    def retire_foreground(self):
        controller = self.character_agent
        with controller._lock:
            runtime, controller.runtime = controller.runtime, None
            controller._runtime_config = None
            if runtime is not None:
                runtime.close()

    def window(self):
        """[(turn_id, [user, assistant])] of the last turns she remembers, oldest first."""
        if self.mouth is None:
            return []
        names = {**{cid: card["name"] for cid, card in self.characters.named_cards().items()}, **given_names(self)}
        return self.history.window(self.character, self.mouth.max_turns, names)

    def _dropped(self, voiced):
        if voiced is not None and self.speech_readers and self.speech.was_cut(voiced[1]):
            self._settle(*voiced[:2])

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
        """The speech_id it cut, of her voice or of a recording of hers, else a false value."""
        own = immediate and self.own_sounds is not None and self.own_sounds.relay.cancel(reason, True)
        return self.speech is not None and self.speech.cancel(reason, immediate) or own

    def _speech_cancelled(self, speech_id, reason, relay=None):
        """relay: the one that spoke it, None for the one of relay_of."""
        relay = relay or self.relay_of(speech_id)
        speech_id = speech_id if isinstance(speech_id, str) else None
        self.registry.publish_event("speech_cancelled", {
            "session_epoch": relay.epoch if relay is not None else None,
            "turn_generation": self.turn_generation, "speech_id": speech_id,
            "utterance_id": relay.utterance_of(speech_id) if speech_id is not None else None,
            "reason": reason})

    def _look_up(self, intent):
        """At the table, as the user begins to hear, or without a voice to read, a clause of hers."""
        if self.spatial.at_table() and (director := getattr(self, "card_director", None)) is not None:
            director.speaks(intent)

    def _bubble_said(self, line_id, intent, emotion):
        """Of her line about the user's water only what she feels shows: letting the user off is no heart."""
        self.mood_bubble.said("none" if line_id == self._water_line else intent, emotion)

    def _clause_intent(self, line_id, intent, emotion, generation, trace_id, clause, moves=True):
        """clause None: a line shown only as text. While she dances it carries no intent or emotion. moves: her body shows it too."""
        clause = clause or dict.fromkeys(("utterance_id", "clause_id", "spoken_text_revision"))
        if self.spatial.dancing():
            intent, emotion = "none", None
        event = {"line_id": line_id, **clause, "intent": intent, "emotion": emotion, "turn_generation": generation,
                 "trace_id": trace_id}
        self.registry.publish_event("clause_intent", event)
        remember(self._clause_intents, clause["clause_id"], event, SPEECH_TRACES)
        if clause["clause_id"] is None:
            self._bubble_said(line_id, intent, emotion)
            self._look_up(intent)
        if moves:
            self.spatial.motion_clause((clause["utterance_id"], clause["clause_id"]), intent, emotion)

    def _live_feels(self, line_id, clause, intent, emotion):
        """What she says in a collaboration belongs to no chat turn: it goes out as of the newest, so that neither drops the other's.
        An intent there is how a request ended: without a motion for it her body does nothing."""
        generation, trace_id, chooser = self.turn_generation, new_trace_id(), self.spatial.chooser
        if clause is None:
            self._text_line(line_id, generation, trace_id)
        self._clause_intent(line_id, intent, emotion, generation, trace_id, clause,
                            moves=intent == "none" or chooser is not None and chooser.has(intent))
        if clause is None:
            self._text_line(line_id, generation, trace_id, TEXT_HOLD_MAX_MS)

    def hold_speech(self, on):
        """on: the user may be about to speak, so she stays silent for HOLD_S while her turn goes on. Without on, or once
        that time is over, she says the clause it cut again and goes on."""
        relay = self.speech
        self._sounds_held = time.monotonic() + HOLD_S if on else 0.0
        if on:
            self.cut_recording()
        if relay is None:
            return
        if not on:
            return relay.release()
        again = relay.hold(HOLD_S)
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
            return self.turn_generation

    def _sides(self):
        return [line for line in tuple(self._live_lines) if line.side]

    def runs_that_read(self, kinds):
        """The runs of the lines that are live, or were last of the main session, whose context held one of kinds."""
        return {line.line_id for line in (*tuple(self._live_lines), self._line, self._last_delivered) if line.kinds & set(kinds)}

    def cancel_turn(self, reason, generation=None, line_id=None, speaking=False):
        """("stale_line", None) unless line_id is None or names a line still live or speaking. speaking: as in _cut."""
        with self._turn_lock:
            if line_id is not None:
                current = {line.line_id for line in (self._line, *self._sides()) if line in self._live_lines and not line.is_set()}
                if self.speech is not None and self._voiced is not None and self.speech.busy():
                    current.add(self._voiced[0])
                if self.own_sounds is not None:
                    current.add(self.own_sounds.saying())
                if line_id not in current:
                    return "stale_line", None
            return self._cut(reason, generation, speaking=speaking)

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
                self.character_agent.stop_beside()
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
        with self._announce_lock:  # first: an announcement that began to speak in it is cut below
            self._announce_slots.clear()
        with self._turn_lock:
            going = [line for line in tuple(self._live_lines) if not line.is_set()]
            for line in going:
                line.held = True
            if self._voiced is not None:
                line_id = self._voiced[0]
                line = self._voiced_lines.get(line_id)
                # one cut before still waits for the receipt that says what was heard of it
                if line is not None and (self.speech is not None and self.speech.busy() or line in going):
                    line.read_on()
                self.cancel_run_speech(line_id)
            if speech := self._cancel_speech('client_cancel', immediate=True):  # live collaboration's, which is no line here
                self._speech_cancelled(speech, 'client_cancel')

    def dance_changed(self, danced):
        """danced: Spatial.dancing() before what may have begun or ended a dance."""
        dances = self.spatial.dancing()
        if dances and not danced:
            self.hush()
        if danced and not dances:
            self.registry.feed_again()  # she took no session's news while she danced

    def follow_video(self, on):
        """Somebody in the user's video begins or ends to move her body."""
        danced = self.spatial.dancing()
        self.spatial.follow(on)
        self.dance_changed(danced)
        self.presence_feed.poke()

    def end_own_lines(self):
        """She sits down to cards: what she says unasked stops, and a result among it is told after them."""
        with self._turn_lock:
            self.cut_recording()
            self._end_lines(self.of_her_own)
            if self._voiced is not None and self.of_her_own(self._voiced[0]):
                self.cancel_run_speech(self._voiced[0])

    def end_lines_from(self, prefix):
        """Ends the lines whose id begins with prefix and nothing said after them; whether there was any."""
        with self._turn_lock:
            going, voiced = self._end_lines(lambda line_id: line_id.startswith(prefix)), self._voiced
            speech = voiced is not None and voiced[0].startswith(prefix) and self.speech is not None \
                and self.speech.cancel_utterance(voiced[1])
            if speech:
                self._dropped(voiced)
                self._speech_cancelled(speech, "client_cancel")
            return bool(going or speech)

    def _end_lines(self, which):
        """Holding _turn_lock."""
        going = [line for line in tuple(self._live_lines) if which(line.line_id) and not line.is_set()]
        self._end_sides([line for line in going if line.side], "client_cancel")
        if self._line in going:
            self._line.set()
            self.character_agent.cancel("turn_cancelled", line_id=self._line.line_id)
        return going

    def cancel_run_speech(self, run_id):
        with self._turn_lock:
            voiced = self._voiced
            if voiced is None or voiced[0] != run_id: return
            speech = self._cancel_speech('client_cancel', immediate=True)
            self._dropped(voiced)
            if speech: self._speech_cancelled(speech, 'client_cancel')

    def _cut(self, kind, generation=None, reason=None, speaking=False):
        """speaking: the user is still talking to her."""
        row = CUTS[kind]
        reason = reason or row["relay_reason"]
        # held throughout: a line that starts meanwhile is not the one this cut ends
        with self._turn_lock:
            if generation is not None and generation != self.turn_generation:
                return "stale", self.turn_generation
            self.guide.clear(kind)
            self._stops += bool(row["slots"])
            if kind == "stop_keep":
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
                    self.character_agent.cancel("turn_cancelled", line_id=line.line_id)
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
            if kind == "barge_in_keep":
                self._line.reopens = time.monotonic() + HOLD_S if speaking else 0.0
            if row["by"] == "ptt":
                self._sounds_held = 0.0
                if self.speech is not None:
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
        relay = self.speech
        asked = speech_id if relay is None else relay.added_as(speech_id)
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
            turn = relay and relay.turn_of(speech_id)  # None: a relay agentd does not speak through
            if turn is not None and not attrs["total_samples"]:
                if attrs["reason"] in TTS_GONE and (line := self._voiced_lines.get(turn)):
                    line.held = True
                self._settle(turn, relay.utterance_of(speech_id))
            if turn is None or turn not in self._speech_failed_turns:
                self._speech_failed_turns.append(turn)
                host = relay.host if relay is not None else "unknown"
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

    def _playback_traced(self, asked, speech_id, state, reason):
        """The receipt's playback.* event: one span from started to the end of each speech."""
        with self._speech_trace_lock:
            speech = self._speech_traces.get(asked)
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
