import logging
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from dataclasses import replace

from brain.parser import parse_command
from brain.request_bounds import about_screen
from character.binding import given_names
from daemon.constants import MAX_MESSAGE
from daemon.line import OBSERVED, Line
from daemon.recorded import RECORDED
from infra import plugins
from infra.localtime import wall
from observation.facing_decisions import glance_yaw
from personal.history import joined
from traces.trace_store import new_span_id

LOG = logging.getLogger(__name__)
MOUTH_POLL = 0.2  # seconds


class TurnsMixin:
    language_lines = language_mismatched = 0

    def _line_lane(self):
        return self.character_agent.engine.public(wait=False)["routes"]["chat"]["ready"]

    def _active_conversation(self):
        """A store error must not refuse the line."""
        try:
            return self.history.conversations.active
        except sqlite3.Error:
            LOG.exception("active_conversation_read_failed")
            return None

    def say(self, said):
        """said: a daemon.line.Message."""
        if self.closing:
            return 503, {"error": "shutting_down"}
        to_turn = said.reply_to and said.reply_to["kind"] == "turn"
        command = None if said.plugin or said.resume_run_id or to_turn or said.emote else parse_command(said.text, names=(*self.characters.names(), *given_names(self).values()))
        if command is not None:
            if command["action"] == "deny" and not self.broker.pending():
                command = None
            elif command["action"] == "stop" and not (self.busy() or self._live_lines):
                command = None
        if not plugins.on("screen_reading") and (said.look or said.look_window):
            return 409, {"error": "plugin_off", "plugin": "screen_reading"}
        if said.resume_run_id and not plugins.on("personal_agent"):
            return 409, {"error": "plugin_off", "plugin": "personal_agent"}
        chat, pilot = None, self.pilot_for(said)
        if command is None and pilot is not None:
            if said.answering not in (None, "", pilot.name):
                return 409, {"error": "cancelled"}
            if said.answering == "" or said.look or said.scope_id or said.quote or said.read_url or said.plugin or said.resume_run_id \
                    or said.look_window and said.source != "voice":
                return 409, {"error": "piloted"}
            said = replace(said, look_window=None)
        elif command is None and self.pilot is None and self.history is not None and (topic := self._active_conversation()) is not None \
                and self.history.conversations.pilot_of(topic):
            return 409, {"error": "pilot_away"}
        elif command is None and said.answering:
            return 409, {"error": "cancelled"}
        elif command is None:
            if self.mouth is None:
                if said.emote and not self.no_character:
                    return self._emote_alone(said)
                return (409, {"error": "no_character"}) if self.no_character else (503, {"error": "no_llm"})
            engine = self.character_agent.engine
            chat = said.ready_chat or engine.route()
            if chat["error"] in ("native_login_required", "product_login_checking") and not said.ready_chat:
                engine.check_login(wait=True)  # the user may have signed in in a terminal since the last check
                chat = engine.route()
            if not chat["ready"]:
                if said.emote:
                    return self._emote_alone(said)
                return 503, {"error": chat["error"], "runtime": chat["backend"]}
            if said.scope_id and not self._opens_files(chat):
                return 409, {"error": "plugin_off", "plugin": "personal_agent"}
        if self._other_topic(said.conversation_id):
            return 409, {"error": "conversation_not_active"}
        self._user_took_over()
        if command != {"action": "hush"}:
            self.guide.clear("user_spoke")
        self._nudged.clear()
        if command is None:
            return self._answer_user(said, chat, pilot)
        with self._switch_lock:
            if self._other_topic(said.conversation_id):
                return 409, {"error": "conversation_not_active"}
        self._answers_her(said)
        return self._run_command(command)

    def _emote_alone(self, said):
        """Her sound and her face answer an emote where no model can."""
        with self._switch_lock:
            if self._other_topic(said.conversation_id):
                return 409, {"error": "conversation_not_active"}
            self._user_took_over()
            self._answers_her(said)
            self._cut("emote")
            self.answer_emote(said.emote)
        return 200, {"command": "emote"}

    def _answers_her(self, said):
        if plugins.on("light_ai"):
            self.proactive_log.said(said.text, said.reply_to, self.clock())

    @staticmethod
    def _opens_files(chat):
        """Whether her engine has file tools of its own: Pi gets them with her tasks."""
        return chat["backend"] != "pi" or plugins.on("personal_agent")

    def _other_topic(self, conversation_id):
        return bool(conversation_id) and conversation_id != self.history.conversations.active

    def _answer_user(self, said, chat, pilot):
        """chat: her chat route; None while a program answers for her."""
        body, scope_id = {}, None
        with self._switch_lock:
            if self._switching:
                stops = self._stops
                self._switched.wait_for(lambda: not self._switching)
                if self._stops != stops:
                    return 409, {"error": "cancelled"}
            # Only a message without a named topic follows a character switch.
            if self._other_topic(said.conversation_id):
                return 409, {"error": "conversation_not_active"}
            if self.closing:
                return 503, {"error": "shutting_down"}
            if pilot is not self.pilot_for(said):
                return 409, {"error": "cancelled"}
            attachment = said.scope_id
            if said.remember and pilot is None and self._opens_files(chat):
                scope_id = attachment or self.character_agent.asked_scope()
                if not scope_id and plugins.on("personal_agent"):
                    scope_id = self.character_agent.settings.snapshot().get("scope_id")
            foreground_id = self.character_agent.working() if said.resume_run_id is None and pilot is None else None
            side = bool(foreground_id)
            if scope_id:
                try:
                    self.character_agent.workspace.validate_scope(scope_id)
                except ValueError as error:
                    code = getattr(error, "code", "scope_changed")
                    if said.scope_id is not None or said.resume_run_id is not None:
                        return 409, {"error": code}
                    body["scope_warning"] = code
                    if code in ("scope_revoked", "unknown_scope"):
                        self.character_agent.drop_default_scope(scope_id)
                    scope_id = None
            if pilot is None:
                self._answers_her(said)
            words, shown, took_up = said.text, said.shown, None
            with self._turn_lock:  # a cancel of the old generation cannot cut the new line
                if side:
                    generation = self.turn_generation
                    self._user_line.said_beside = True
                    if self._line.reopens is not None:
                        self._line.reopens = 0.0
                    self._end_sides(self._ending_sides("supersede"), "superseded")
                else:
                    if said.remember and not said.question and pilot is None:
                        words, shown, took_up = self._with_unread(said)
                        if took_up and not attachment and self._opens_files(chat):
                            attachment = self._still_open(self._user_line.trace.get("attachment"))
                            scope_id = attachment or scope_id
                    generation = self._cut("emote" if said.emote else "supersede")[1]
                if said.emote:
                    self.answer_emote(said.emote)
                line = Line(self, secrets.token_hex(6), generation, said.source, said.text, side=side)
                line.pilot = pilot
                if pilot is not None:
                    pilot.expect(line.line_id)
                line.quiet = self.spatial.dancing()
                if not side:
                    self._line = self._user_line = line
                self._live_lines.add(line)  # from here a cut finds it
                self.guide.own(line)
            try:
                asked = self._open_line(line, said, words, shown, took_up, body)
            except BaseException:
                self._live_lines.discard(line)
                raise
            trace = line.trace
            if attachment:
                trace["attachment"] = attachment
            if side:
                trace["foreground_id"] = foreground_id
            body.update(side=side, run_id=line.line_id, runtime="pilot" if pilot is not None else chat["backend"])
            accepted = {"line_id": line.line_id, "conversation_id": line.conversation_id, "source": said.source,
                        "trace_id": trace["trace_id"], "side": side}
            if said.plugin:
                accepted["plugin"] = said.plugin
            if line.quiet:
                accepted["quiet"] = body["quiet"] = True
            event = self.feed.publish("turn_accepted", accepted)
            body["accepted_cursor"] = f"{self.feed.stream_epoch}-{event['seq']}"
            self.spatial.wake()
            self.wake_voice(said.source)
            threading.Thread(target=line.run, kwargs={
                "scope_id": scope_id, "resume_run_id": said.resume_run_id,
                "read_url": said.read_url, **asked}, daemon=True).start()
        # outside _switch_lock: user_now's subscribers claim lines, which takes it
        self.user_now.user_turn(lambda: line in self._live_lines)
        return 202, {"line_id": line.line_id, "conversation_id": line.conversation_id,
                     "generation": line.generation, "trace_id": trace["trace_id"], **body}

    def _open_line(self, line, said, words, shown, took_up, body):
        """Opens its trace and asks for what it looks at -> what Line.run gathers."""
        trace = line.trace = self._open_trace(line.line_id, line.generation, said.source, said.text, remember=said.remember,
                                              voice_timing=said.voice_timing)
        trace["route"] = "chat"
        for key in ("resume_run_id", "surface", "plugin", "quote", "reply_to", "question"):
            value = getattr(said, key)
            if value and not (key == "resume_run_id" and said.reply_to):
                trace[key] = {**value, "text": self.egress.kept(value["text"])} if key == "quote" else value
        if said.emote:
            trace["emote"] = said.emote["id"]
        look, window = said.look, said.look_window
        if took_up:
            trace["words"], line.took_up = words, took_up
        if shown is not None:
            trace["shown"] = shown
        line.shown = said.shown
        if said.source == "voice" and window and not look and not about_screen(said.text):
            target = self._controls_target(window)
            if target is not None:
                trace["window_in_front"] = target
            window = None
        if said.remember and not (said.question or said.quote or look or window or said.read_url):
            trace["unread"] = words
        if window:
            # the user's own ask names the window: read even while the screen intake is off, and nothing kept
            trace["look_window"] = {k: window[k] for k in ("window_id", "pid") if k in window}
        wait = refused = controls = image_later = None
        if look or window:
            body["command"] = "look"
            controls = self._controls_target(window) if window or not self.screen_paused() else None
            if look and controls is not None and plugins.on("screen_reading"):
                image_later = (window, self.clock())
            else:
                with self._turn_lock:  # a stop comes before the request, or finds it in self._look
                    if not line.is_set():
                        wait, refused = self._ask_look(trace, window, look)
                        if self._look is not None and self.capture.result(self._look) == "pending":
                            self._looks.add(self._look)
                        self._look = wait
        line.conversation_id = trace["conversation_id"] = self._active_conversation()
        if said.remember:
            # seq: the feed's number when `reply` was last added to
            line.running = {"turn_id": line.line_id, "user_text": said.text, "reply": "", "started_at": time.time(),
                            "generation": line.generation, "side": line.side, "seq": 0, **({"emote": trace["emote"]} if said.emote else {})}
        return {"wait": wait, "refused": refused, "controls": controls, "image_later": image_later}

    def _still_open(self, scope_id):
        """scope_id while the user still lets her in there, else None."""
        try:
            return scope_id and self.character_agent.workspace.validate_scope(scope_id) and scope_id
        except ValueError:
            return None

    def _with_unread(self, said):
        """(text, shown, turn_id of the line taken up) of said after what the user said last, when that line fails, or ends with
        this one, before she had begun on it; what she says of her own in between changes nothing."""
        line, text = self._user_line, said.text
        trace = line.trace
        before = trace.get("unread")
        if not before or line.pilot is not None or trace.get("begun") or trace["turn_id"] in self._erased or not self._current(trace) \
                or trace["conversation_id"] != self.history.conversations.active \
                or line.state != "failed" and (line.is_set() or line not in self._live_lines):
            return text, said.shown, None
        words = joined(before, text)
        if len(words) > MAX_MESSAGE:
            return text, said.shown, None
        if said.shown is None and "shown" not in trace:
            return words, None, line.line_id
        return words, "\n".join(filter(None, (trace.get("shown", before), text if said.shown is None else said.shown))), line.line_id

    def wake_voice(self, source):
        if not self._text_only(source):
            self.voice.wake()

    def set_mute(self, on):
        self.muted = on
        if on:
            self._cut("mute")
        self.publish_voice(self.voice.state())

    def _run_command(self, command):
        action = command["action"]
        if action == "stop":
            if self.stop_turn("stop")[0] == "not_stopped":
                return 409, {"error": "not_stopped"}
        elif action == "hush":
            if self.character_agent.busy():
                self.hush()
            elif self.busy() or self._live_lines:
                self.stop_turn("stop")
        elif action in ("mute", "unmute"):
            self.set_mute(action == "mute")
        elif action == "deny":
            # voice may only deny, and only when the card it means is unambiguous
            pending = self.broker.pending()
            if len(pending) != 1:
                return 409, {"error": "no_pending_approval" if not pending else "ambiguous_approval"}
            ok, reason = self.broker.decide(pending[0]["request_id"], pending[0]["generation"], "deny", by="command")
            if not ok:
                return 409, {"error": reason}
            return 200, {"command": "deny", "request_id": pending[0]["request_id"]}
        return 200, {"command": action}

    def look(self, window=None, image=True, *, since=None):
        """window: its look_window, None for the focus window. image False: its text is asked for, not its image.
        Only an ask that names its window is answered while the screen intake is paused."""
        self.sync_privacy()
        paused = self.screen_paused(since=since)
        once = paused or self.spatial.at_table()
        if window is None and paused:
            status, looked = 409, {"error": "paused", "reason": "paused", "status": "unavailable"}
        elif window is None:
            status, looked = self.capture.look(one_shot=once)
        else:
            status, looked = self.capture.look(window_id=window["window_id"], mode="image" if image else "text", named=window,
                                               one_shot=once)
            if image and looked.get("error") == "vision_off":
                text_status, text = self.capture.look(window_id=window["window_id"], one_shot=once)
                if text_status == 202:
                    status, looked = text_status, text
        if status != 202:
            self._refused = {"request_id": None, "state": looked["status"],
                             "detail": looked.get("reason") or looked["error"], "at": time.time()}
        return status, looked

    def _ask_look(self, trace, window, image, *, since=None):
        """(its request_id, None), or (None, why capture refused it)."""
        code, looked = self.look(window=window, image=image, since=since)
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
                   conversation_id=None, resume_run_id=None, scripted=None, on_voiced=None, plain=None, written=None, emotion=None,
                   apart=None):
        """Callers check busy() first. scripted: (its event, its words), which no model writes. The others: see Line. A line
        that tells a result (plain) is only written into its conversation when the moment is not for it, and leaves work under
        way alone."""
        with self._switch_lock:
            if self.closing or self._switching or self.spatial.dancing():
                return False
            with self._feedback_lock:
                if source == "proactive":
                    self._proactive_lines.append(line_id)
            beside = plain is not None and self._occupied()
            line = Line(self, line_id, self.turn_generation if beside else self._new_turn(), source, text, side=beside,
                        scripted=scripted and scripted[1], plain=plain, written=written, material=material, recheck=recheck, why=reason,
                        on_voiced=on_voiced, emotion=emotion, apart=apart,
                        recorded=scripted[0] if scripted and scripted[0].startswith(RECORDED) else None)
            if not beside:
                self._line = line
            with self._decision_lock:
                decided = self._decision_traces.pop(line_id, None)
            trace = line.trace = self._open_trace(line_id, line.generation, source, text,
                                                  *((decided["trace_id"], decided["last"]) if decided else ()), gift=gift)
            trace["conversation_id"] = conversation_id if conversation_id is not None else self._active_conversation()
            if resume_run_id is not None:
                trace["resume_run_id"] = resume_run_id
            self._live_lines.add(line)  # live from now, not from when its thread first runs (see claim_line)
            if line.recorded_as is None:
                self.wake_voice(source)
            if scripted is not None:
                self._last_scripted[self.character, scripted[0]] = scripted[1]
        if scripted is None and source == "proactive" and not line.only_written():
            self._glance_until_first_word(line)
        threading.Thread(target=line.run, daemon=True).start()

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

    def glance_over(self):
        with self.spatial._lock:
            self.spatial.director.glance_over()

    def _glance_until_first_word(self, line):
        span = new_span_id()
        if self.glance(line.trace, span) is not None:
            return

        def over(why):
            self.glance_over()
            self._step(line.trace, "glance", span, attrs={"phase": "over", "window_id": None, "yaw": 0, "reason": why})
        line.glance_over = over

    def claim_line(self, line_id, text, recheck=None, reason=None, material=None, conversation_id=None,
                   resume_run_id=None, on_voiced=None, scripted=None, plain=None, written=None, emotion=None, apart=None):
        lane = self._line_lane()
        with self._switch_lock:
            if self._occupied() if plain is None else self._talking():
                return False
            if scripted is None and not lane and plain is None and written is None:
                return False
            return self.start_line(line_id, text, recheck, reason, material=material, conversation_id=conversation_id,
                                   resume_run_id=resume_run_id, scripted=scripted, on_voiced=on_voiced, plain=plain, written=written,
                                   emotion=emotion, apart=apart) is not False

    def running_turns(self, conversation_id):
        """The user's lines there without their final, oldest first."""
        with self._write_lock:
            return sorted((dict(line.running) for line in tuple(self._live_lines) if line.running
                           and line.conversation_id == conversation_id), key=lambda turn: turn["started_at"])

    @contextmanager
    def _mouth_turn(self, line):
        """One line speaks at a time: its utterance is its own. Yields whether line may; a side line does not wait for a reply
        that paused while its engine works, and is only shown."""
        with self._mouth_cv:
            while self._streaming_lines and not (line.side and self._at_work(self._delivering)):
                self._mouth_cv.wait(MOUTH_POLL)
            mine = self._streaming_lines == 0
            if mine:
                self._streaming_lines += 1
                self._delivering = line
            left = self._mouth_left
        try:
            yield mine
        finally:
            with self._mouth_cv:
                if mine and self._mouth_left == left:
                    self._streaming_lines -= 1
                    self._mouth_cv.notify_all()

    def _report_unvoiced(self, line_id, cancelled):
        with self._announce_lock:
            self._reported_tasks -= {key for key in self._reported_tasks if line_id.startswith(key)}
            self._reports_marker = None
            # cut off: once she is free; one that failed is not tried in a loop
            self._reports_retry_at = 0.0 if cancelled else time.monotonic() + 30.0

    def _context_assembled(self, trace, used, lore):
        at = wall()
        items = [{"type": kind, "observation_id": seen_id, "at": at} for kind, seen_id in used]
        items += [{"type": "lore", "observation_id": e["id"], "at": at, "reason": e["reason"]} for e in lore]
        if "controls_read" in trace:
            items.append({"type": "controls", "observation_id": trace.get("snapshot_id"), "at": at,
                          **trace["controls_read"]})
        self._assembled = (time.time(), items)
        self._step(trace, "context.assembled", new_span_id(), attrs={"items": items})
