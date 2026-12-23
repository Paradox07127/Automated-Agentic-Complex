"""A turn: /say, claiming and running a line, and its history row."""
import contextvars
import logging
import re
import secrets
import sqlite3
import threading
import time

from voice.clauses import MIN_CLAUSE, ClauseSplitter
from daemon.error_record import failure
from infra import plugins
from brain.persona import recorded
from brain.language import SUPPORTED, mismatch
from brain.markers import MarkerStream, Unsounded, unsounded
from character.binding import effective, motion_service_available
from brain.parser import parse_command
from daemon.constants import LINE_ENTRIES
from observation.facing_decisions import glance_yaw
from observation.privacy import saved_switch
from personal.memory import mentions
from voice.speech import PLAYING
from voice.voice_provider import ENGINE_INFO
from traces.trace_format import OBSERVATION_STATES
from traces.trace_store import TURN_TRACE, new_span_id
from infra.localtime import ms_since, wall
from infra.secrets import ModelError

LOG = logging.getLogger(__name__)
LOOK_WAIT = 20.0  # seconds a 「看一下」 line waits for the image description before answering anyway
LOOK_POLL_MIN = 0.005  # initial poll interval while waiting for a look or prior speech to settle
LOOK_POLL_MAX = 0.05  # maximum poll interval during a longer wait
SIDE_SPEECH_WAIT = 5.0  # seconds a side line's reply waits for the speech before it to end
PROGRESS_GAP = 0.1  # seconds after the history row's last write that a reply still short of a clause end is written
# How long the host keeps her speaking after a completed text-only line: ms per shown character, at most ms.
TEXT_HOLD_MS, TEXT_HOLD_MAX_MS = 60, 3000
# observation state -> event status; declined and unavailable are policy outcomes, not faults; failed stays failed
OBSERVED = {"ready": "ok", "declined": "ok", "unavailable": "ok", "cancelled": "cancelled", "expired": "expired"}


def _marked(markers, chunk):
    """markers.feed(chunk), [(offset in its text, intent)] for each intent it found and the same for each emotion."""
    text, intents, points, emotions, at, felt = "", [], [], [], [], []
    for part in re.split(r"(?<=\])", chunk):  # a part closes at most one marker, at its end
        found = markers.feed(part)
        text += found[0]
        intents += found[1]
        points += found[2]
        emotions += found[3]
        at += [(len(text), intent) for intent in found[1]]
        felt += [(len(text), emotion) for emotion in found[3]]
    return (text, intents, points, emotions), at, felt


def _kept(source, text):
    """What history and the mouth's turns keep of a turn's text: the user's own words whole, else events.recorded."""
    return text if source in ("text", "voice") else recorded(text)


