import contextvars
import logging
import re
import sqlite3
import threading
import time
from dataclasses import dataclass

from api import integration
from brain.language import SUPPORTED, mismatch
from brain.markers import CHAT, MarkerStream, Unsounded, unfelt, unsounded
from brain.persona import recorded
from character.binding import effective, motion_service_available
from character.moment import RESULT
from character_agent.harness.transport import failure_detail
from daemon.constants import LINE_ENTRIES, LOOK_WAIT
from daemon.error_record import failure
from daemon.lifecycle import line_end
from infra import plugins
from infra.fault import fault, slip
from infra.localtime import ms_since
from infra.secrets import ModelError
from observation.privacy import saved_switch, saved_value
from personal.history import PILOT
from personal.memory import mentions
from sessions.registry import remember
from traces.trace_format import OBSERVATION_STATES
from traces.trace_store import TURN_TRACE, new_span_id
from voice.clauses import MIN_CLAUSE, ClauseSplitter
from voice.voice_provider import ENGINE_INFO

LOG = logging.getLogger(__name__)
LOOK_POLL_MIN = 0.005  # seconds
LOOK_POLL_MAX = 0.05  # seconds
SIDE_SPEECH_WAIT = 5.0  # seconds a side line's reply waits for the speech before it to end
PROGRESS_GAP = 1.0  # seconds between two writes of an unfinished reply to its history row
# how long the host keeps her speaking after a text-only line: ms per shown character, at most ms
TEXT_HOLD_MS, TEXT_HOLD_MAX_MS = 60, 3000
OBSERVED = {"ready": "ok", "declined": "ok", "unavailable": "ok", "cancelled": "cancelled", "expired": "expired"}


def _marked(markers, chunk):
    text, intents, emotions, at, felt = "", [], [], [], []
    for part in re.split(r"(?<=\])", chunk):
        found = markers.feed(part)
        text += found[0]
        intents += found[1]
        emotions += found[2]
        at += [(len(text), intent) for intent in found[1]]
        felt += [(len(text), emotion) for emotion in found[2]]
    return (text, intents, emotions), at, felt


@dataclass(frozen=True)
class Message:
    """What the user says to her, as the route checked it."""
    text: str
    source: str = "text"
    shown: str | None = None  # what the button that sent text, which she wrote, showed of it; None: the user typed or said text
    remember: bool = True
    look: bool = False
    voice_timing: dict | None = None  # Unix ms
    scope_id: str | None = None
    resume_run_id: str | None = None
    surface: str | None = None
    quote: dict | None = None
    reply_to: dict | None = None
    look_window: dict | None = None
    conversation_id: str | None = None
    ready_chat: dict | None = None  # the chat route, when the caller has just read it
    read_url: str | None = None  # the page whose site this turn's web_fetch reads without asking
    plugin: str | None = None
    question: str | None = None  # the id of her question that text answers, which the caller claimed
    answering: str | None = None  # the Pilot.talk of who the user saw answering when he wrote it; "": she herself; None: not stated
    emote: dict | None = None  # the emote the user sent, whose meaning text is: its id, the sounds and the intent and emotion she answers it with


@dataclass
class Part:
    """A stretch of her reply that the user gets by one utterance or, without one, as text."""
    end: int  # the offset in the reply just past it
    relay: object = None
    utterance_id: str | None = None
    cut: bool = False  # the user took in only what was heard of it


