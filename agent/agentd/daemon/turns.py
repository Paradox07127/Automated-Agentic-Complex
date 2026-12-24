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
from character.moment import RESULT
from brain.parser import parse_command
from brain.request_bounds import about_screen
from character_agent.harness.transport import failure_detail
from daemon.constants import LINE_ENTRIES, MAX_MESSAGE
from observation.facing_decisions import glance_yaw
from observation.privacy import saved_switch
from personal.memory import mentions
from voice.speech import PLAYING
from voice.voice_provider import ENGINE_INFO
from sessions.registry import remember
from traces.trace_format import OBSERVATION_STATES
from traces.trace_store import TURN_TRACE, new_span_id
from infra.localtime import ms_since, wall
from infra.secrets import ModelError

LOG = logging.getLogger(__name__)
LOOK_WAIT = 20.0  # seconds a 「看一下」 line waits for the image description before answering anyway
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


def _kept(source, text):
    return text if source in ("text", "voice") else recorded(text)


class TurnsMixin:
    language_lines = language_mismatched = 0

    def _line_lane(self):
        return self.character_agent is not None and \
            self.character_agent.engine.public(wait=False)["routes"]["chat"]["ready"]

    def _active_conversation(self):
        """A store error must not refuse the line."""
        try:
            return self.history.conversations.active
        except sqlite3.Error:
            LOG.exception("active_conversation_read_failed")
            return None

    def say(self, text, source="text", remember=True, look=False, voice_timing=None, scope_id=None,
            expected_outputs=None, resume_run_id=None, surface=None, quote=None, reply_to=None, look_window=None,
            conversation_id=None, ready_chat=None, read_url=None, plugin=None, question=None):
        """voice_timing is in Unix ms. read_url: the page whose site this turn's web_fetch reads without asking.
        question: the id of her question that text answers, which the caller claimed."""
        if self.closing:
            return 503, {"error": "shutting_down"}
        command = None if resume_run_id or reply_to and reply_to["kind"] == "turn" else parse_command(text, names=self.characters.names())
        if command is not None:
            if command["action"] == "deny" and not self.broker.pending():
                command = None
            elif command["action"] == "stop" and not (self.busy() or self._live_lines):
                command = None
        if not plugins.on("screen_reading") and (look or look_window):
            return 409, {"error": "plugin_off", "plugin": "screen_reading"}
        if not plugins.on("personal_agent") and (scope_id or expected_outputs or resume_run_id):
            return 409, {"error": "plugin_off", "plugin": "personal_agent"}
        if command is None:
            if self.mouth is None:
                return (409, {"error": "no_character"}) if self.no_character else (503, {"error": "no_llm"})
            engine = self.character_agent.engine
            chat = ready_chat or engine.public()["routes"]["chat"]
            if chat["error"] in ("native_login_required", "product_login_checking") and not ready_chat:
                engine.check_login(wait=True)  # the user may have signed in in a terminal since the last check
                chat = engine.public()["routes"]["chat"]
            if not chat["ready"]:
                return 503, {"error": chat["error"], "runtime": chat["backend"]}
        if conversation_id and conversation_id != self.history.conversations.active:
            return 409, {"error": "conversation_not_active"}
        self._user_took_over()
        self.guide.clear("user_spoke")
        if self.proactive is not None:
            self.proactive.said(reply_to)
        if plugins.on("light_ai"):
            self.proactive_log.said(text, reply_to, self.clock())
        if self.state is not None:
            self.state.on_event("user_spoke")  # that she was spoken to, never what was said
        if command is None:
            scope_warning = None
            explicit_scope = scope_id is not None or resume_run_id is not None
            scope_id = (scope_id or self.character_agent.asked_scope() or self.character_agent.settings.snapshot().get("scope_id")) \
                if remember and plugins.on("personal_agent") else None
            with self._switch_lock:
                if self._switching:  # the new character answers, in her own conversation
                    stops = self._stops
                    self._switched.wait_for(lambda: not self._switching)
                    if self._stops != stops:
                        return 409, {"error": "cancelled"}
                    conversation_id = None
                if self.closing:
                    return 503, {"error": "shutting_down"}
                if conversation_id and conversation_id != self.history.conversations.active:
                    return 409, {"error": "conversation_not_active"}
                side = resume_run_id is None and expected_outputs is None and self.character_agent.busy()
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
                words = text
                with self._turn_lock:  # a cancel of the old generation cannot cut the new line
                    if side:
                        generation, cancel = self.turn_generation, threading.Event()
                        self.character_agent.tools.desktop.end_tasks("user_spoke")
                        self._end_sides("superseded")
                        self._side_lines.add(cancel)
                    else:
                        words = self._with_unread(text)
                        generation = self._cut("supersede")[1]
                        cancel = self._line_cancel = threading.Event()
                    self.guide.own(cancel)
                line_id, body, wait, refused = secrets.token_hex(6), {"side": side}, None, None
                cancel.line_id = line_id
                if scope_warning:
                    body["scope_warning"] = scope_warning
                trace = self._open_trace(line_id, generation, source, text, remember=remember,
                                         voice_timing=voice_timing)
                trace['route'] = 'chat'
                for key, value in (("resume_run_id", None if reply_to else resume_run_id), ("surface", surface), ("plugin", plugin),
                                   ("quote", quote), ("reply_to", reply_to), ("question", question)):
                    if value:
                        trace[key] = value
                if remember and not (quote or look or look_window or read_url):
                    trace["words"] = words
                if source == "voice" and look_window and not look and not about_screen(text):
                    target = self._controls_target(look_window) if self.capture is not None else None
                    if target is not None:
                        trace["window_in_front"] = target
                    look_window = None
                if look_window:
                    # the user's own ask names the window: read even while the screen intake is off, and nothing kept
                    trace['look_window'] = {k: look_window[k] for k in ("window_id", "pid") if k in look_window}
                controls = None
                image_later = None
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
                body.update(run_id=line_id, runtime=chat["backend"])
                trace["conversation_id"] = self._active_conversation()
                if remember:
                    # seq: the feed's number when `reply` was last added to
                    cancel.running = {"turn_id": line_id, "user_text": text, "reply": "", "started_at": time.time(),
                                      "generation": generation, "side": side, "seq": 0}
                    cancel.conversation_id = trace["conversation_id"]
                self._live_lines.add(cancel)
                accepted = {"line_id": line_id, "conversation_id": trace["conversation_id"], "source": source,
                            "trace_id": trace["trace_id"], "side": side}
                if plugin:
                    accepted["plugin"] = plugin
                self.feed.publish("turn_accepted", accepted)
                self.spatial.wake()
                self.wake_voice(source)
                threading.Thread(target=self._run_character_line,
                                 args=(line_id, text, cancel, generation, wait, refused, source, trace),
                                 kwargs=options, daemon=True).start()
            # outside _switch_lock: user_now's subscribers claim lines, which takes it
            self.user_now.user_turn(lambda: cancel in self._live_lines)
            return 202, {"line_id": line_id, "generation": generation, "trace_id": trace["trace_id"], **body}
        with self._switch_lock:
            if conversation_id and conversation_id != self.history.conversations.active:
                return 409, {"error": "conversation_not_active"}
            return self._run_command(command)

    def _with_unread(self, text):
        """text after what the user said just before it, when that line fails, or ends with this one, before she had begun on it."""
        line = self._line_cancel
        trace = getattr(line, "trace", {})
        before = trace.get("words")
        if not before or trace.get("begun") or trace["turn_id"] in self._erased or not self._current(trace) \
                or trace["conversation_id"] != self.history.conversations.active \
                or trace.get("line_state") != "failed" and (line.is_set() or line not in self._live_lines):
            return text
        words = before if ("\n" + before).endswith("\n" + text) else before + "\n" + text
        return words if len(words) <= MAX_MESSAGE else text

    def wake_voice(self, source):
        if not self._text_only(source):
            self.voice.wake()

    def set_mute(self, on):
        self.muted = on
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
            # voice may only deny, and only when the card it means is unambiguous
            pending = self.broker.pending()
            if len(pending) != 1:
                return 409, {"error": "no_pending_approval" if not pending else "ambiguous_approval"}
            ok, reason = self.broker.decide(pending[0]["request_id"], pending[0]["generation"], "deny")
            if not ok:
                return 409, {"error": reason}
            return 200, {"command": "deny", "request_id": pending[0]["request_id"]}
        return 200, {"command": action}

    def look(self, window=None, image=True):
        """window: its look_window, None for the focus window. image False: its text is asked for, not its image.
        Only an ask that names its window is answered while the screen intake is paused."""
        self.sync_privacy()
        if window is None and self.screen_paused():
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
        """(its request_id, None), or (None, why capture refused it)."""
        code, looked = self.look(window=window, image=image)
        if code == 202:
            wait = looked["request_id"]
            asked = self.capture.observation(wait)
            self._step(trace, "observation.requested", trace["observation"],
                       attrs={"request_id": wait, "mode": asked["mode"], "purpose": "current",
                              "window_id": asked["window_id"]})
            return wait, None
        self._step(trace, "observation.settled", trace["observation"],
                   status=OBSERVED.get(looked["status"], "failed"), duration_ms=0,
                   attrs={"request_id": secrets.token_hex(6), "state": looked["status"],
                          "reason": looked.get("reason") or looked["error"]})
        return None, looked.get("reason") or looked["error"]

    def _controls_target(self, window):
        """The target of look_window, else the focus window, else the latest beat's; None when it may not be read."""
        focus = self.capture.focus() or {}
        if window is None and not focus and self.attention is not None:
            run = self.attention.dwell()
            focus = run[2] if run is not None else {}
        if window is None or "pid" not in window and focus.get("window_id") == window["window_id"]:
            window = focus
        if not window.get("pid") or not window.get("window_id") or self.capture.readable(window["window_id"]):
            return None
        return {"pid": window["pid"], "window_id": window["window_id"]}

    def start_line(self, line_id, text, recheck=None, reason=None, source="proactive", material=None, gift=None,
                   conversation_id=None, resume_run_id=None, scripted=None, on_voiced=None, own=False, plain=None):
        """Callers check busy() first. material: observed text for this line's live context only; history never keeps it.
        own: a line of her own, shown without her voice where Moment.voice says so.
        plain: the line tells a result, and says this where no model can. When the moment is not for it, it is only written
        into its conversation."""
        with self._switch_lock:
            if self.closing or self._switching or self.spatial.dancing():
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
            trace["own"] = own
            if plain is not None:
                trace["plain"] = plain
            if resume_run_id is not None:
                trace["resume_run_id"] = resume_run_id
            self._live_lines.add(cancel)  # live from now, not from when its thread first runs (see claim_line)
            if not self._text_only(source):
                self.voice.wake()
            if scripted is not None:
                event, reply = scripted
                trace["ready_made"] = True
                self._last_scripted[self.character, event] = reply
                threading.Thread(target=self._run_line, args=(line_id, text, cancel, generation),
                                 kwargs=dict(source=source, trace=trace, recheck=recheck, reason=reason, scripted=reply,
                                             on_voiced=on_voiced),
                                 daemon=True).start()
                return
        if material:
            self._line_material[cancel] = material
        if source == "proactive" and not self._only_written(trace):
            self._glance_until_first_word(trace)
        threading.Thread(target=self._run_character_line,
            args=(line_id, text, cancel, generation, None, None, source, trace),
            kwargs={"recheck": recheck, "reason": reason, "on_voiced": on_voiced}, daemon=True).start()

    def glance(self, trace, span):
        """Her eyes, head and, when permitted, body turn to the front window; why not, else None. trace: a turn's or None."""
        spatial = self.spatial
        scene, places, window_id = spatial.window_scene.last, spatial.body_state.places, None
        if plugins.on("screen_awareness") or plugins.on("screen_reading"):
            window_id = self.attention.front_window_id() if self.attention is not None \
                else scene["front"]["window_id"] if scene and scene["front"] else None
        window = next((w for w in scene["windows"] if w["window_id"] == window_id), None) if scene else None
        reason = "no_window" if window_id is None else "not_in_scene" if window is None \
            else "no_body_state" if places is None else None
        yaw = None
        if reason is None:
            if self.character_agent._permitted("behavior"):
                yaw = glance_yaw(scene["body"], window["frame"], places["walk"])
            s = spatial.observe()
            with spatial._lock:
                reason = spatial.director.glance(s, spatial.clock(), window_id, yaw)
        if trace is not None:
            self._step(trace, "glance", span, attrs={"phase": "skipped" if reason else "start", "window_id": window_id,
                                                     "yaw": yaw, "reason": reason or trace["source"]})
        return reason

    def _glance_until_first_word(self, trace):
        span = new_span_id()
        if self.glance(trace, span) is not None:
            return

        def over(why):
            with self.spatial._lock:
                self.spatial.director.glance_over()
            self._step(trace, "glance", span, attrs={"phase": "over", "window_id": None, "yaw": 0, "reason": why})
        trace["glance_over"] = over

    def claim_line(self, line_id, text, recheck=None, reason=None, material=None, conversation_id=None,
                   resume_run_id=None, on_voiced=None, scripted=None, own=False, plain=None):
        lane = self._line_lane()
        with self._switch_lock:
            if self._occupied():
                return False
            if scripted is None and not lane and plain is None:
                if reason and reason.get("code") == "back":
                    scripted = self._scripted_line("greeting_back")
                if scripted is None:
                    return False
            return self.start_line(line_id, text, recheck, reason, material=material, conversation_id=conversation_id,
                                   resume_run_id=resume_run_id, scripted=scripted, on_voiced=on_voiced, own=own, plain=plain) is not False

    def running_turns(self, conversation_id):
        """The user's lines there without their final, oldest first."""
        with self._write_lock:
            return sorted((dict(line.running) for line in tuple(self._live_lines) if getattr(line, "running", None)
                           and line.conversation_id == conversation_id), key=lambda turn: turn["started_at"])

    def _run_character_line(self, line_id, text, cancel, generation, wait=None, refused=None, source="text", trace=None,
                            remember=True, scope_id=None, expected_outputs=None, resume_run_id=None,
                            recheck=None, reason=None, side=False, on_voiced=None, read_url=None, controls=None,
                            image_later=None):
        """The harness runs outside the delivery lock; only its completed reply enters the speech pipeline."""
        started = time.monotonic()
        traced = TURN_TRACE.set(trace["trace_id"])
        trace["agent_line"] = True
        trace["run_id"] = None if side else line_id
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
                if motion_service_available(self):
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
                            self.capture.cancel(wait, "controls_read")
                            self._step(trace, "observation.settled", trace["observation"], status="cancelled",
                                       attrs={"request_id": wait, "state": "cancelled"}, duration_ms=ms_since(looked))
            if image_later is not None and "controls" not in trace:
                with self._turn_lock:  # a stop comes before the picture is asked for, or finds it in self._look
                    if not self._stale(cancel, generation):
                        wait, refused = self._ask_look(trace, image_later[0], True)
                        if wait is not None:
                            self._looks.add(wait)
                            if self._look is None:
                                self._look = wait
            if wait is not None and "controls" not in trace:
                wait = self._await_look(wait, cancel, generation)
                seen = self.capture.result(wait)
                if seen == "pending":
                    seen = "cancelled" if self._stale(cancel, generation) else "expired"
                seen = seen if seen in OBSERVATION_STATES else "failed"
                self._step(trace, "observation.settled", trace["observation"], status=OBSERVED.get(seen, "failed"),
                           attrs={"request_id": wait, "state": seen}, duration_ms=ms_since(looked))
            if self.closing or self._stale(cancel, generation):
                self._run_line(line_id, text, cancel, generation, source, trace, reason=reason, on_voiced=on_voiced)
                return
            prepare = lambda: self.character_agent.prepare(line_id, trace.get("words", text), cancel, generation, source, trace,
                scope_id=scope_id, expected_outputs=expected_outputs, wait=wait, refused=refused,
                resume_run_id=resume_run_id, side=side, look_wait_ms=ms_since(looked), read_url=read_url)
            scripted = None
            if "plain" in trace:
                prepared, worker = self._prepare_result(prepare), None
                if prepared is None:
                    scripted = trace["plain"]
            else:
                prepared, worker = self._prepare_streamed(prepare, text, cancel, source, trace, reason)
            try:
                if prepared is not None:
                    trace['final_item_id'] = prepared.final_item_id
                    trace['guide_actions'] = list(prepared.guide_actions)
                speech = self.speech
                if side and speech is not None:
                    self._wait_while(speech.busy, cancel, generation, time.monotonic() + SIDE_SPEECH_WAIT)
                self._run_line(line_id, text, cancel, generation, source, trace,
                               prepared=prepared, recheck=recheck, reason=reason, on_voiced=on_voiced, scripted=scripted)
            except Exception:
                cancel.set()
                raise
            finally:
                if worker is not None:
                    worker.join()
            if not side and not self._stale(cancel, generation):
                self.character_agent.delivered(line_id)
        except Exception as error:
            code, trace["line_message"] = failure(error)
            trace["line_state"], trace["line_error"] = "failed", code
            trace['final_item_id'] = None
            trace['guide_actions'] = []
            self._record(trace, source, text, "", "failed", time.time())
            self._line(trace, "", [], cancel, generation, source, final=True, error=code, privacy_failed=not privacy_ready)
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
                if "question" in trace:
                    self.character_agent.answer_over(trace["question"], state, trace.get("line_error"))
                self._unvoiced(trace, line_id, on_voiced)
            finally:
                self._line_over(cancel, trace)
                self._line_consent.pop(cancel, None)
                if not privacy_ready:
                    self._line_material.pop(cancel, None)
                    self._context_cut.discard(cancel)
                    self._user_cut.discard(cancel)
                if side:
                    self._line_context.pop(cancel, None)
                    self._side_lines.discard(cancel)
                TURN_TRACE.reset(traced)

    def _line_over(self, cancel, trace):
        """The final goes out while the line is still live, a stopped one's while its run winds down: this tells its topic is free."""
        self._live_lines.discard(cancel)
        self.feed.publish("conversation", {"action": "settled", "conversation_id": trace["conversation_id"]})

    def _settle_line_trace(self, trace, state, started, error=None, outcome=None, message=None):
        try:
            self._turn_settled(trace, state, started, error, outcome, message, trace.get("line_detail"))
        except sqlite3.Error as exc:
            LOG.error("turn settlement trace failed: %s", type(exc).__name__)

    def _unvoiced(self, trace, line_id, on_voiced):
        if on_voiced is not None and not trace.get("voiced"):
            with self._announce_lock:
                self._reported_tasks -= {key for key in self._reported_tasks if line_id.startswith(key)}
                self._reports_marker = None
                # cut off: once she is free; one that failed is not tried in a loop
                self._reports_retry_at = 0.0 if trace.get("line_state") == "cancelled" else time.monotonic() + 30.0

    def _only_written(self, trace):
        moment = self.gate.moment(RESULT)
        return "plain" in trace and bool(moment.why) and not moment.waits

    @staticmethod
    def _prepare_result(prepare):
        """The reply of a line that tells a result, whole; None when no model gave one."""
        try:
            reply = prepare()
        except Exception as error:
            LOG.info("result told in plain words: %s", type(error).__name__)
            return None
        return None if reply.error or not reply.text.strip() else reply

    def _prepare_streamed(self, prepare, text, cancel, source, trace, reason):
        """(its reply, None) when prepare ends before its final answer begins, else (a StreamedReply, the thread)."""
        from character_agent.presentation import StreamedReply
        streamed = cancel.answer = StreamedReply()

        def settled():
            trace['final_item_id'] = streamed.final_item_id
            trace['guide_actions'] = list(streamed.guide_actions)
            if not streamed.memory_changed:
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

    def _wait_while(self, pending, cancel, generation, deadline):
        step = LOOK_POLL_MIN
        while not self._stale(cancel, generation) and (left := deadline - time.monotonic()) > 0 and pending():
            cancel.wait(min(step, left))
            step = min(step * 2, LOOK_POLL_MAX)

    def _await_look(self, wait, cancel, generation):
        deadline = time.monotonic() + LOOK_WAIT
        while True:
            self._wait_while(lambda: self.capture.result(wait) == "pending", cancel, generation, deadline)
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
        at = wall()
        items = [{"type": kind, "observation_id": seen_id, "at": at} for kind, seen_id in used]
        items += [{"type": "lore", "observation_id": e["id"], "at": at, "reason": e["reason"]} for e in lore]
        if "controls_read" in trace:
            items.append({"type": "controls", "observation_id": trace.get("snapshot_id"), "at": at,
                          **trace["controls_read"]})
        self._assembled = (time.time(), items)
        self._step(trace, "context.assembled", new_span_id(), attrs={"items": items})

    def _run_line(self, line_id, text, cancel, generation, source, trace, recheck=None, reason=None, prepared=None,
                  scripted=None, on_voiced=None):
        started_at = time.time()
        started = time.monotonic()
        traced = TURN_TRACE.set(trace["trace_id"])
        state = "failed"
        error = None
        shown = None
        with self._mouth_cv:  # one line delivers at a time: its fact record, utterance and text_line are its own
            self._mouth_cv.wait_for(lambda: self._streaming_lines == 0)
            self._streaming_lines += 1
            left = self._mouth_left
        try:
            with self._mouth_lock:
                if scripted is not None and recheck is not None and not recheck():
                    cancel.set()
                if self._stale(cancel, generation):  # stopped while waiting: no paid model call
                    state = "cancelled"
                    self._record(trace, source, text, "", state, started_at)
                    self._line(trace, "", [], cancel, generation, source, final=True, reason=reason)
                    self._cancel_acked(trace)
                    return
            markers, error, spoken, raw, intents = MarkerStream(), None, [], [], []
            said, utterance = [], None
            relay = None
            marks = []
            felt = []
            last_clause = None
            shown_intent = False
            shown_none = False
            asked = False
            framed = 0
            performed = 0
            policy = "clause_end" if source == "proactive" else "immediate"
            language = (self.reply_language_now() if self.character_agent else self.ui_language) \
                or getattr(self.speech, "language", None)
            breeze = self.speech is not None and ENGINE_INFO[self.speech.engine.provider].breeze
            splitter = ClauseSplitter(language if language in MIN_CLAUSE else "zh",
                                      breeze, breeze and saved_switch(self.privacy_config, "voice_inline_sounds"))
            shown_text = Unsounded()

            def cue(start, end):
                intent = next((intent for at, intent in marks if start <= at < end), None)
                if intent is None and any(start <= at < end for at, _ in felt):
                    intent = next((intent for at, intent in reversed(marks) if at < end), "none")
                return intent, next((emotion for at, emotion in reversed(felt) if at < end), None)

            def voice(clauses, last=False):
                nonlocal utterance, relay, last_clause
                end = said[-1].end if said else 0
                said.extend(clauses)
                if last and not clauses and last_clause is not None and not last_clause[1] \
                        and not self._stale(cancel, generation):
                    intent, emotion = cue(end, float("inf"))
                    if intent is not None:
                        self._clause_intent(line_id, intent, emotion, generation, trace["trace_id"],
                                            relay.clause_ref(last_clause[0]))
                for n, clause in enumerate(clauses):
                    start, end = end, clause.end  # marks are offsets in the shown text, code and all
                    if last and n == len(clauses) - 1:
                        end = float("inf")
                    if self.speech is None or relay is not None and relay is not self.speech or trace.get("held") \
                            or self._text_only(source) or self._stale(cancel, generation):
                        return
                    if utterance is None:
                        if recheck is not None and not asked and not recheck():
                            cancel.set()
                            return
                        if source == "proactive":
                            self._proactive_voiced(line_id, unsounded("".join(spoken)).strip(), reason)
                        if on_voiced is not None:
                            trace["voiced"] = True
                            on_voiced()
                        if self.state is not None:
                            self.state.on_event("line")
                        relay = self.speech
                        utterance = self._begin_utterance(line_id, generation, trace["trace_id"], policy)
                        trace["utterance_id"] = utterance
                    intent, emotion = cue(start, end)
                    speech_id = relay.add_clause(utterance, clause, emotion=emotion)
                    if speech_id is not None:
                        pointed = [element for at, element in markers.elements if start <= at < end]
                        if pointed and trace.get("snapshot_id") and ("look_window" in trace or not self.screen_paused()):
                            self.guide.cue(speech_id, trace["snapshot_id"], pointed, cancel)
                        self._speech_requested(trace, speech_id, line_id, clause)  # after the cue: see its failure
                        last_clause = (speech_id, intent is not None)
                        if intent is not None:
                            self._clause_intent(line_id, intent, emotion, generation, trace["trace_id"],
                                                relay.clause_ref(speech_id))

            def shown_cue(last):
                """A text-only line's one (intent, emotion); None while its first marker's clause is still coming."""
                at, intent = marks[0] if marks else ((float("inf"), intents[0]) if intents else (felt[0][0], "none"))
                end = next((clause.end for clause in said if clause.end > at), float("inf") if last else None)
                return None if end is None else (intent, next((emotion for o, emotion in reversed(felt) if o < end), None))

            def delivered(text):
                nonlocal asked
                if asked or recheck is None or not text.strip() or utterance is not None:
                    return True
                asked = True
                if recheck():
                    return True
                cancel.set()
                return False

            def show(text):
                nonlocal shown, shown_intent, shown_none, framed
                if trace["quiet"] or utterance is not None or not (self.speech is None or trace.get("held") or self._text_only(source)) \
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
                prepared.dispatch_allowed = lambda: not self._stale(cancel, generation)
            with self._write_lock:
                prepared_line, prepared_kinds = self._line_context.get(cancel, (None, set()))
                if cancel not in self._side_lines:
                    for key in [key for key in tuple(self._line_context) if key not in self._side_lines]:
                        self._line_context.pop(key, None)
                self._line_context[cancel] = (line_id, prepared_kinds if prepared_line == line_id else set())
            trace["quiet"] = self._only_written(trace)
            trace["held"] = self.speech is not None and not self._text_only(source) \
                and (not self.voice.voiced() or trace["quiet"] or trace.get("own", False) and not self.gate.moment().voice)
            if scripted is None:
                from character_agent.presentation import StreamedReply
                if isinstance(prepared, StreamedReply):
                    with self._write_lock:
                        self._turn_facts = None
                else:
                    self._use_facts(trace, cancel, prepared, self._fact_query(text, source, reason), source)
                stream = prepared.stream(text, "")
            else:
                stream = (scripted,)
            progressed = -PROGRESS_GAP
            try:
                if self._stale(cancel, generation):
                    cancel.set()
                    stream = iter(())
                for delta in stream:
                    if self._stale(cancel, generation):
                        break
                    raw.append(delta)
                    piece, at, at_felt = _marked(markers, delta) if scripted is None else ((delta, [], []), [], [])
                    if trace["quiet"]:
                        piece, at, at_felt = (piece[0], [], []), [], []
                    seen = shown_text.feed(piece[0])
                    if not delivered(seen):
                        break
                    if len(markers.motions) > performed and not trace["quiet"]:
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
                    self._line(trace, seen, piece[1], cancel, generation, source, reason=reason)
                    clauses = splitter.feed(piece[0], at_felt)
                    voice(clauses)  # first: show's cue reads the clauses it cut
                    show(seen)
                    if time.monotonic() - progressed >= PROGRESS_GAP:
                        progressed = time.monotonic()
                        self._record_progress(trace, unsounded("".join(spoken)).strip(), "".join(raw))
            except Exception as e:
                error = str(e) if isinstance(e, ModelError) else getattr(e, "code", None) or type(e).__name__
                trace["line_detail"] = failure_detail((getattr(e, "failure", None) or {}).get("detail") or getattr(e, "detail", None))
            finally:
                close = getattr(stream, "close", None)
                if close is not None:
                    close()
            tail = markers.close()
            spoken.append(tail[0])
            if not trace["quiet"]:
                intents += tail[1]
            words = unsounded("".join(spoken)).strip()
            state = "cancelled" if self._stale(cancel, generation) else "failed" if error else "completed"
            if state == "cancelled":
                error = None
            turn = self._turn_facts if self._turn_facts and self._turn_facts["line_id"] == line_id else None
            if not error and not self._stale(cancel, generation):
                voice(splitter.feed(tail[0]) + splitter.close(), last=True)
                if self._stale(cancel, generation):
                    state = "cancelled"
            if utterance is not None:
                relay.end_utterance(utterance)
            if state == "cancelled" and cancel in self._context_cut:
                error = "context_cleared"
            user_cut = state == "cancelled" and not error and cancel in self._user_cut
            cut = user_cut and utterance is not None \
                and self.speech_readers
            kept = self._heard.get(line_id) if cut else words if user_cut else None
            if cut and kept is None \
                    and not any(clause["played"] in PLAYING for clause in relay.utterance(utterance)):
                kept = relay.heard_utterance(utterance)
            if kept:
                state = "interrupted"
            if turn is not None and self.memory is not None and (state in ("completed", "interrupted") or user_cut):
                self.memory.record_uses([(fact_id, version) for fact_id, version in turn["facts"]
                                         if turn["texts"].get(fact_id)
                                         and mentions(words, turn["texts"][fact_id])],
                                        line_id, "mentioned")
            self._record(trace, source, text, words, state, started_at, kept or "".join(raw))
            for dropped in markers.dropped:
                self._step(trace, "marker.dropped", new_span_id(), attrs=dropped)
            self._step(trace, "line.parsed", new_span_id(), texts={"text": words},
                       attrs={"line_id": line_id, "intents": intents})
            if state == "completed":
                show(words)
                agent = self.character_agent
                reply_language = None if agent is None else agent.settings.snapshot()["reply_language"]
                if reply_language in SUPPORTED:
                    self.language_lines += 1
                    self.language_mismatched += mismatch(reply_language, words)
            if utterance is None and (intents or felt) and state == "completed" \
                    and (not shown_intent or shown_none and intents) and not self._stale(cancel, generation):
                self._clause_intent(line_id, *shown_cue(True), generation, trace["trace_id"], None)
            self._line(trace, shown_text.feed(tail[0]) + shown_text.close(), tail[1], cancel, generation, source,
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
                    self._proactive_voiced(line_id, words, reason)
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
                            if kept:
                                if trace["remember"]:
                                    try:
                                        self.history.interrupt(line_id, kept, cut=True)
                                    except sqlite3.Error:
                                        LOG.exception("history_write_failed")
                            else:
                                remember(self._cut_lines, line_id, self._line_facts(line_id), LINE_ENTRIES)
                    if not kept:
                        self._dropped((line_id, utterance, None))
            if line_id in self._heard:
                self._settle(line_id, self._heard[line_id])
        finally:
            try:
                try:
                    trace["line_state"], trace["line_error"] = state, error
                    if not trace.get("agent_line"):
                        self._settle_line_trace(trace, state, started, error)
                    if shown is not None:
                        self._text_line(line_id, generation, trace["trace_id"], shown)
                finally:
                    with self._mouth_cv:
                        if self._mouth_left == left:
                            self._streaming_lines -= 1
                            self._mouth_cv.notify_all()
                if source == "ritual" and self.rituals is not None:
                    try:
                        self.rituals.settled(line_id, state)
                    except sqlite3.Error as e:
                        LOG.error("ritual settle failed: %s", type(e).__name__)
                trace["done"] = True
                if not trace.get("agent_line"):
                    self._unvoiced(trace, line_id, on_voiced)
            finally:
                if not trace.get("agent_line"):
                    self._line_over(cancel, trace)
                self._line_consent.pop(cancel, None)
                self._line_material.pop(cancel, None)
                self._context_cut.discard(cancel)
                self._user_cut.discard(cancel)
                TURN_TRACE.reset(traced)

    def _record(self, trace, source, text, reply, state, started_at, raw_reply=None, begin=False):
        if not plugins.on("light_ai") or not trace["remember"]:
            return
        if "plain" in trace and state in ("cancelled", "failed"):
            return  # told again
        with self._write_lock:
            if not self._current(trace):
                return
            try:
                character = trace["character_id"]
                revision = None if trace.get("ready_made") else self.characters.revision(character)
                if "history_event" in trace:
                    self.history.finish(trace.pop("history_event"), persona_revision=revision, reply=reply,
                                        state=state, raw_reply=raw_reply)
                else:
                    event_id = self.history.record(
                        turn_id=trace["turn_id"], source=source, character_id=character, persona_revision=revision,
                        user_text=_kept(source, text), reply=reply, state=state, started_at=started_at,
                        raw_reply=raw_reply, conversation_id=trace.get("conversation_id"),
                        resume_run_id=trace.get("resume_run_id"), unfinished=begin, quote=trace.get("quote"))
                    if begin:
                        trace["history_event"] = event_id
                if trace["turn_id"] in self._erased:
                    self.history.retract(trace["turn_id"], blank=True)
            except sqlite3.Error:
                LOG.exception("history_write_failed")  # a lost row must not end the line

    def _record_progress(self, trace, reply, raw_reply):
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

    def _line(self, trace, text, intents, cancel, generation, source, final=False, error=None,
              reason=None, *, privacy_failed=False):
        if text or intents or final:
            empty_failure = privacy_failed and final and error is not None and not (text or intents)
            # What she changed stays changed when the reply fails or is stopped: so does the button that puts it back.
            guide = trace.get("product_guide")
            actions = trace.get("guide_actions") or guide and guide.undo and [guide.undo]
            # applying a revocation may emit cancellation traces, which also take _write_lock
            stale = self.closing if empty_failure else self._stale(cancel, generation)
            with self._write_lock:
                run_id = trace.get("run_id")
                self.feed.publish("line", {"line_id": trace["turn_id"], "text_delta": text, "intents": intents,
                                           "final": final,
                                           "speak": self.speech is not None and not trace.get("held") and not self._text_only(source),
                                           "utterance_id": trace.get("utterance_id"),
                                           "cancelled": stale or cancel.is_set() or self.turn_generation != generation, "error": error,
                                           **({"detail": trace["line_detail"]} if error and trace.get("line_detail") else {}),
                                           "generation": generation, "reason": reason,
                                           **({"quiet": True} if trace.get("quiet") else {}),
                                           "remembered": bool(trace["remember"] and plugins.on("light_ai")),
                                           "run_id": run_id,
                                           **(trace.get("model_route", {}) if final else {}),
                                           "lane": "agent" if run_id else "side" if cancel in self._side_lines else "character",
                                           "conversation_id": trace["conversation_id"],
                                           **({'final_item_id': trace['final_item_id']} if final and 'final_item_id' in trace else {}),
                                           **({'guide_actions': actions} if final and actions else {})})
                running = getattr(cancel, "running", None)
                if final:
                    cancel.running = None
                elif running is not None:
                    running.update(reply=running["reply"] + text, seq=self.feed.seq)
                if text and not stale and not trace.get("quiet"):
                    self._tell_unspoken(source)