class TurnsMixin:
    # Completed lines checked against the reply language, and those clearly in another language (/diag/state turn).
    language_lines = language_mismatched = 0

    def _line_lane(self):
        """"kernel" when the character agent's chat route is ready; None means there is no way to run a new line: the
        caller starts none."""
        if self.character_agent is not None and self.character_agent.public(wait=False)["routes"]["chat"]["ready"]:
            return "kernel"
        return None

    def _active_conversation(self):
        """The active conversation's id, or None; a store error must not refuse the line."""
        try:
            return self.history.conversations.active if self.history is not None else None
        except sqlite3.Error:
            LOG.exception("active_conversation_read_failed")
            return None

    def say(self, text, source="text", remember=True, look=False, cwd=None, verify_cmd=None, voice_timing=None,
            scope_id=None, expected_outputs=None, resume_run_id=None, surface=None, quote=None, reply_to=None,
            look_window=None, conversation_id=None, ready_chat=None, read_url=None, plugin=None):
        """Run one /say: a deterministic command, or a new streamed line. Returns (status, body).
        remember False: a 「记住…」 in this turn writes no fact, and no dispatch card opens.
        look True: a line that is no command runs as 「看一下」. cwd: a dispatch's directory, before the focus's.
        look_window: {"window_id", "pid"?, "app"?, "bundle_id"?, "title"?} of a window to read instead of the focus
        window; with look its image stands in when its controls cannot be read, else its text.
        verify_cmd: the command whose exit code verifies a dispatch's result (tasks.check_verify).
        voice_timing: {"pressed_ms", "released_ms", "final_ms"} in Unix ms of a voice turn, or None.
        surface: the entry the text was typed in. quote: {"text", "app"} of a selection, for this turn's context only.
        reply_to: {"kind": "line"|"thought", "id"} of what of hers the text answers.
        read_url: the page of 读网页, whose site this turn's web_fetch reads without asking (WebTurn consented).
        plugin: "<id>.<action>" of the user plug-in action this line runs, which offers her no tool."""
        if self.closing:
            return 503, {"error": "shutting_down"}
        if self.switch is not None:  # no new input while a character switch is open
            return 409, {"error": "switching"}
        command = None if resume_run_id or reply_to and reply_to["kind"] == "turn" else parse_command(text, names=self.characters.names())
        if command is not None:
            if command["action"] == "deny" and not self.broker.pending():
                command = None
            elif command["action"] == "stop" and not (self.busy() or self._live_lines):
                command = None
        if not plugins.on("screen_reading") and (look or look_window or quote):
            return 409, {"error": "plugin_off", "plugin": "screen_reading"}
        if not plugins.on("personal_agent") and (scope_id or expected_outputs or resume_run_id):
            return 409, {"error": "plugin_off", "plugin": "personal_agent"}
        if command is None:
            if self.mouth is None:
                return (409, {"error": "no_character"}) if self.no_character else (503, {"error": "no_llm"})
            chat = ready_chat or self.character_agent.public()["routes"]["chat"]
            if not chat["ready"]:
                return 503, {"error": chat["error"], "runtime": chat["backend"]}
        if conversation_id and conversation_id != self.history.conversations.active:
            return 409, {"error": "conversation_not_active"}
        with self._announce_lock:  # nothing slotted before the user's input is voiced after it
            self._announce_slots.clear()
        self.guide.clear("user_spoke")
        if self.proactive is not None:
            self.proactive.said(reply_to)
        if self.proactive_log is not None:
            self.proactive_log.said(text, reply_to, self.clock())
        if self.state is not None:
            self.state.on_event("user_spoke")  # that she was spoken to, never what was said
        if command is None:
            scope_warning = None
            explicit_scope = scope_id is not None or resume_run_id is not None
            scope_id = (scope_id or self.character_agent.settings.snapshot().get("scope_id")) if remember and plugins.on("personal_agent") else None
            with self._switch_lock:
                if self.closing:
                    return 503, {"error": "shutting_down"}
                if self.switch is not None:
                    return 409, {"error": "switching"}
                if conversation_id and conversation_id != self.history.conversations.active:
                    return 409, {"error": "conversation_not_active"}
                side = resume_run_id is None and expected_outputs is None and self.character_agent.busy()
                status = chat
                if scope_id:
                    try:
                        self.character_agent.workspace.validate_scope(scope_id)
                    except ValueError as error:
                        if explicit_scope:
                            return 409, {"error": getattr(error, "code", "scope_changed")}
                        scope_warning = getattr(error, "code", "scope_changed")
                        if scope_warning in ("scope_expired", "scope_revoked", "unknown_scope"):
                            self.character_agent.drop_default_scope(scope_id)
                        scope_id = None
                with self._turn_lock:  # a cancel of the old generation cannot cut the new line
                    if side:
                        generation, cancel = self.turn_generation, threading.Event()
                        # Her run goes on, but the user has moved on from the desktop_task it leads or acts in, and
                        # from the step it waits for or the act it is about to send.
                        self.character_agent.tools.desktop.end_tasks("user_spoke")
                        self.character_agent.tools.desktop.end_direct("user_spoke")
                        self._end_sides("superseded")
                        self._side_lines.add(cancel)
                    else:
                        generation = self._cut("supersede")[1]
                        cancel = self._line_cancel = threading.Event()
                    self.guide.own(cancel)
                line_id, body, wait, refused = secrets.token_hex(6), {}, None, None
                cancel.line_id = line_id  # a stop naming it finds it from turn_accepted on (see cancel_turn)
                if scope_warning:
                    body["scope_warning"] = scope_warning
                trace = self._open_trace(line_id, generation, source, text, remember=remember,
                                         voice_timing=voice_timing)
                trace['route'] = 'chat'
                if resume_run_id:
                    trace['resume_run_id'] = resume_run_id
                if surface:
                    trace['surface'] = surface
                if plugin:
                    trace['plugin'] = plugin
                if quote:
                    trace['quote'] = quote
                if reply_to:
                    trace['reply_to'] = reply_to
                if look_window:
                    # The user's own ask names the window: this turn reads and points at it even while the screen
                    # intake is off. Capture's request of it stays refused then, as nothing of it may be kept.
                    trace['look_window'] = {k: look_window[k] for k in ("window_id", "pid") if k in look_window}
                controls = None  # desktop_observe's target of the window this line looks at
                image_later = None  # (look_window,) of a picture asked for only if the window's controls read too few lines
                if look or look_window:
                    body["command"] = "look"
                    if self.capture is not None:
                        controls = self._controls_target(look_window) if look_window or not self.screen_paused() else None
                        if look and controls is not None and plugins.on("screen_reading"):
                            image_later = (look_window,)
                        else:
                            with self._turn_lock:  # a stop comes before the request, or finds it in self._look
                                if not cancel.is_set():
                                    wait, refused = self._ask_look(trace, look_window, look)
                                self._look = wait
                if wait is None:
                    self._look = wait
                options = {"remember": remember, "scope_id": scope_id,
                           "expected_outputs": expected_outputs, "resume_run_id": resume_run_id, "side": side,
                           "read_url": read_url, "controls": controls, "image_later": image_later}
                body.update(run_id=line_id, runtime=status["backend"])
                if not remember:
                    body["runtime_reason"] = "temporary_read_only"
                trace["conversation_id"] = self._active_conversation()
                self._live_lines.add(cancel)
                accepted = {"line_id": line_id, "conversation_id": trace["conversation_id"], "source": source,
                            "trace_id": trace["trace_id"], "side": side}
                if plugin:
                    accepted["plugin"] = plugin  # the comm float names the plug-in above her answer
                self.feed.publish("turn_accepted", accepted)
                self.spatial.wake()  # its next poll sends the think of a speaking line now
                if not self._text_only(source):
                    self.voice.wake()  # a stopped local engine starts and warms while the model writes the reply
                    if self.tts_ensurer is not None and self.voice.voiced():
                        self.tts_ensurer.request()  # a cold TTS service starts while look and model run
                threading.Thread(target=self._run_character_line,
                                 args=(line_id, text, cancel, generation, wait, refused, source, trace),
                                 kwargs=options, daemon=True).start()
            # Outside _switch_lock: user_now's subscribers claim lines, which take _slot_lock before it.
            self.user_now.user_turn(lambda: cancel in self._live_lines)
            return 202, {"line_id": line_id, "generation": generation, "trace_id": trace["trace_id"], **body}
        with self._switch_lock:
            if self.switch is not None:
                return 409, {"error": "switching"}
            if conversation_id and conversation_id != self.history.conversations.active:
                return 409, {"error": "conversation_not_active"}
            return self._run_command(command)

    def set_mute(self, on):
        """Mutes or unmutes her voice; muting also cuts the speech already queued."""
        self.muted = on
        if self.voice is not None:
            self.voice.set_muted(on)
        if on:
            self._cut("mute")

    def _run_command(self, command):
        action = command["action"]
        if action == "stop":
            if self.stop_turn("stop")[0] == "not_stopped":
                return 409, {"error": "not_stopped"}
        elif action in ("mute", "unmute"):
            self.set_mute(action == "mute")
        elif action == "deny":
            # Voice may only deny, and only when the card it means is unambiguous.
            pending = self.broker.pending()
            if len(pending) != 1:
                return 409, {"error": "no_pending_approval" if not pending else "ambiguous_approval"}
            ok, reason = self.broker.decide(pending[0]["request_id"], pending[0]["generation"], "deny")
            if not ok:
                return 409, {"error": reason}
            return 200, {"command": "deny", "request_id": pending[0]["request_id"]}
        return 200, {"command": action}

    def look(self, window=None, image=True):
        """capture.look() for a /say that looks; a refusal is kept for the diagnostics.
        window: its look_window, None for the focus window. image False: window's text is asked for, not its image."""
        self.sync_privacy()
        if self.screen_paused():
            status, looked = 409, {"error": "paused", "reason": "paused", "status": "unavailable"}
        elif window is None:
            status, looked = self.capture.look()
        else:
            status, looked = self.capture.look(window_id=window["window_id"], mode="image" if image else "text", named=window)
            if image and looked.get("error") == "vision_off":
                text_status, text = self.capture.look(window_id=window["window_id"])
                if text_status == 202:
                    status, looked = text_status, text
        if status != 202:
            self._refused = {"request_id": None, "state": looked["status"],
                             "detail": looked.get("reason") or looked["error"], "at": time.time()}
        return status, looked

    def _ask_look(self, trace, window, image):
        """look() for a line, traced: (its request_id, None), or (None, why capture refused it)."""
        code, looked = self.look(window=window, image=image)
        if code == 202:
            wait = looked["request_id"]
            asked = self.capture.observation(wait)
            self._step(trace, "observation.requested", trace["observation"],
                       attrs={"request_id": wait, "mode": asked["mode"], "purpose": "current",
                              "window_id": asked["window_id"]})
            return wait, None
        # Capture gives a refused look no request_id; this one names it in the trace only.
        self._step(trace, "observation.settled", trace["observation"],
                   status=OBSERVED.get(looked["status"], "failed"), duration_ms=0,
                   attrs={"request_id": secrets.token_hex(6), "state": looked["status"]})
        return None, looked.get("reason") or looked["error"]

    def _controls_target(self, window):
        """desktop_observe's target of look_window, else of the focus window, else of the window of the latest
        attention beat; None when its process is unknown or capture refuses the window for privacy (readable)."""
        focus = self.capture.focus() or {}
        if window is None and not focus and self.attention is not None:
            run = self.attention.dwell()  # unlike focus(), also a window looked at for less than GAZE_MIN
            focus = run[2] if run is not None else {}
        if window is None or "pid" not in window and focus.get("window_id") == window["window_id"]:
            window = focus
        if not window.get("pid") or not window.get("window_id") or self.capture.readable(window["window_id"]):
            return None
        return {"pid": window["pid"], "window_id": window["window_id"]}

    def start_line(self, line_id, text, recheck=None, reason=None, source="proactive", material=None, gift=None,
                   conversation_id=None, resume_run_id=None, scripted=None, on_voiced=None):
        """A proactive line; unlike /say it cuts nothing, so callers check busy() first (see claim_line).
        It continues the trace its gate and judge decisions opened under line_id, if there is one.
        recheck: () -> bool, asked once before its first clause is voiced or its first text shown; False cancels the line.
        reason: why it is said, on each of its /feed line items. source "ritual" or "tap": a tap's line (see tap),
        which neither the gate nor /feedback counts. material: observed text for this line's live context only, never
        its text, which the trace keeps and history and the mouth's turns keep as _kept.
        conversation_id: the conversation its row and /feed items go to, not the active one.
        resume_run_id: the run its row follows; the UI then shows the row without its text (History.record).
        scripted: (card event, localized text) to deliver directly.
        on_voiced: () -> None, called once its first clause is voiced or, text-only, all its text is shown; a line
        that ends without it frees line_id in _reported_tasks, so a later tick claims it again.
        False, and no line, while closing, resetting or the user's play plays a dance."""
        with self._switch_lock:
            if self.closing or self.resetting or self.spatial.dancing():
                return False
            with self._feedback_lock:
                if source == "proactive":
                    self._proactive_lines.append(line_id)
            generation = self._new_turn()
            cancel = self._line_cancel = threading.Event()
            cancel.line_id = line_id
            with self._decision_lock:
                decided = self._decision_traces.pop(line_id, None)
            trace = self._open_trace(line_id, generation, source, text,
                                     *((decided["trace_id"], decided["last"]) if decided else ()), gift=gift)
            trace["conversation_id"] = conversation_id if conversation_id is not None else self._active_conversation()
            if resume_run_id is not None:
                trace["resume_run_id"] = resume_run_id
            self._live_lines.add(cancel)  # live from now, not from when its thread first runs (see claim_line)
            if not self._text_only(source):
                self.voice.wake()  # as a user turn: a stopped local engine warms while the line is written
            if scripted is not None:
                event, reply = scripted
                self._last_scripted[self.character, event] = reply
                threading.Thread(target=self._run_line, args=(line_id, text, cancel, generation),
                                 kwargs=dict(source=source, trace=trace, recheck=recheck, reason=reason, scripted=reply,
                                             on_voiced=on_voiced),
                                 daemon=True).start()
                return
        if material:
            self._line_material[cancel] = material
        if source in ("ritual", "tap") and self.tts_ensurer is not None and not self._text_only(source) \
                and self.voice.voiced():
            self.tts_ensurer.request()  # the character agent's turn runs before _run_line's own request
        if source == "proactive":
            self._glance(trace)
        threading.Thread(target=self._run_character_line,
            args=(line_id, text, cancel, generation, None, None, source, trace),
            kwargs={"recheck": recheck, "reason": reason, "on_voiced": on_voiced}, daemon=True).start()

    def _glance(self, trace):
        """A proactive line's glance at the focus window before she speaks: the Director's eyes and head, and
        FacingDecisions' face of her body toward it, for GLANCE_LEASE. trace["glance_over"](reason) ends it; the line's
        first token or its end calls it. None without a focus window in her window scene or without a body_state."""
        spatial, span = self.spatial, new_span_id()
        # capture is None without screen awareness and screen reading
        window_id = ((self.capture.focus() if self.capture is not None else None) or {}).get("window_id")
        scene, places = spatial.window_scene.last, spatial.body_state.places
        window = next((w for w in scene["windows"] if w["window_id"] == window_id), None) if scene else None
        reason = "no_window" if window_id is None else "not_in_scene" if window is None \
            else "no_body_state" if places is None else None
        yaw = None
        if reason is None:
            yaw = glance_yaw(scene["body"], window["frame"], places["walk"])
            self.facing_decisions.glance(yaw)
            s = spatial.observe()
            with spatial._lock:
                reason = "proactive" if spatial.director.glance(s, spatial.clock(), window_id) else "level"
            if reason == "level":
                self.facing_decisions.glance_over()
        self._step(trace, "glance", span, attrs={"phase": "start" if reason == "proactive" else "skipped",
                                                 "window_id": window_id, "yaw": yaw, "reason": reason})
        if reason != "proactive":
            return

        def over(why):
            self.facing_decisions.glance_over()
            s = spatial.observe()
            with spatial._lock:
                spatial.director.glance_over(s)
            self._step(trace, "glance", span, attrs={"phase": "over", "window_id": window_id, "yaw": 0, "reason": why})
        trace["glance_over"] = over

    def claim_line(self, line_id, text, recheck=None, reason=None, material=None, conversation_id=None,
                   resume_run_id=None, on_voiced=None, scripted=None):
        """start_line on an idle mouth as one step: False when a line or speech is in progress.
        scripted: start_line's, which needs no character line lane."""
        lane = self._line_lane()
        with self._slot_lock, self._switch_lock:
            if self.resetting or self.switch is not None or self.live.active() or self.busy() or self._live_lines:
                return False
            if scripted is None and lane is None:
                if reason and reason.get("code") == "back":
                    scripted = self._scripted_line("greeting_back")
                if scripted is None:
                    return False
            return self.start_line(line_id, text, recheck, reason, material=material, conversation_id=conversation_id,
                                   resume_run_id=resume_run_id, scripted=scripted, on_voiced=on_voiced) is not False

    def _run_character_line(self, line_id, text, cancel, generation, wait=None, refused=None, source="text", trace=None,
                            remember=True, scope_id=None, expected_outputs=None, resume_run_id=None,
                            recheck=None, reason=None, side=False, on_voiced=None, read_url=None, controls=None,
                            image_later=None):
        """The harness runs outside the delivery lock; only its completed reply enters the speech pipeline.
        side: a side line (see say), whose cancel is in _side_lines until this returns.
        controls: the desktop_observe target of the window the line looks at; a snapshot of it with enough lines
        stands in for the look, and its lines can be pointed at. image_later: (look_window,) of the look's picture,
        asked for only when that snapshot is missing."""
        started = time.monotonic()
        traced = TURN_TRACE.set(trace["trace_id"])
        trace["agent_line"] = True
        trace["run_id"] = None if side else line_id  # a side session answers read-only, outside the foreground run
        privacy_ready = False
        try:
            if source in ("text", "voice"):
                self._record(trace, source, text, "", "failed", time.time(), begin=True)
            _, epoch = self.sync_privacy()
            self._line_consent[cancel] = epoch
            privacy_ready = True
            if recheck is not None and not recheck():
                cancel.set()
                return
            looked = time.monotonic()
            if not self._stale(cancel, generation):
                if motion_service_available(self):  # its text encoder loads while the model writes the reply
                    self.motion.warm(effective(self)["motion"]["driver"])
                if controls is not None and plugins.on("screen_reading"):
                    read, trace["controls_read"] = self.guide.observe(controls)
                    if read is not None and self._stale(cancel, generation):
                        LOG.info("guide snapshot dropped: the turn went stale")
                        trace["controls_read"] = {"reason": "stale"}
                    elif read is not None and "look_window" not in trace and self.screen_paused():
                        LOG.info("guide snapshot dropped: she is hidden or observation is paused")
                        trace["controls_read"] = {"reason": "paused"}
                    elif read is not None:
                        trace["snapshot_id"], trace["controls"] = read
                        refused = None
                        if wait is not None:
                            # The line waits for neither the window's text nor its image; as their withdrawn request, the
                            # context lets no older view stand in.
                            self.capture.cancel(wait, "controls_read")
                            self._step(trace, "observation.settled", trace["observation"], status="cancelled",
                                       attrs={"request_id": wait, "state": "cancelled"}, duration_ms=ms_since(looked))
            if image_later is not None and "controls" not in trace:
                with self._turn_lock:  # a stop comes before the picture is asked for, or finds it in self._look
                    if not self._stale(cancel, generation):
                        wait, refused = self._ask_look(trace, image_later[0], True)
                        if wait is not None:
                            self._looks.add(wait)  # a stop withdraws it also when self._look is another line's
                            if self._look is None:  # a stop now withdraws it (cancel_turn)
                                self._look = wait
            if wait is not None and "controls" not in trace:
                wait = self._await_look(wait, cancel, generation, cancel.wait)
                seen = self.capture.result(wait)
                if seen == "pending":
                    seen = "cancelled" if self._stale(cancel, generation) else "expired"
                seen = seen if seen in OBSERVATION_STATES else "failed"
                self._step(trace, "observation.settled", trace["observation"], status=OBSERVED.get(seen, "failed"),
                           attrs={"request_id": wait, "state": seen}, duration_ms=ms_since(looked))
            if self.closing or self._stale(cancel, generation):
                # Shutting down or already cancelled: _run_line ends the line cancelled without starting prepare.
                self._run_line(line_id, text, cancel, generation, source, trace, reason=reason, on_voiced=on_voiced)
                return
            if not side and remember and source in ("text", "voice") and self.character_agent.memory_pipeline \
                    and not self._stale(cancel, generation) and not self.resetting:
                # A name asked for here is the one this reply already uses.
                self.character_agent.memory_pipeline.heard(text, line_id)
            prepare = lambda: self.character_agent.prepare(line_id, text, cancel, generation, source, trace,
                scope_id=scope_id, expected_outputs=expected_outputs, wait=wait, refused=refused,
                resume_run_id=resume_run_id, side=side, look_wait_ms=ms_since(looked), read_url=read_url)
            prepared, worker = self._prepare_streamed(prepare, line_id, text, cancel, source, trace, reason)
            try:
                trace['final_item_id'] = prepared.final_item_id
                trace['guide_actions'] = list(getattr(prepared, 'guide_actions', None) or ())
                speech = self.speech
                if side and speech is not None:
                    deadline = time.monotonic() + SIDE_SPEECH_WAIT
                    step = LOOK_POLL_MIN
                    while speech.busy() and not self._stale(cancel, generation):
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            break
                        cancel.wait(min(step, remaining))
                        step = min(step * 2, LOOK_POLL_MAX)
                self._run_line(line_id, text, cancel, generation, source, trace,
                               prepared=prepared, recheck=recheck, reason=reason, on_voiced=on_voiced)
            except Exception:
                cancel.set()
                raise
            finally:
                if worker is not None:
                    worker.join()
            # The foreground session's projection is its own; a side reply does not move it.
            if not side and not self._stale(cancel, generation):
                with self._mouth_lock:
                    self.character_agent.delivered(self.mouth.history, line_id)
        except Exception as error:
            code, trace["line_message"] = failure(error)
            trace["line_state"], trace["line_error"] = "failed", code
            trace['final_item_id'] = None
            trace['guide_actions'] = []
            self._record(trace, source, text, "", "failed", time.time())
            self._line(trace, "", [], [], cancel, generation, source, final=True, error=code, privacy_failed=not privacy_ready)
        finally:
            try:
                over = trace.pop("glance_over", None)
                if over is not None:
                    over("line_ended")
                state = trace.get("line_state") or ("cancelled" if cancel.is_set() else "failed")
                if state == "completed" and trace.get("waiting_user"):
                    state = "waiting_user"
                self._settle_line_trace(trace, state, started, trace.get("line_error"), trace.get("outcome"),
                                        trace.get("line_message"))
                trace["done"] = True
                self._unvoiced(trace, line_id, on_voiced)
            finally:
                self._live_lines.discard(cancel)
                self._line_consent.pop(cancel, None)
                if not privacy_ready:
                    self._line_material.pop(cancel, None)
                    self._context_cut.discard(cancel)
                    self._user_cut.discard(cancel)
                if side:
                    self._line_context.pop(cancel, None)
                    self._side_lines.discard(cancel)
                TURN_TRACE.reset(traced)

    def _settle_line_trace(self, trace, state, started, error=None, outcome=None, message=None):
        try:
            self._turn_settled(trace, state, started, error, outcome, message, trace.get("line_detail"))
        except sqlite3.Error as exc:
            LOG.error("turn settlement trace failed: %s", type(exc).__name__)

    def _unvoiced(self, trace, line_id, on_voiced):
        """A line given on_voiced that ended without calling it frees its claim (see start_line)."""
        if on_voiced is not None and not trace.get("voiced"):
            with self._announce_lock:
                self._reported_tasks.discard(line_id)
                self._reports_marker = None  # the next tick reports it again
                self._reports_retry_at = 0.0

    def _prepare_streamed(self, prepare, line_id, text, cancel, source, trace, reason):
        """prepare() on a thread of its own: (its reply, None) when it ends before its run's final answer begins,
        else (a StreamedReply of that answer, the thread), so the line starts with the answer's first text."""
        from character_agent.presentation import StreamedReply
        streamed = cancel.answer = StreamedReply(self.mouth)

        def settled():
            trace['final_item_id'] = streamed.final_item_id
            trace['guide_actions'] = list(getattr(streamed, 'guide_actions', None) or ())
            if not streamed.memory_changed:  # those changes take their lines back after this line, as before it
                self._use_facts(trace, cancel, streamed, self._fact_query(text, source, reason), source)
        streamed.settled = settled

        def run():
            try:
                streamed.prepared(prepare())
            except Exception as error:
                streamed.prepared(failure=error)
        worker = threading.Thread(target=contextvars.copy_context().run, args=(run,), daemon=True)
        worker.start()
        if streamed.begun():
            return streamed, worker
        worker.join()
        if streamed.failure is not None:
            raise streamed.failure
        return streamed.reply, None

    def _await_look(self, wait, cancel, generation, pause):
        """Holds a line until its look settles, the line goes stale or LOOK_WAIT passes; returns the request_id
        waited for last. A look_window text read that found no text asks once for that window's image in the same wait."""
        deadline = time.monotonic() + LOOK_WAIT
        while True:
            step = LOOK_POLL_MIN
            stale = self._stale(cancel, generation)
            while not stale:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or self.capture.result(wait) != "pending":
                    break
                pause(min(step, remaining))
                step = min(step * 2, LOOK_POLL_MAX)
                stale = self._stale(cancel, generation)
            if stale or time.monotonic() >= deadline:
                return wait
            seen = self.capture.observation(wait)
            if self._stale(cancel, generation) or time.monotonic() >= deadline or seen is None \
                    or seen["mode"] != "text" or seen["reason"] not in ("ax_empty", "ax_unavailable"):
                return wait
            status, looked = self.capture.look(window_id=seen["window_id"], mode="image")
            if status != 202:
                return wait
            previous = wait
            wait = looked["request_id"]
            if self._look == previous:
                self._look = wait

    def _context_assembled(self, trace, used, lore):
        """context.assembled, before the model call: used as context(..., used) fills it, lore as pick_lore returns."""
        at = wall()
        items = [{"type": kind, "observation_id": seen_id, "at": at} for kind, seen_id in used]
        items += [{"type": "lore", "observation_id": e["id"], "at": at, "reason": e["reason"]} for e in lore]
        if "controls_read" in trace:  # the window's control snapshot, or why the line has none
            items.append({"type": "controls", "observation_id": trace.get("snapshot_id"), "at": at,
                          **trace["controls_read"]})
        self._assembled = (time.time(), items)
        self._step(trace, "context.assembled", new_span_id(), attrs={"items": items})

    def _run_line(self, line_id, text, cancel, generation, source, trace, recheck=None, reason=None, prepared=None,
                  scripted=None, on_voiced=None):
        """A newer turn_generation cancels the line as its cancel event does. source: the history row's source.
        trace: this turn's trace from _open_trace. recheck, reason: see start_line.
        prepared: the character agent's reply the line streams.
        scripted: plain text from the card, ready to deliver without agent context or a model. on_voiced: see start_line."""
        started_at = time.time()
        started = time.monotonic()
        traced = TURN_TRACE.set(trace["trace_id"])
        state = "failed"  # until the line settles
        error = None
        shown = None  # once a text-only line's text_line started went out: the hold_ms its ended carries
        with self._mouth_cv:  # one line delivers at a time: its fact record, utterance and text_line are its own
            self._mouth_cv.wait_for(lambda: self._streaming_lines == 0)
            self._streaming_lines += 1
        try:
            with self._mouth_lock:
                self._apply_window_ops()
                if scripted is not None and recheck is not None and not recheck():
                    cancel.set()
                if self._stale(cancel, generation):  # stopped while waiting: no paid model call
                    state = "cancelled"
                    self._record(trace, source, text, "", state, started_at)
                    self._line(trace, "", [], [], cancel, generation, source, final=True, reason=reason)
                    self._cancel_acked(trace)
                    return
                mouth = prepared
                past = getattr(mouth, "history", [])
                earlier = [turn[0] for turn in past]
            markers, error, spoken, raw, intents = MarkerStream(), None, [], [], []
            said, utterance = [], None  # clauses cut from the reply; the utterance voicing them, once begun
            relay = None  # the speech relay the utterance began on: a voice rebuilt meanwhile replaces self.speech
            marks = []  # (offset in the spoken text, intent) of each marker, in order
            felt = []  # (offset in the spoken text, emotion) of each emotion marker, in order
            last_clause = None  # (speech_id, whether it got a clause_intent) of the latest clause voiced
            changed = False  # a fact this line was made from changed before one of its clauses was voiced
            shown_intent = False  # this line's one shown-only clause_intent went out
            shown_none = False  # that one was emotion-only 'none': an intent marker arriving later still goes out
            asked = False  # the line asked its delivery check
            framed = 0  # count of element markers a text-only line already framed
            performed = 0  # count of motion markers already dispatched
            policy = "clause_end" if source == "proactive" else "immediate"
            language = (self.reply_language_now() if self.character_agent else self.reply_language_code()) \
                or getattr(self.speech, "language", None)
            provider = self.speech.engine.provider if self.speech is not None else None
            # Inline sounds reach the voice only where it makes them and the user keeps them on (config.json, read
            # each line); the user reads none of them anywhere.
            splitter = ClauseSplitter(language if language in MIN_CLAUSE else "zh",
                                      ENGINE_INFO[provider].clauses if provider else "gsv",
                                      provider in ("breeze_cpp", "breeze_api")
                                      and saved_switch(self.privacy_config, "voice_inline_sounds"))
            shown_text = Unsounded()

            def memory_cut():
                """A fact this line was made from changed: the turn ends as on DELETE /memory/facts/<id>."""
                if cancel is self._line_cancel:
                    self.cancel_turn("memory_changed", generation)  # stale, and so a no-op, once a newer turn began
                cancel.set()

            def cue(start, end):
                """(intent, emotion) of the clause spanning [start, end) of the spoken text: its first intent marker,
                else the reply's latest intent when an emotion marker falls in it (None: the clause sends none), and
                the reply's latest emotion marker before its end, else None."""
                intent = next((intent for at, intent in marks if start <= at < end), None)
                if intent is None and any(start <= at < end for at, _ in felt):
                    intent = next((intent for at, intent in reversed(marks) if at < end), "none")
                return intent, next((emotion for at, emotion in reversed(felt) if at < end), None)

            def voice(clauses, last=False):
                """Each clause goes to TTS at once, as the next of the line's utterance, then its cue as its
                clause_intent. last: the reply's final clauses."""
                nonlocal utterance, relay, last_clause, changed
                end = said[-1].end if said else 0
                said.extend(clauses)
                if last and not clauses and last_clause is not None and not last_clause[1] \
                        and not self._stale(cancel, generation):
                    # A sentence end voices its clause at once, before a marker written after it arrives.
                    intent, emotion = cue(end, float("inf"))
                    if intent is not None:
                        self._clause_intent(line_id, intent, emotion, generation, trace["trace_id"],
                                            relay.clause_ref(last_clause[0]))
                for n, clause in enumerate(clauses):
                    start, end = end, clause.end  # marks are offsets in the shown text, code and all
                    if last and n == len(clauses) - 1:
                        end = float("inf")  # a marker after the last character belongs to the last clause
                    if self.speech is None or relay is not None and relay is not self.speech or trace.get("held") \
                            or self._text_only(source) or self._stale(cancel, generation):
                        return  # a voice replaced mid-line leaves the rest of it text only
                    if self._facts_changed(line_id):
                        changed = True
                        memory_cut()  # stale from here, as after a failed delivery check
                        return
                    if utterance is None:
                        if recheck is not None and not asked and not recheck():
                            cancel.set()  # stale from here: nothing voiced, the row and /feed end cancelled
                            return
                        if source == "proactive":
                            self._proactive_voiced(line_id, unsounded("".join(spoken)).strip(), reason)
                        if on_voiced is not None:
                            trace["voiced"] = True
                            on_voiced()
                        if self.state is not None:
                            self.state.on_event("line")  # she voices it from here
                        relay = self.speech
                        utterance = self._begin_utterance(line_id, generation, trace["trace_id"], policy)
                        trace["utterance_id"] = utterance  # the line's feed events carry it from the next one
                    intent, emotion = cue(start, end)
                    speech_id = relay.add_clause(utterance, clause, emotion=emotion)
                    if speech_id is not None:
                        pointed = [element for at, element in markers.elements if start <= at < end]
                        # framed once the clause reaches the user
                        if pointed and trace.get("snapshot_id") and ("look_window" in trace or not self.screen_paused()):
                            self.guide.cue(speech_id, trace["snapshot_id"], pointed, cancel)
                        self._speech_requested(trace, speech_id, line_id, clause)  # after the cue: see its failure
                        last_clause = (speech_id, intent is not None)
                        if intent is not None:
                            self._clause_intent(line_id, intent, emotion, generation, trace["trace_id"],
                                                relay.clause_ref(speech_id))

            def shown_cue(last):
                """(intent, emotion) of a text-only line's one clause_intent: its first intent marker (or 'none' when
                the line has emotion markers only), with the latest emotion marker before the end of the clause it is
                in; None while that clause is still coming."""
                at, intent = marks[0] if marks else ((float("inf"), intents[0]) if intents else (felt[0][0], "none"))
                end = next((clause.end for clause in said if clause.end > at), float("inf") if last else None)
                return None if end is None else (intent, next((emotion for o, emotion in reversed(felt) if o < end), None))

            def delivered(text):
                """False once the line fails its delivery check, asked once before its first visible text goes out;
                the line is stale from then: nothing shown or voiced, the row and /feed end cancelled."""
                nonlocal asked
                if asked or recheck is None or not text.strip() or utterance is not None:
                    return True
                asked = True
                if recheck():
                    return True
                cancel.set()
                return False

            def show(text):
                """A line shown only as text: text_line started at its first visible text, then its shown_cue as its
                clause_intent, so the host's body talks with the words; each line it points at framed as it shows."""
                nonlocal shown, shown_intent, shown_none, framed
                if utterance is not None or not (self.speech is None or trace.get("held") or self._text_only(source)) \
                        or self._stale(cancel, generation) or not delivered(text):
                    return
                if shown is None and text.strip():
                    shown = 0
                    self._text_line(line_id, generation, trace["trace_id"])
                if shown is not None and trace.get("snapshot_id"):
                    if "look_window" in trace or not self.screen_paused():
                        for _, element in markers.elements[framed:]:
                            self.guide.show(trace["snapshot_id"], element)
                    framed = len(markers.elements)
                cued = shown_cue(False) if shown is not None and (intents or felt) \
                    and (not shown_intent or shown_none and intents) else None
                if cued is not None:
                    shown_intent, shown_none = True, not intents
                    self._clause_intent(line_id, *cued, generation, trace["trace_id"], None)

            _, consent_epoch = self.sync_privacy()
            self._line_consent[cancel] = consent_epoch
            if scripted is None:
                self._line_material.pop(cancel, None)
                mouth.dispatch_allowed = lambda: not self._stale(cancel, generation)
                mouth.history_text = _kept(source, text)
                mouth.history_lock = self._mouth_lock
            with self._write_lock:
                # The character agent's preparation already recorded what its context used for this line.
                prepared_line, prepared_kinds = self._line_context.get(cancel, (None, set()))
                if cancel not in self._side_lines:  # a main line's context replaces the last main line's
                    for key in [key for key in tuple(self._line_context) if key not in self._side_lines]:
                        self._line_context.pop(key, None)
                self._line_context[cancel] = (line_id, prepared_kinds if prepared_line == line_id else set())
            # Until the voice's engine can run (its base model is downloading) the line is shown only.
            trace["held"] = self.speech is not None and not self._text_only(source) and not self.voice.voiced()
            if self.tts_ensurer is not None and not self._text_only(source) and not trace["held"]:
                self.tts_ensurer.request()  # a cold TTS starts while the model writes the line
            if scripted is None:
                from character_agent.presentation import StreamedReply
                if isinstance(mouth, StreamedReply):
                    with self._write_lock:
                        self._turn_facts = None  # settled() fills this once the run finishes
                else:
                    self._use_facts(trace, cancel, mouth, self._fact_query(text, source, reason), source)
                stream = mouth.stream(text, "")
            else:
                stream = (scripted,)
            progressed = self.clock()
            try:
                if self._stale(cancel, generation):
                    cancel.set()
                    stream = iter(())
                for delta in stream:
                    if self._stale(cancel, generation):
                        break
                    raw.append(delta)
                    piece, at, at_felt = _marked(markers, delta) if scripted is None else ((delta, [], [], []), [], [])
                    seen = shown_text.feed(piece[0])
                    if not delivered(seen):
                        break
                    if len(markers.motions) > performed:
                        motion = self.motion  # None: no performer, the marker is dropped
                        driver = None if motion is None else effective(self)["motion"]["driver"]
                        if driver in ("generated", "game"):
                            play = motion.start if driver == "generated" and motion_service_available(self) else motion.gesture
                            for parts in markers.motions[performed:]:
                                play(parts, generation, trace["trace_id"], trace["remember"], source in ("text", "voice"))
                        performed = len(markers.motions)
                    marks += [(sum(map(len, spoken)) + offset, intent) for offset, intent in at]
                    felt += [(sum(map(len, spoken)) + offset, emotion) for offset, emotion in at_felt]
                    spoken.append(piece[0])
                    intents += piece[1]
                    self._line(trace, seen, *piece[1:3], cancel, generation, source, reason=reason)
                    clauses = splitter.feed(piece[0], at_felt)
                    voice(clauses)  # first: show's cue reads the clauses it cut
                    show(seen)
                    # the history row takes the reply once per clause, or PROGRESS_GAP after its last write; not per delta
                    if clauses or self.clock() - progressed >= PROGRESS_GAP:
                        progressed = self.clock()
                        self._record_progress(trace, unsounded("".join(spoken)).strip(), "".join(raw))
            except Exception as e:  # the line ends either way; the error name goes to the client
                error = str(e) if isinstance(e, ModelError) else getattr(e, "code", None) or type(e).__name__
                trace["line_detail"] = (getattr(e, "failure", None) or {}).get("detail") or getattr(e, "detail", None)
            finally:
                close = getattr(stream, "close", None)
                if close is not None:
                    close()
            tail = markers.close()
            spoken.append(tail[0])
            intents += tail[1]
            words = unsounded("".join(spoken)).strip()
            state = "cancelled" if self._stale(cancel, generation) else "failed" if error else "completed"
            if state == "cancelled":
                error = None  # closing an interrupted HTTP stream is cancellation, not provider failure
            turn = self._turn_facts if self._turn_facts and self._turn_facts["line_id"] == line_id else None
            if changed or state == "completed" and self._facts_changed(line_id):
                if not changed:
                    memory_cut()
                state, error = "cancelled", "memory_changed"
            if not error and not self._stale(cancel, generation):
                voice(splitter.feed(tail[0]) + splitter.close(), last=True)
                if self._stale(cancel, generation):  # the delivery check or a cancel stopped its last clauses
                    state = "cancelled"
                    if changed:
                        error = "memory_changed"
            with self._mouth_lock:
                past = getattr(mouth, "history", [])
                reply_turn = getattr(mouth, "turn", None)  # the turn its stream put in the window; a scripted line has none
                added = reply_turn if any(t is reply_turn for t in past) else None
                if added is not None and (not self._current(trace) or state == "cancelled" or line_id in self._erased):
                    past[:] = [t for t in past if t is not added]
                    added = None
                elif turn is not None and state == "completed" and added is not None:
                    turn["entry"] = added  # a finished stream has just appended this turn
            if utterance is not None:
                relay.end_utterance(utterance)
                if error == "memory_changed":
                    relay.cancel_utterance(utterance, immediate=True)
            if state == "cancelled" and cancel in self._context_cut:
                error = "context_cleared"
            user_cut = state == "cancelled" and not error and cancel in self._user_cut
            cut = user_cut and utterance is not None \
                and self.speech_readers  # receipts are the record only while a renderer reads the speech stream
            # what was heard of a line the user cut; with no speech record, what was shown of it
            kept = self._heard.get(line_id) if cut else words if user_cut else None
            if cut and kept is None \
                    and not any(clause["played"] in PLAYING for clause in relay.utterance(utterance)):
                kept = relay.heard_utterance(utterance)  # each clause ended: no receipt settles it
            if kept:
                state = "interrupted"
            # Over the words the page keeps (a cut line's too, which a receipt may still keep): deleting a fact
            # takes back every row that shows it.
            if turn is not None and self.memory is not None and (state in ("completed", "interrupted") or user_cut):
                self.memory.record_uses([(fact_id, version) for fact_id, version in turn["facts"]
                                         if turn["texts"].get(fact_id)
                                         and mentions(words, turn["texts"][fact_id])],
                                        line_id, "mentioned")
            # The page keeps every word it was shown; her model reads only what was heard (raw_reply).
            self._record(trace, source, text, words, state, started_at, kept or "".join(raw))
            for dropped in markers.dropped:
                self._step(trace, "marker.dropped", new_span_id(), attrs=dropped)
            self._step(trace, "line.parsed", new_span_id(), texts={"text": words},
                       attrs={"line_id": line_id, "intents": intents, "target": None,
                              "first_sentence_only": False})
            if state == "completed":
                show(words)  # text or a marker only the tail held back
                agent = self.character_agent
                reply_language = None if agent is None else agent.settings.snapshot()["reply_language"]
                if reply_language in SUPPORTED:  # only a language the user picked is checked
                    self.language_lines += 1
                    self.language_mismatched += mismatch(reply_language, words)
            if utterance is None and (intents or felt) and state == "completed" \
                    and (not shown_intent or shown_none and intents) and not self._stale(cancel, generation):
                self._clause_intent(line_id, *shown_cue(True), generation, trace["trace_id"], None)  # shown only
            self._line(trace, shown_text.feed(tail[0]) + shown_text.close(), *tail[1:3], cancel, generation, source,
                       final=True, error=error, reason=reason)
            if trace.get("snapshot_id"):
                if state == "completed":
                    self.guide.settle(cancel)
                else:
                    self.guide.clear(state, cancel)
            if shown is not None and state == "completed":
                shown = min(TEXT_HOLD_MAX_MS, TEXT_HOLD_MS * len(words))
            if utterance is None and words and not error and not self._stale(cancel, generation):
                if source == "proactive":
                    self._proactive_voiced(line_id, words, reason)  # a line nobody hears counts once it is all shown
                if on_voiced is not None:
                    trace["voiced"] = True
                    on_voiced()
                if self.state is not None:
                    self.state.on_event("line")
            if source == "proactive" and utterance is not None and words:
                self._log_proactive_line(line_id, words, reason)
            if self._stale(cancel, generation):
                self._cancel_acked(trace)
                if cut or kept:
                    with self._write_lock:
                        if self._current(trace) and line_id not in self._erased:
                            user = {"role": "user", "content": _kept(source, text)}
                            if kept:
                                self._keep_turn(line_id, user, earlier, kept)
                                if self.history is not None and trace["remember"]:
                                    try:  # a receipt that heard nothing, before the one that kept this, retracted its row
                                        self.history.interrupt(line_id, kept, cut=True)
                                    except sqlite3.Error:
                                        LOG.exception("history_write_failed")
                            else:
                                self._cut_lines[line_id] = (user, earlier, self._line_facts(line_id), trace.get("conversation_id"))
                                while len(self._cut_lines) > LINE_ENTRIES:
                                    self._cut_lines.popitem(last=False)
                    if not kept:  # an end receipt that came before the line was in _cut_lines
                        self._dropped((line_id, utterance, None))
            elif not error and added is not None:  # a finished stream has just appended this turn
                with self._write_lock:
                    if self._current(trace):
                        self._line_entries[line_id] = added
                        while len(self._line_entries) > LINE_ENTRIES:
                            self._line_entries.popitem(last=False)
            with self._mouth_lock:
                if line_id in self._heard:  # cut before its row and window turn existed
                    self._settle(line_id, self._heard[line_id])
                self._apply_window_ops()
        finally:
            try:
                try:
                    trace["line_state"], trace["line_error"] = state, error
                    if not trace.get("agent_line"):
                        self._settle_line_trace(trace, state, started, error)
                    if shown is not None:  # a started text_line ends even when its line went stale
                        self._text_line(line_id, generation, trace["trace_id"], shown)
                    self._window_changed()  # a receipt queued after the last apply, or on a path that never applied
                finally:
                    with self._mouth_cv:
                        self._streaming_lines -= 1
                        self._mouth_cv.notify_all()
                if source == "ritual" and self.rituals is not None:
                    try:  # while still live: a tap after it sees what it changed
                        self.rituals.settled(line_id, state)
                    except sqlite3.Error as e:
                        LOG.error("ritual settle failed: %s", type(e).__name__)
                trace["done"] = True
                if not trace.get("agent_line"):
                    self._unvoiced(trace, line_id, on_voiced)
            finally:
                if not trace.get("agent_line"):  # character lines stay live through _run_character_line's settlement
                    self._live_lines.discard(cancel)
                self._line_consent.pop(cancel, None)
                self._line_material.pop(cancel, None)  # a line that ended before its context was assembled
                self._context_cut.discard(cancel)
                self._user_cut.discard(cancel)
                TURN_TRACE.reset(traced)

    def _record(self, trace, source, text, reply, state, started_at, raw_reply=None, begin=False):
        """begin: the row a user's turn gets as it starts, failed until the turn's own _record ends it, so agentd
        ending first leaves the user's words and the reply _record_progress wrote."""
        if self.history is None or not trace["remember"]:
            return
        with self._write_lock:
            if not self._current(trace):
                return
            try:
                character = trace["character_id"]
                revision = self.characters.revision(character)
                if "history_event" in trace:
                    self.history.finish(trace.pop("history_event"), persona_revision=revision, reply=reply,
                                        state=state, raw_reply=raw_reply)
                else:
                    event_id = self.history.record(
                        turn_id=trace["turn_id"], source=source, character_id=character, persona_revision=revision,
                        user_text=_kept(source, text), reply=reply, state=state, started_at=started_at,
                        raw_reply=raw_reply, conversation_id=trace.get("conversation_id"),
                        resume_run_id=trace.get("resume_run_id"), unfinished=begin)
                    if begin:
                        trace["history_event"] = event_id
                if trace["turn_id"] in self._erased:  # a memory change took the line back before its row existed
                    self.history.retract(trace["turn_id"], blank=self._erased[trace["turn_id"]])
            except sqlite3.Error:
                LOG.exception("history_write_failed")  # a lost row must not end the line

    def _record_progress(self, trace, reply, raw_reply):
        """The reply so far onto the row _record began, while the turn is still current."""
        if "history_event" not in trace:
            return
        with self._write_lock:
            if not self._current(trace):
                return
            try:
                self.history.progress(trace["history_event"], reply, raw_reply)
            except sqlite3.Error:
                LOG.exception("history_write_failed")

    def _stale(self, cancel, generation):
        if self.closing:
            return True
        if cancel in self._line_consent and self._line_consent[cancel] != self.consent.snapshot()[1]:
            self.sync_privacy()  # a revocation applies now and cuts each live line as context_cleared
            return True
        return cancel.is_set() or self.turn_generation != generation

    def _line(self, trace, text, intents, points, cancel, generation, source, final=False, error=None,
              reason=None, *, privacy_failed=False):
        if text or intents or points or final:
            # A failed admission can finish with an empty error frame while revocation still fails.
            empty_failure = privacy_failed and final and error is not None and not (text or intents or points)
            # Applying revocation may emit cancellation traces, which also take _write_lock.
            stale = self.closing if empty_failure else self._stale(cancel, generation)
            with self._write_lock:
                if trace["reset"] != self.reset_generation:
                    return
                run_id = trace.get("run_id")
                self.feed.publish("line", {"line_id": trace["turn_id"], "text_delta": text, "intents": intents,
                                           "points": points, "final": final,
                                           "speak": self.speech is not None and not trace.get("held") and not self._text_only(source),
                                           "utterance_id": trace.get("utterance_id"),
                                           "cancelled": stale or cancel.is_set() or self.turn_generation != generation, "error": error,
                                           **({"detail": trace["line_detail"]} if error and trace.get("line_detail") else {}),
                                           "generation": generation, "reason": reason,
                                           "remembered": bool(trace["remember"] and self.history is not None),
                                           "run_id": run_id,
                                           **(trace.get("model_route", {}) if final else {}),
                                           "lane": "agent" if run_id else "side" if cancel in self._side_lines else "character",
                                           "conversation_id": trace["conversation_id"],
                                           **({'final_item_id': trace['final_item_id']} if final and 'final_item_id' in trace else {}),
                                           **({'guide_actions': trace['guide_actions']} if final and trace.get('guide_actions') else {})})