class Line(threading.Event):
    """One line she says, from what asks for it to its end. Set: it was cut."""

    def __init__(self, daemon, line_id=None, generation=0, source="text", text="", *, side=False, scripted=None, plain=None, written=None,
                 material=None, recheck=None, why=None, on_voiced=None, emotion=None, apart=None):
        """scripted: its whole words, which no model writes, said with emotion. plain: the line tells a result, and says this where no model can.
        written: what her model has written for a plain line already, markers and all.
        material: observed text for its live context only; history never keeps it. recheck() -> whether it may still be said.
        why: what a line of her own comes from, for the log and the pages. apart: the Pilot that drives her and has her say it, so it is
        kept as that program's talk and is no part of her memory."""
        super().__init__()
        self.daemon, self.line_id, self.generation, self.source, self.text = daemon, line_id, generation, source, text
        self.side, self.scripted, self.plain, self.written, self.material = side, scripted, plain, written, material
        self.recheck, self.why, self.on_voiced, self.emotion, self.apart = recheck, why, on_voiced, emotion, apart
        self.trace = {}
        self.conversation_id = None
        self.shown = None  # of text, as in Message
        self.took_up = None  # turn_id of the user's message before, which this line answers too
        self.felt = source not in ("text", "voice")  # her mood took what the user said, or this answers nothing they said
        self.said_beside = False  # the user has said more, which a side line answers: past its first step its model may speak of that
        self.running = None  # what a page that opens now shows of the turn
        self.forgotten = False  # its conversation was deleted before it ended
        self.pilot = None  # the program that answers it in her place
        self.answer = None  # the StreamedReply its run writes to
        self.facts = {}
        self.consent = None  # the consent epoch it may use, once it is read
        self.kinds = set()  # of the live context its model was given
        self.context_cut = self.user_cut = False  # who cut it
        self.word_at = time.monotonic()  # when it began, or its last words came
        self.look_deadline = self.word_at + LOOK_WAIT
        self.held, self.quiet, self.voiced = False, False, False  # shown without her voice; only written, to its end; said or shown
        self.utterance_id = None  # the last one
        # A talk key ended that one and lets the line go on. From this time.monotonic(), 0.0 when the user does not talk, its next
        # clause opens another; those before it, which would talk over the user, are only written. None: no such cut.
        self.reopens = None
        self.spoken, self.parts = [], []  # the pieces of her reply without markers; its Parts, in order
        self.recorded, self.kept = False, None  # its row is written; what the row keeps of a cut reply
        self.persona_revision = None  # also of words no model writes: only her own count as an exchange
        self.end = None  # (final_item_id, guide_actions) of its answer
        self.sticker = None  # the name of the one it sends
        self.state = self.error = self.message = self.detail = self.outcome = self.fault = None
        self.waiting_user, self.model_route, self.history_event = False, {}, None
        self.unsaved = False  # its turn could not be stored
        self.look = None  # the request_id of the look it waits for, or answers from
        self.glance_over = None

    def stale(self):
        daemon = self.daemon
        if daemon.closing:
            return True
        if self.consent is not None and self.consent != daemon.consent.snapshot()[1]:
            daemon.sync_privacy()  # a revocation applies now and cuts each live line as context_cleared
            return True
        return self.is_set() or daemon.turn_generation != self.generation or self.line_id in daemon._erased

    def end_glance(self, ended):
        over, self.glance_over = self.glance_over, None
        if over is not None:
            over(ended)

    def run(self, **asked):
        """The harness runs outside the delivery lock; only its completed reply enters the speech pipeline."""
        started, traced = time.monotonic(), TURN_TRACE.set(self.trace["trace_id"])
        try:
            if self.scripted is not None:
                self.deliver(scripted=self.scripted)
            else:
                self._answer(**asked)
        except Exception as error:
            self.error, self.message, self.fault = *failure(error), error
            self.state, self.end = "failed", (None, [])
            self._record("", "failed", time.time())
            self._tell("", [], final=True, error=self.error)
        finally:
            try:
                if self.look is not None:
                    self.daemon.capture.leave(self.look)
                self.settle(started)
            finally:
                TURN_TRACE.reset(traced)

    def _answer(self, *, wait=None, refused=None, controls=None, image_later=None, **asked):
        """wait: the request_id of the look it waits for; refused: why there is none."""
        from character_agent.presentation import PreparedReply
        daemon, trace = self.daemon, self.trace
        trace["run_id"] = None if self.side or self.written is not None else self.line_id
        if trace["remember"] and plugins.on("light_ai") and self.pilot is None and not self.apart:
            self.persona_revision = daemon.characters.revision(trace["character_id"])
        if self.source in ("text", "voice"):
            self._record("", "failed", time.time(), begin=True)
        _, self.consent = daemon.sync_privacy()
        daemon._finish_erasures()
        if self.recheck is not None and not self.recheck():
            self.set()
            return
        looked = time.monotonic()
        wait, refused = self.gather(wait, refused, controls, image_later, looked)
        if self.stale():
            self.deliver()
            return
        prepared, worker = self.generate(lambda: PreparedReply(self.written) if self.written is not None else self.pilot.answer(self)
                                         if self.pilot is not None else daemon.character_agent.prepare(
            self.line_id, trace.get("words", self.text), self, self.generation, self.source, trace, wait=wait, refused=refused,
            side=self.side and self.plain is None, look_wait_ms=ms_since(looked), **asked))
        try:
            if prepared is not None:
                self.end = prepared.final_item_id, list(prepared.guide_actions)
                self._use_facts(prepared)
            self.deliver(prepared, self.plain if prepared is None else None)
        except Exception:
            self.set()
            raise
        finally:
            if worker is not None:
                worker.join()

    def gather(self, wait, refused, controls, image_later, looked):
        """What it reads off the screen first -> (wait, refused) for its context."""
        daemon, trace = self.daemon, self.trace
        window, since = image_later or (None, None)
        if not self.stale():
            if self.written is None and motion_service_available(daemon) and not daemon.spatial.dancing() and not daemon.spatial.at_table():
                daemon.motion.prewarm(effective(daemon)["motion"]["driver"])
            if controls is not None and plugins.on("screen_reading"):
                read, trace["controls_read"] = daemon.guide.observe(controls)
                if read is not None and self.stale():
                    LOG.info("guide snapshot dropped: the turn went stale")
                    trace["controls_read"] = {"reason": "stale"}
                elif read is not None and "look_window" not in trace and daemon.screen_paused(since=since):
                    LOG.info("guide snapshot dropped: she is hidden or observation is paused")
                    trace["controls_read"] = {"reason": "paused"}
                elif read is not None:
                    trace["snapshot_id"], trace["controls"] = read
                    refused = None
                    if wait is not None:
                        daemon.capture.cancel(wait, "controls_read")
                        daemon._step(trace, "observation.settled", trace["observation"], status="cancelled",
                                     attrs={"request_id": wait, "state": "cancelled"}, duration_ms=ms_since(looked))
        if "controls" in trace:
            return wait, refused
        if image_later is not None:
            with daemon._turn_lock:  # a stop comes before the picture is asked for, or finds it in daemon._look
                if not self.stale():
                    wait, refused = daemon._ask_look(trace, window, True, since=since)
                    if wait is not None:
                        daemon._looks.add(wait)
                        if daemon._look is None:
                            daemon._look = wait
        if wait is not None:
            wait = self._await_look(wait)
            seen = daemon.capture.result(wait)
            if seen == "pending":
                seen = "cancelled" if self.stale() else "expired"
            seen = seen if seen in OBSERVATION_STATES else "failed"
            daemon._step(trace, "observation.settled", trace["observation"], status=OBSERVED.get(seen, "failed"),
                         attrs={"request_id": wait, "state": seen}, duration_ms=ms_since(looked))
        return wait, refused

    def _wait_while(self, pending, deadline):
        step = LOOK_POLL_MIN
        while not self.stale() and (left := deadline - time.monotonic()) > 0 and pending():
            self.wait(min(step, left))
            step = min(step * 2, LOOK_POLL_MAX)

    def _await_look(self, wait):
        daemon, deadline = self.daemon, self.look_deadline
        while True:
            self.look = wait
            self._wait_while(lambda: daemon.capture.result(wait) == "pending", deadline)
            if time.monotonic() >= deadline or daemon.capture.result(wait) != "unavailable":
                return wait
            with daemon._turn_lock:
                if self.stale():
                    return wait
                retry = daemon.capture.image_after_text(wait, daemon.screen_paused())
                if retry is None:
                    return wait
                if daemon._look == wait:
                    daemon._look = retry
                else:
                    daemon._looks.add(retry)
                wait = retry

    def _use_facts(self, reply):
        facts = reply.facts
        knowledge = self.trace.get("knowledge")
        if not facts and knowledge is not None and knowledge.fact_ids() - self.facts.keys():
            facts = knowledge.facts()
        if not facts:
            return
        memory = self.daemon.memory
        with memory.lock:
            self.facts.update((fact["fact_id"], (fact["version"], fact["text"])) for fact in facts)
            memory.reading[self.line_id] = self.facts.keys()

    def generate(self, prepare):
        """(its reply, the thread that still writes it or None). A line that tells a result has its reply whole, or None when
        no model gave one."""
        if self.plain is not None:
            try:
                reply = prepare()
            except Exception as error:
                LOG.info("result told in plain words: %s", type(error).__name__, extra=slip(error))
                return None, None
            return None if reply.error or not reply.text.strip() else reply, None
        from character_agent.presentation import StreamedReply
        streamed = self.answer = StreamedReply()

        def settled():
            self.end = streamed.final_item_id, list(streamed.guide_actions)
        streamed.settled = settled

        def write():
            try:
                streamed.prepared(prepare())
            except Exception as error:
                streamed.prepared(failure=error)
        worker = threading.Thread(target=contextvars.copy_context().run, args=(write,), daemon=True)
        worker.start()
        if streamed.begun():
            return streamed, worker
        worker.join()
        if streamed.failure is not None:
            raise streamed.failure
        return streamed.reply, None


    def _aloud(self):
        """Whether her voice says what comes next."""
        return self.daemon.speech is not None and not self.held and not self.quiet and not self.daemon._text_only(self.source)

    def deliver(self, prepared=None, scripted=None):
        """Shows, speaks and records its reply; without one, that it ended."""
        with self.daemon._mouth_turn(self) as mine:
            self.held = self.held or not mine or self.daemon.spatial.dancing()
            self._deliver(prepared, scripted)

    def _deliver(self, prepared, scripted):
        daemon, trace, line_id, source, generation = self.daemon, self.trace, self.line_id, self.source, self.generation
        started_at = time.time()
        state, error, shown = "failed", None, None
        try:
            with daemon._mouth_lock:
                if scripted is not None and self.recheck is not None and not self.recheck():
                    self.set()
                if self.stale():  # stopped while waiting: no paid model call
                    state = "cancelled"
                    self._record("", state, started_at)
                    self._tell("", [], final=True, error="context_cleared" if self.context_cut else None)
                    daemon._cancel_acked(trace)
                    return
            markers, spoken, raw, intents = MarkerStream(), self.spoken, [], []
            clause_timing = {}
            said, relay = [], None
            marks = []
            felt = []
            last_clause = None
            shown_intent = False
            shown_none = False
            asked = False
            framed = 0
            performed = 0
            policy = "clause_end" if source == "proactive" else "immediate"
            voice_now = daemon.speech  # a change of voice can take it away meanwhile
            language = daemon.reply_language_now() or getattr(voice_now, "language", None)
            breeze = voice_now is not None and ENGINE_INFO[voice_now.engine.provider].breeze
            splitter = ClauseSplitter(language if language in MIN_CLAUSE else "zh",
                                      breeze, breeze and saved_switch(daemon.privacy_config, "voice_inline_sounds"),
                                      quick=saved_value(daemon.privacy_config, "voice_phrasing") in ("auto", "quick"))
            shown_text = Unsounded()

            def cue(start, end):
                intent = next((intent for at, intent in marks if start <= at < end), None)
                if intent is None and any(start <= at < end for at, _ in felt):
                    intent = next((intent for at, intent in reversed(marks) if at < end), "none")
                return intent, next((emotion for at, emotion in reversed(felt) if at < end), None)

            def intend(intent, emotion, clause=None):
                daemon._clause_intent(line_id, intent, emotion, generation, trace["trace_id"], clause)

            def written(clause):
                if not self.parts or self.parts[-1].utterance_id is not None:
                    self.parts.append(Part(clause.end))
                self.parts[-1].end = clause.end

            def voice(clauses, last=False):
                nonlocal relay, last_clause
                if source == "voice" and clauses and not said:
                    clause_timing["first_clause_ms"] = time.time_ns() // 1_000_000
                end = said[-1].end if said else 0
                said.extend(clauses)
                if last and not clauses and last_clause is not None and not last_clause[1] and not self.stale():
                    intent, emotion = cue(end, float("inf"))
                    if intent is not None:
                        intend(intent, emotion, relay.clause_ref(last_clause[0]))
                for n, clause in enumerate(clauses):
                    start, end = end, clause.end  # marks are offsets in the shown text, code and all
                    if last and n == len(clauses) - 1:
                        end = float("inf")
                    pointed = [element for at, element in markers.elements if start <= at < end] if trace.get("snapshot_id") \
                        and ("look_window" in trace or not daemon.screen_paused()) else []
                    if relay is not None and relay is not daemon.speech or not self._aloud() \
                            or self.stale() or self._user_has_the_word():
                        if relay is not None and relay is not daemon.speech and not self.stale():
                            for element in pointed:  # another voice took over: the rest is only written
                                daemon.guide.show(trace["snapshot_id"], element)
                        if not self.stale():
                            written(clause)
                        continue
                    if self.utterance_id is None:
                        if self.recheck is not None and not asked and not self.recheck():
                            self.set()
                            return
                        if trace.get("emote"):
                            self._wait_while(daemon.sounding, float("inf"))  # words of the same turn would cut the sound that answers it
                    if self.utterance_id is None or self.reopens is not None:
                        first, self.reopens = self.utterance_id is None, None
                        with daemon._turn_lock:
                            if self.is_set() or line_id in daemon._erased:
                                return
                            if self.held:  # hushed since
                                written(clause)
                                continue
                            remember(daemon._voiced_lines, line_id, self, LINE_ENTRIES)
                            relay, self.utterance_id = daemon._begin_utterance(line_id, generation, trace["trace_id"], policy)
                        if relay is None:
                            return
                        self.parts.append(Part(self.parts[-1].end if self.parts else 0, relay, self.utterance_id))
                        if first:
                            self._heard_of(unsounded("".join(spoken)).strip())
                    intent, emotion = cue(start, end)
                    speech_id = relay.add_clause(self.utterance_id, clause, emotion=emotion)
                    if speech_id is None:
                        written(clause)
                    else:
                        self.parts[-1].end = clause.end
                        if pointed:
                            daemon.guide.cue(speech_id, trace["snapshot_id"], pointed, self)
                        daemon._speech_requested(trace, relay, speech_id, line_id, clause)  # after the cue: see its failure
                        last_clause = (speech_id, intent is not None)
                        if intent is not None:
                            intend(intent, emotion, relay.clause_ref(speech_id))

            def shown_cue(last):
                """A text-only line's one (intent, emotion); None while its first marker's clause is still coming."""
                at, intent = marks[0] if marks else ((float("inf"), intents[0]) if intents else (felt[0][0], "none"))
                end = next((clause.end for clause in said if clause.end > at), float("inf") if last else None)
                return None if end is None else (intent, next((emotion for o, emotion in reversed(felt) if o < end), None))

            def delivered(text):
                nonlocal asked
                if asked or self.recheck is None or not text.strip() or self.utterance_id is not None:
                    return True
                asked = True
                if self.recheck():
                    return True
                self.set()
                return False

            def show(text):
                nonlocal shown, shown_intent, shown_none, framed
                if self.utterance_id is not None or self._aloud() \
                        or self.stale() or not delivered(text):
                    return
                if shown is None and text.strip() and not self.quiet:
                    shown = 0
                    daemon._text_line(line_id, generation, trace["trace_id"])
                if (shown is not None or self.quiet) and trace.get("snapshot_id"):
                    if "look_window" in trace or not daemon.screen_paused():
                        for _, element in markers.elements[framed:]:
                            daemon.guide.show(trace["snapshot_id"], element)
                    framed = len(markers.elements)
                cued = shown_cue(False) if shown is not None and (intents or felt) \
                    and (not shown_intent or shown_none and intents) else None
                if cued is not None:
                    shown_intent, shown_none = True, not intents
                    intend(*cued)

            _, self.consent = daemon.sync_privacy()
            if scripted is None:
                self.material = None
                prepared.dispatch_allowed = lambda: not self.stale()
            if not self.side:
                daemon._last_delivered = self
            self.quiet = self.quiet or self.only_written()
            if self._aloud():
                voiced = daemon._voiced
                before = voiced and daemon._voiced_lines.get(voiced[0])
                if not daemon.voice.voiced():
                    self.held = True
                elif self.side or before and before.side and before.generation == generation:
                    self._wait_while(lambda: self._aloud() and daemon.sounding(),
                                     time.monotonic() + SIDE_SPEECH_WAIT if self.side else float("inf"))
            if scripted is None:
                stream = prepared.stream()
            else:
                stream = (scripted,)
            progressed = -PROGRESS_GAP
            try:
                if self.stale():
                    if line_id not in daemon._erased:
                        self.set()
                    stream = iter(())
                for delta in stream:
                    if self.stale():
                        break
                    self.word_at = time.monotonic()
                    raw.append(delta)
                    piece, at, at_felt = _marked(markers, delta) if scripted is None \
                        else ((delta, [], []), [], [] if self.emotion is None else [(0, self.emotion)])
                    if markers.felt and (not self.said_beside or prepared.opening):
                        self._feel(markers.felt)
                    if self.quiet:
                        piece, at, at_felt = (piece[0], [], []), [], []
                    seen = shown_text.feed(piece[0])
                    if not delivered(seen):
                        break
                    if len(markers.motions) > performed and not self.quiet:
                        motion = daemon.motion  # None: no performer, the marker is dropped
                        if self.apart:  # a program has her say it unasked
                            if motion is not None and integration._still(daemon) is None:
                                for parts in markers.motions[performed:]:
                                    motion.gesture(parts, generation, trace["trace_id"], False, offer=integration._offer(daemon))
                        elif motion is not None and (driver := effective(daemon)["motion"]["driver"]) in ("generated", "game"):
                            play = motion.start if driver == "generated" and motion_service_available(daemon) else motion.gesture
                            for parts in markers.motions[performed:]:
                                play(parts, generation, trace["trace_id"], trace["remember"] and self.pilot is None,
                                     source in ("text", "voice"))
                        performed = len(markers.motions)
                    marks += [(sum(map(len, spoken)) + offset, intent) for offset, intent in at]
                    felt += [(sum(map(len, spoken)) + offset, emotion) for offset, emotion in at_felt]
                    spoken.append(piece[0])
                    intents += piece[1]
                    self._tell(seen, piece[1])
                    clauses = splitter.feed(piece[0], at_felt)
                    voice(clauses)  # first: show's cue reads the clauses it cut
                    if not delta:
                        voice(splitter.close(), last=True)
                        if said:
                            said[-1].end = sum(map(len, spoken)) + 1  # its marks were given
                    show(seen)
                    if time.monotonic() - progressed >= PROGRESS_GAP:
                        progressed = time.monotonic()
                        self._record_progress(unsounded("".join(spoken)).strip(), unfelt("".join(raw)))
            except Exception as e:
                # What the program did wrong in a run is recorded there; here its failure is only told again.
                self.fault = e if getattr(e, "failure", None) is None else None
                error = str(e) if isinstance(e, ModelError) else getattr(e, "code", None) or type(e).__name__
                self.detail = failure_detail((getattr(e, "failure", None) or {}).get("detail") or getattr(e, "detail", None))
            finally:
                close = getattr(stream, "close", None)
                if close is not None:
                    close()
            tail = markers.close()
            self.sticker = next((name for _, name in markers.found["sticker"]), None)
            spoken.append(tail[0])
            if not self.quiet:
                intents += tail[1]
            words = unsounded("".join(spoken)).strip()
            state = "cancelled" if self.stale() else "failed" if error else "completed"
            if state == "cancelled":
                error = None
            if not error and not self.stale():
                voice(splitter.feed(tail[0]) + splitter.close(), last=True)
                if self.stale():
                    state = "cancelled"
            utterance = self.utterance_id
            if utterance is not None:
                stream_failed = relay.end_utterance(utterance)
                if stream_failed and relay.was_cut(utterance):
                    daemon._settle(line_id, utterance)
            if state == "cancelled" and self.context_cut:
                error = "context_cleared"
            user_cut = state == "cancelled" and not error and self.user_cut
            if user_cut and self.told():
                state = "interrupted"
            if self.answer is not None and prepared is self.answer:
                self._use_facts(prepared)
            if self.facts and words and line_id not in daemon._erased:
                daemon.memory.record_uses([(fact_id, version) for fact_id, (version, fact) in self.facts.items() if mentions(words, fact)],
                                          line_id, "mentioned")
            self._record(words, state, started_at, words if user_cut else unfelt("".join(raw)), cut=user_cut)
            if self.plain is not None and words and state in ("completed", "interrupted") and not (self.quiet and self.unsaved):
                self._was_told()  # not as her voice begins: agentd can end before the words are in the conversation
            for dropped in markers.dropped:
                daemon._step(trace, "marker.dropped", new_span_id(), attrs=dropped)
            daemon._step(trace, "line.parsed", new_span_id(), texts={"text": words},
                         attrs={"line_id": line_id, "intents": intents, **clause_timing})
            if state == "completed":
                trace.pop("unread", None)  # a whole reply may have had no token or tool callback
                show(words)
                reply_language = daemon.character_agent.settings.snapshot()["reply_language"]
                if reply_language in SUPPORTED:
                    daemon.language_lines += 1
                    daemon.language_mismatched += mismatch(reply_language, words)
            if utterance is None and (intents or felt) and state == "completed" \
                    and (not shown_intent or shown_none and intents) and not self.stale():
                intend(*shown_cue(True))
            # The next question can arrive as soon as the page sees final, before this line winds down.
            if self.scripted is None and (not self.side or self.plain is not None) and not self.stale():
                daemon.character_agent.delivered(line_id)
            self._tell(shown_text.feed(tail[0]) + shown_text.close(), tail[1], final=True, error=error)
            if trace.get("snapshot_id"):
                if state == "completed":
                    daemon.guide.settle(self)
                else:
                    daemon.guide.clear(state, self)
            if shown is not None and state == "completed":
                shown = min(TEXT_HOLD_MAX_MS, TEXT_HOLD_MS * len(words))
            if utterance is None and words and not error and not self.stale():
                self._heard_of(words)
            if source == "proactive" and utterance is not None and words:
                daemon._log_proactive_line(self, words)
            if self.stale():
                daemon._cancel_acked(trace)
        finally:
            self.state, self.error = state, error
            if self.is_set():
                self._pilot_cut()
            if shown is not None:
                daemon._text_line(line_id, generation, trace["trace_id"], shown)
            trace["done"] = True

    def _feel(self, felt):
        """Her mood takes what the user said, once; only as talk when she wrote those words for a button or a plug-in did."""
        daemon, trace = self.daemon, self.trace
        if self.felt or self.pilot is not None:
            return
        self.felt = True
        if daemon._traced(trace):
            own = self.shown is None and not trace.get("plugin") and not trace.get("question")
            daemon.mood.felt(*(felt if own else CHAT), told=trace["remember"], character=trace["character_id"])

    def _heard_of(self, words):
        """The user begins to hear or to read it."""
        if self.source == "proactive":
            self.daemon._log_proactive_line(self, words)
        if self.plain is None:
            self._was_told()

    def _was_told(self):
        if self.on_voiced is not None:
            self.voiced = True
            self.on_voiced()

    def _user_has_the_word(self):
        return self.reopens is not None and (time.monotonic() < self.reopens
                                             or self.reopens > 0 and self.daemon.user_now.snapshot()["flags"]["user_speaking"])

    def told(self):
        """The words the user took in: of a part whose voice was cut those that were heard, any other whole."""
        text, at, told = "".join(self.spoken), 0, []
        if not any(part.cut for part in self.parts):
            return unsounded(text).strip()
        for part in self.parts:
            words = unsounded(text[at:part.end])
            if part.cut:
                heard = part.relay.heard_utterance(part.utterance_id)
                # her clauses lack the reply's code and Markdown, so all of them heard is the part as written
                if heard != "".join(unsounded(clause["text"]) for clause in part.relay.utterance(part.utterance_id)):
                    words = heard
            told.append(words)
            at = part.end
        if not part.cut:
            told.append(unsounded(text[at:]))
        return "".join(told).strip()

    def voice_cut(self, utterance_id):
        """Also at each later receipt, which may tell that more was heard."""
        with self.daemon._write_lock:
            for part in self.parts:
                part.cut = part.cut or part.utterance_id == utterance_id
            if self.recorded or self.history_event is not None:
                self._keep()
        if self.state is not None:
            self._pilot_cut()

    def _pilot_cut(self):
        if self.pilot is not None:
            self.pilot.was_cut(self.line_id, self.told())
        elif self.apart is not None:
            self.apart.was_cut(self.line_id, self.told(), apart=True)

    def read_on(self):
        """The user silenced it and reads on: what the voice had still to say is read."""
        with self.daemon._write_lock:
            if self.parts:
                self.parts[-1] = Part(self.parts[-1].end)

    def _keep(self):
        """Its row tells what the user took in. Holding _write_lock."""
        if self.kept is None and not any(part.cut for part in self.parts):
            return
        told = self.told()
        if told == self.kept or self.kept is None and told == unsounded("".join(self.spoken)).strip():
            return
        if self.daemon.history.interrupt(self.line_id, told, cut=self.kept is not None):
            self.kept = told

    def only_written(self):
        moment = self.daemon.gate.moment(RESULT)
        return self.plain is not None and bool(moment.why) and not moment.waits

    def settle(self, started):
        """The one end of every line."""
        daemon, trace = self.daemon, self.trace
        try:
            self.end_glance("line_ended")
            if trace.get("begun") or any(self.spoken):  # else her model never had the words
                self._feel(CHAT)
            state = self.state or ("cancelled" if self.is_set() else "failed")
            if state == "completed" and self.waiting_user:
                state = "waiting_user"
            try:
                daemon._turn_settled(trace, state, started, self.error, self.outcome, self.message, self.detail, self.fault)
            except sqlite3.Error as exc:
                LOG.error("turn settlement trace failed: %s", type(exc).__name__, extra=fault(exc))
            trace["done"] = True
            if "question" in trace:
                daemon.character_agent.answer_over(trace["question"], state, self.error)
            if self.on_voiced is not None and not self.voiced:
                daemon._report_unvoiced(self.line_id, self.state == "cancelled")
        finally:
            if self.facts:
                with daemon.memory.lock:
                    daemon.memory.reading.pop(self.line_id, None)
                    self.facts.clear()
            trace.pop("knowledge", None)
            daemon._live_lines.discard(self)
            # The final goes out while the line is still live, a stopped one's while its run winds down: this tells its topic is free.
            daemon.feed.publish("conversation", {"action": "settled", "conversation_id": trace["conversation_id"]})

    def _record(self, reply, state, started_at, raw_reply=None, begin=False, cut=False):
        """cut: by the user."""
        daemon, trace = self.daemon, self.trace
        if not plugins.on("light_ai") or not trace["remember"]:
            return
        if self.plain is not None and state in ("cancelled", "failed"):
            return  # told again
        if self.apart and not reply:
            return
        with daemon._write_lock:
            try:
                if not daemon._current(trace):
                    return
                if self.line_id in daemon._erased and self.history_event is None:
                    return
                character = trace["character_id"]
                if self.history_event is not None:
                    event_id, self.history_event = self.history_event, None
                    daemon.history.finish(event_id, persona_revision=self.persona_revision, reply=reply, state=state, raw_reply=raw_reply)
                else:
                    event_id = daemon.history.record(
                        turn_id=self.line_id, source=PILOT if self.pilot is not None or self.apart else self.source, character_id=character,
                        persona_revision=self.persona_revision,
                        user_text="" if self.apart else self.text if self.source in ("text", "voice") else recorded(self.text),
                        reply=reply, state=state, started_at=started_at,
                        raw_reply=raw_reply, conversation_id=trace.get("conversation_id"),
                        resume_run_id=trace.get("resume_run_id"), unfinished=begin, quote=trace.get("quote"), shown=self.shown,
                        took_up=self.took_up, emote=trace.get("emote"))
                    if begin:
                        self.history_event = event_id
                if self.line_id in daemon._erased:
                    daemon.history.retract(self.line_id)
                if not begin:
                    self.recorded, self.kept = True, raw_reply if cut else None
                    self._keep()
            except sqlite3.Error:
                LOG.exception("history_write_failed")  # a lost row must not end the line
                self.unsaved = not begin

    def _record_progress(self, reply, raw_reply):
        if self.history_event is None:
            return
        if self.answer is not None:
            self._use_facts(self.answer)  # a tool may have read more since the first words
        with self.daemon._write_lock:
            try:
                if self.line_id not in self.daemon._erased and self.daemon._current(self.trace):
                    if any(part.cut for part in self.parts):
                        raw_reply = self.told()
                    self.daemon.history.progress(self.history_event, reply, raw_reply)
            except sqlite3.Error:
                LOG.exception("history_write_failed")

    def _tell(self, text, intents, final=False, error=None):
        """Sends the pages its next words."""
        if not (text or intents or final):
            return
        daemon, trace = self.daemon, self.trace
        # What she changed stays changed when the reply fails or is stopped: so does the button that puts it back.
        guide = trace.get("product_guide")
        actions = self.end and self.end[1] or guide and guide.undo and [guide.undo]
        # applying a revocation may emit cancellation traces, which also take _write_lock; one that failed may fail again
        stale = daemon.closing if self.consent is None and error is not None else self.stale()
        with daemon._write_lock:
            run_id = trace.get("run_id")
            identity = {"line_id": self.line_id, "run_id": run_id, "generation": self.generation,
                        "lane": "agent" if run_id else "side" if self.side else "character",
                        "conversation_id": trace.get("conversation_id")}
            if self.forgotten or self.line_id in daemon._erased:
                self.running = None
                if final:
                    daemon.feed.publish("line", line_end({**identity, "final": True, "cancelled": True}))
                return
            daemon.feed.publish("line", {**identity, "text_delta": text, "intents": intents,
                                         "final": final,
                                         "speak": self._aloud(),
                                         "utterance_id": self.utterance_id,
                                         "cancelled": stale or self.is_set() or daemon.turn_generation != self.generation, "error": error,
                                         **({"detail": self.detail} if error and self.detail else {}),
                                         "reason": self.why,
                                         **({"quiet": True} if self.quiet else {}),
                                         "remembered": bool(trace["remember"] and plugins.on("light_ai")),
                                         **(self.model_route if final else {}),
                                         **({"saved": False} if final and self.unsaved else {}),
                                         **({"final_item_id": self.end[0]} if final and self.end else {}),
                                         **({"sticker": self.sticker} if final and self.sticker else {}),
                                         **({"guide_actions": actions} if final and actions else {})})
            if final:
                self.running = None
            elif self.running is not None:
                self.running.update(reply=self.running["reply"] + text, seq=daemon.feed.seq)
            if text and not stale and not self.quiet:
                daemon._tell_unspoken(self.source)
