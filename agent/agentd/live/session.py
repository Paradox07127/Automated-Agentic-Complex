from dataclasses import replace
import json
import logging
import secrets
import threading
import time

from brain.egress import EgressPolicy
from brain.language import SUPPORTED
from brain.request_bounds import forbids_live
from infra import plugins
from live.geometry import contains, pixel
from live.guidance import localized
from live.intent import acknowledges, interrupts_draft, no_view, stop_word, stops
from live.journal import Journal
from live.metrics import Timings
from live.provider import Config, Preferences, Ended, FATAL, OPENAI_SIDE, ProviderError, ReplyEnd, open_session
from live.reactor import Reactor
from live.turn import QUIET, Turn, message

LOG = logging.getLogger(__name__)
IDLE_SECONDS = 60
PROMPT = ("The user has started a session to work with you on {scope}. Answer briefly in {language}. "
          "Black areas are what the user keeps from you or gaps between displays: never guess what is in them.")
STABLE = .25  # seconds the recognizer leaves a draft unchanged
ENDING = "。！？!?.,，、…；;：: \t\r\n"


def clock():
    """Seconds, those the computer sleeps counted: time.monotonic counts them on Windows only."""
    return time.clock_gettime(time.CLOCK_MONOTONIC) if hasattr(time, "clock_gettime") else time.monotonic()


class _Live:
    def __init__(self, session, reactor, now, scope, config, model):
        self.config, self.timings, self.model = config, config.timings, model
        self.session, self.reactor = session, reactor
        self.session_id = secrets.token_hex(12)
        self.scope = scope
        self.jobs = {}
        self.notice = None
        self.step, self.steps = None, 0  # what the turn is at, as last told, and how many were told
        self.need = None  # what the last request ended for want of
        self.capture_id = self.capture_error = None
        self.display = None  # the bounds of the display the model chose as the large view; None: the pointer's
        self.view = None  # the newest picture and where it is from
        self.view_epoch = 0  # counts the windows and pages that came to the front
        self.motion = {}  # (column, row) of the picture -> (first sequence in this movement, last time it moved)
        self.high_water = -1
        self.answer = self.request_id = None
        self.requests = {}  # IDs in submission order. A late delivery must not become a fresh turn.
        self.drafting = False  # the user is speaking a draft
        self.drafts = 0  # counts the words of all drafts as they change, and the drafts as they go
        self.drop_draft()
        self.voice_cut = False
        self.unsaid = False  # her last reply was to words the user had not finished, and she was not told
        self.heard = None  # what the user took in of an answer they cut, until the model is told
        self.stopped = None  # the turn that ended in the middle of a reply, until the model is told how far it got
        self.started = self.active = now
        self.dormant = self.reopening = False
        self.lost_at = 0  # Unix seconds the connection under repair was lost
        self.retried = None
        self.done = threading.Event()
        self.revision = 0
        self.turn = None
        self.task = self.dormancies = 0

    def drop_view(self):
        self.view = None
        self.motion.clear()
        self.view_epoch += 1

    def moved(self, seq, rows):
        """Notice the start of movement, not every frame of a playing video. A cursor can touch two squares on
        the same row both where it was and where it went. A single line of text can change without moving a row."""
        wide = [(y, left, right) for y, (count, left, right) in enumerate(rows) if count > 4]
        if len(wide) < 2:
            return
        now = time.monotonic()
        for y, left, right in wide:
            for x in range(left, right):
                first, last = self.motion.get((x, y), (seq, now))
                self.motion[x, y] = (seq if now - last >= QUIET else first, now)

    def drop_draft(self):
        self.drafts += 1
        self.draft_id = None
        self.draft_words = ""
        self.draft_turn = None  # the work this draft interrupted, for context only
        self.draft_at = 0  # monotonic seconds of the latest words, zero when only final text arrived
        self.draft_stopped = False  # the user stopped its request before its final text arrived

    def provisional(self):
        return self.turn and self.turn.journal.provisional


class LiveSessions:
    """voice() -> the relay to voice a reply on, None to show it only. reply_language() -> the language code the replies keep to, None to
    follow the user's. feels(line_id, clause as relay.clause_ref, intent, emotion): what her face and body show from now on with that clause,
    with words that are only shown where it is None."""

    def __init__(self, guide, publish, paused, serves, language, voice, clock=clock,
                 character=lambda: "", controller=lambda: None, wake_voice=lambda: None,
                 appearance=lambda: "game", preferences=Preferences, trace=None, user_turn=lambda active: None,
                 egress=EgressPolicy, speech_cancelled=lambda speech_id, reason: None, reply_language=lambda: None,
                 feels=lambda line_id, clause, intent, emotion: None):
        self._reply_language, self._feels = reply_language, feels
        self._speech_cancelled = speech_cancelled
        self.egress = egress
        self._user_turn = user_turn
        self.trace = trace
        self._appearance, self._preferences = appearance, preferences
        self._wake_voice = wake_voice
        self._character = character
        self._controller = controller
        self._opening = None
        self._guide, self._publish, self._paused = guide, publish, paused
        self._serves, self._language, self._voice, self._clock = serves, language, voice, clock
        self._lock = threading.RLock()
        self._frames = threading.Condition(self._lock)
        self._live = None
        self._ended = None
        self._starting_scope = None
        self._announced = None
        self._last_usage = None

    def active(self):
        """Takes no lock: the ambient speech gate asks from under its own."""
        return self._live is not None or self._opening is not None

    def reached(self, speech_id, started=True):
        with self._lock:
            if self._live and not self._paused():
                self._live.reactor.reached(speech_id, started)

    def _track(self, live, controller, ident):
        with self._lock:
            if live is not self._live:
                return
            live.jobs[ident] = None
        # A job can finish before submit_job returns: check once after subscribing.
        job = controller.jobs.store.get(ident)
        if job:
            self.job_updated(ident, job["state"])

    def job_updated(self, ident, state):
        """Never send the result of a background task back to the model."""
        with self._lock:
            live = self._live
            if live is None or ident not in live.jobs:
                return
            if state in ("succeeded", "failed", "cancelled", "interrupted", "waiting_user"):
                live.jobs[ident] = state
                self._report_jobs(live)
            elif state in ("queued", "running"):
                live.jobs[ident] = None

    def _report_jobs(self, live):
        """jobs: None while a job runs, its state until reported, "reported" for one waiting on the user. A new line of hers would cut the
        one she speaks: expire asks again."""
        if live.turn or live.draft_id or not live.jobs or self._paused() or self._speaking():
            return
        codes = {}
        for ident, state in list(live.jobs.items()):
            if state is None or state == "reported":
                continue
            if state == "waiting_user":
                live.jobs[ident] = "reported"
            else:
                del live.jobs[ident]
            if state == "cancelled":
                continue
            codes[{"succeeded": "job_done", "waiting_user": "job_waiting"}.get(state, "job_failed")] = None
        if codes:
            live.reactor.say("\n".join(message(code, self._language()) for code in codes))

    def test_connection(self):
        """Sends no character prompt, user words or capture."""
        with self._lock:
            if self._live is not None or self._opening is not None:
                return 409, {"error": "already_sharing"}
            self._opening = ticket = object()
        try:
            _, name, key, chat = self._serves()
            # The connection test has no running session for the user to stop.
            options = replace(self._preferences(), response_seconds=35)
            session = open_session(name, Config("", key, preferences=options, chat=chat))
            try:
                session.test()
            finally:
                session.close()
            with self._lock:
                if self._opening is not ticket:
                    return 409, {"error": "stopped"}
            return 200, {"ok": True}
        except ProviderError as error:
            return (409 if error.code == "missing_api_key" else 502), {"error": error.code}
        finally:
            with self._lock:
                if self._opening is ticket:
                    self._opening = None

    def start(self, scope="display", payer=None):
        """payer: who the user was told serves it; a session on anyone else does not begin."""
        with self._lock:
            if self._live is not None:
                if self._live.scope != scope:
                    return 409, {"error": "already_sharing"}
                return 200, self._state()
            if self._opening is not None:
                return 409, {"error": "starting"}
            self._opening = ticket = object()
            self._starting_scope, self._ended = scope, None
            self._announce()
        failure = "connection_failed"
        try:
            language = self._language()
            serves, name, key, chat = self._serves()
            if payer and serves != payer:
                failure = "account_changed"
                return 409, {"error": failure}
            prompt = PROMPT.format(language=SUPPORTED.get(self._reply_language(), "the user's language"),
                                   scope="their screen"
                                   if scope == "display" else "one window: the rest of its display is black")
            character = self._character()
            if character:
                prompt += f" You are the user's desktop companion {character}."
            try:
                controller = self._controller()
                config = Config(prompt, key, Timings(controller.server.usage if controller and not chat else None, name),
                                self._appearance() == "page", self._preferences(), chat)
                session = open_session(name, config)
            except ProviderError as error:
                failure = error.code
                LOG.info("live session not opened: %s", error.code)
                return (409 if error.code in ("no_model", "missing_api_key") else 502), {"error": error.code}
            def measure(window_id, x, y):
                if live.capture_id:
                    self._publish("live.layout", dict(session_id=live.session_id, capture_id=live.capture_id,
                                                       window_id=window_id, x=x, y=y))

            live = _Live(session, Reactor(self._voice, self._guide, self._publish, language,
                                          lambda revision: self._dismissed(live, revision), lambda: live.revision,
                                          config.page_text, measure, lambda: live.drafting, self._speech_cancelled, self._feels),
                         self._clock(), scope, config, name)
            with self._lock:
                if self._opening is not ticket or self._paused():
                    failure = "paused"
                    session.close()
                    return 409, {"error": "stopped"}
                self._live, self._ended = live, None
                self._opening = None
                self._starting_scope = None
                self._acquire_view(live)
                state = self._announce()
            threading.Thread(target=self._read, args=(live,), name="live-events", daemon=True).start()
            threading.Thread(target=self._watch, args=(live,), name="live-watch", daemon=True).start()
        finally:
            with self._lock:
                if self._opening is ticket:
                    self._opening = self._starting_scope = None
                    self._ended = failure
                    self._announce()
        if self._voice() is not None:
            self._wake_voice()
        LOG.info("live session on")
        return 200, state

    def stop(self, cause="user"):
        with self._lock:
            if self._opening is not None:
                self._opening = None
                if self._starting_scope:
                    self._starting_scope, self._ended = None, "stopped"
                    self._announce()
                LOG.info("live session start cancelled: cause=%s", cause)
                return True
            live = self._live
        return live is not None and self._end(live, "stopped", cause=cause)

    def _acquire_view(self, live):
        """Under _lock: the capture of the scope. It stays on until the session goes idle or ends."""
        if live.dormant:
            return
        if live.display:
            self._show_display(live, None)
        if live.capture_id and live.capture_error != "capture_failed":  # the shell starts no failed one again
            live.capture_error = None  # why the last request got no picture says nothing of the next
            return
        live.capture_error = None
        live.capture_id = secrets.token_hex(12)

    def _show_display(self, live, bounds):
        """Under _lock: the next picture has the display at bounds (None: the pointer's) as its large view."""
        live.display = bounds
        live.drop_view()
        self._announce()

    def _release_view(self, live):
        if live.capture_id:
            live.capture_id = live.display = None
            live.drop_view()
            self._frames.notify_all()

    def invalidate(self, session_id=None, seq=None, error=None, capture_id=None, end=False):
        """end: the shell has ended the collaboration for error."""
        with self._lock:
            live = self._live
            if live is None or session_id is not None and live.session_id != session_id:
                return False
            if end:
                return self._end(live, error)
            if capture_id is not None and capture_id != live.capture_id:
                return False
            if seq is not None:
                if seq <= live.high_water:
                    return False
                live.high_water = seq
            live.capture_error = error
            live.drop_view()
            if live.notice and "transfer" in live.notice:
                self._notice(live, "ready")
            self._announce()
            self._frames.notify_all()
            return True

    def frame(self, seq, jpeg, width, height, window_id, captured_at, screens, views, changed, focus=None, pid=None, session_id=None,
              capture_id=None, chosen=False, changed_rows=None, pointer=None):
        with self._lock:
            self.expire()  # the wait of _watch stands still while the computer sleeps
            live = self._live
            if live is None or session_id is not None and live.session_id != session_id:
                return 409, {"error": "no_session"}
            if live.dormant or capture_id is not None and capture_id != live.capture_id or \
                    (screens[0] if chosen else None) != live.display:
                return 200, {"taken": False, "reason": "stale_capture"}
            reason = self._refused(live, seq)
            if reason is not None:
                if reason != "out_of_order":
                    self.invalidate(session_id, error=reason)
                return 200, {"taken": False, "reason": reason}
            live.high_water = seq
            live.capture_error = None
            previous = live.view
            live.view = {"seq": seq, "jpeg": jpeg, "pid": pid, "window_id": window_id, "width": width, "height": height,
                         "screens": screens, "focus": focus, "views": views, "captured_at": captured_at, "pointer": pointer,
                         "changed": changed}  # None: compared with no other
            if previous and (previous["pid"], previous["window_id"]) != (pid, window_id):
                live.motion.clear()
                live.view_epoch += 1
                if live.notice and "transfer" in live.notice:
                    self._notice(live, "ready")
            elif previous and changed_rows:
                live.moved(seq, changed_rows)
            live.timings.count(turn=live.revision, frames_received=1)
            self._frames.notify_all()
            if not previous:
                self._announce()
        return 200, {"taken": True, "reason": None}

    def review_offer(self, text):
        """Only the user's confirmation may acquire the current view."""
        text = text.strip()
        if not text or len(text) > 2000 or forbids_live(text) or stops(text):
            return None

        def eligible(live):
            return (live is not None and not self._paused() and not live.turn
                    and not live.notice and not live.drafting and not live.draft_id)

        with self._lock:
            live = self._live
            if not eligible(live):
                return None
            bound = live.session_id, live.view_epoch, live.revision

        def propose():
            with self._lock:
                now = self._live
                if not eligible(now) or (now.session_id, now.view_epoch, now.revision) != bound:
                    return {"error": {"code": "live_view_changed"}}
                now.view_epoch += 1
                title = localized(self._language(), "将以下请求交给实时桌面协作？", "Send this request to Live Desktop Collaboration?",
                                  "この依頼をリアルタイムデスクトップ共同作業に送りますか？")
                if not now.config.chat:
                    title += localized(self._language(), "使用 API 单独计费。", " API usage is billed separately.", " API の利用料が別途かかります。")
                self._notice(now, "review", token=secrets.token_hex(12), label=title + "\n" + text, transfer=text)
                return {"status": "awaiting_user_confirmation", "effect": "not_executed"}
        return propose

    def _notice(self, live, code, **details):
        # Only the host may read a pending proposal: never publish its text.
        pending = code in ("lookingUp", "responding", "readingView", "acting", "yielding", "review")
        if live.drafting and not pending and not (code == "interrupted" and live.draft_stopped):
            code = "ready"  # any other code ends the recording on the bar
        live.notice = {"code": code, **details} if pending else None
        public = {} if code == "review" else {k: v for k, v in details.items() if k in ("token", "hint", "monitor")}
        if code == "acting" and "label" in details:
            public["private"] = True  # what she said is read from the panel
        if code == "ready":
            public |= {**({"answer": True} if live.answer else {}), **self._need(live)}
        self._publish("live.notice", {"session_id": live.session_id, "code": code, **public, **self._step(live)})
        self._announce()

    @staticmethod
    def _need(live):
        return {"need": live.need} if live.need else {}

    def _step(self, live):
        """Under _lock: what she is at, with the number that is new with each change; nothing while it may come to nothing."""
        turn = live.turn
        now = None if not turn or live.provisional() else {"stage": "reconnect", "since": live.lost_at} if live.reopening else turn.doing
        if now and now != live.step:
            live.steps += 1
            live.reactor.stage(now["stage"], live.view, turn.unseen)
        live.step = now
        return {"step": {"n": live.steps, **now}} if now else {}

    def _dismissed(self, live, revision):
        """The user closed one of her marks."""
        with self._lock:
            if live is self._live and not live.draft_id and revision == live.revision and not (live.turn and live.turn.acts):
                self._interrupt(live)
                self._notice(live, "ready")
                self._report_jobs(live)

    def _preview(self, live, text, heard, recent, count):
        """Asks for words still being spoken once they rest; nothing of the reply is carried out before they are the user's last."""
        with self._frames:
            def stale():
                return self._live is not live or count != live.drafts or not live.draft_id or live.dormant or self._paused()
            if self._frames.wait_for(stale, STABLE) or live.turn and not live.provisional():
                return
            self._interrupt(live, reason="words")
            try:
                self._request(live, text, spoken=heard, recent=recent, provisional=True)
            except ProviderError as error:
                self._notice(live, error.code)
                return
            journal = live.turn.journal
        self._user_turn(lambda: not journal.ended)

    def input(self, data):
        if data.get("phase") not in ("text", "confirm"):
            return self._input(data)
        with self._lock:
            live = self._live
            before = live and live.turn
            result = self._input(data)
            active = live and live is self._live and live.turn
            if result[0] != 200 or not active or active is before:
                return result
            journal = active.journal
        # Subscribers run outside the collaboration lock.
        self._user_turn(lambda: not journal.ended)
        return result

    def _input(self, data):
        with self._lock:
            live = self._live
            phase = data["phase"]
            if live is None or data["session_id"] != live.session_id or phase != "end" and self._paused():
                return 409, {"error": "no_session"}
            if phase == "panel":
                if live.notice:
                    return 200, {k: v for k, v in live.notice.items() if k != "transfer"}
                return 200, {**({"code": "answer", "token": live.request_id, "label": live.answer} if live.answer else {"code": "ready"}),
                             **self._need(live)}

            def awake():
                live.active = self._clock()
                if live.dormant and phase != "end":
                    live.dormant = False
                    self._acquire_view(live)
                    self._announce()
            if phase == "presence":
                awake()
                return 200, {"ok": True}
            request = data.get("request_id")
            if request and request in live.requests:
                if live.answer and live.request_id == request and not live.notice:
                    self._notice(live, "ready")
                return 200, {"ok": True}
            same = data.get("draft_id") == live.draft_id
            if live.drafting and (phase == "draft_begin" or phase == "text" and (same or "draft_id" not in data)):
                # The bar does either only once the take before is over: the word that it ended was lost.
                self._input({"session_id": live.session_id, "phase": "draft_ready" if same else "draft_discard", "draft_id": live.draft_id})
            turn = live.turn
            if phase == "aside":
                # The shell saw the user's own input.
                if not turn or not turn.acts or data["token"] != "character:" + turn.run_id:
                    return 409, {"error": "stale_turn"}
                turn.step_aside(data.get("kind"))
                return 200, {"ok": True}
            if phase == "interrupt":
                # Speech can have just cut this exact turn while the stop was on its way.
                target = turn or live.draft_turn
                if not target or data["token"] != target.input_id:
                    return 409, {"error": "stale_turn"}
                live.draft_stopped = live.draft_id is not None
                if turn:
                    self._interrupt(live, reason="stopped")
                self._notice(live, "interrupted")
                self._report_jobs(live)
                return 200, {"ok": True}
            if phase in ("confirm", "decline"):
                if not live.notice or "transfer" not in live.notice or live.notice["token"] != data.get("token") or turn or live.drafting:
                    return 409, {"error": "stale_review"}
                text = live.notice["transfer"]
                self._notice(live, "ready")
                return self._input({"session_id": live.session_id, "phase": "text", "text": text}) if phase == "confirm" else (200, {"ok": True})

            def accepted():
                self._announce()
                if request:
                    live.requests[request] = None
                return 200, {"ok": True}

            working = bool(turn) and not turn.journal.provisional
            draft = data.get("draft_id")
            if draft and phase != "draft_begin" and draft != live.draft_id:
                return 409, {"error": "stale_draft"}
            awake()
            if phase in ("text", "draft_begin") and self._voice() is not None:
                self._wake_voice()
            if phase == "draft_words":
                text = data["text"].strip()
                if live.draft_stopped or text == live.draft_words:
                    return accepted()
                live.draft_words, live.draft_at = text, time.monotonic()
                live.drafts += 1
                self._frames.notify_all()
                interrupt = stops(text) or working and interrupts_draft(text)
                if interrupt:
                    if working:
                        live.draft_turn = turn
                    live.voice_cut |= working
                    self._interrupt(live, keep_notes=False, reason="stopped")
                    self._notice(live, "interrupted")
                elif live.provisional():
                    self._interrupt(live, reason="words")
                if text and not interrupt and not live.draft_turn and not live.turn:
                    threading.Thread(target=self._preview, args=(live, text, live.draft_at, data.get("activity"), live.drafts), name="live-draft", daemon=True).start()
                return accepted()
            if phase in ("draft_ready", "draft_discard"):
                live.drafting = False
                if phase == "draft_discard":
                    if live.provisional():
                        self._interrupt(live, reason="discarded")
                        self._notice(live, "ready")
                    if live.turn:
                        live.heard = None  # she says more before the next request
                    if not working:
                        live.reactor.rest()
                    live.drop_draft()
                    self._frames.notify_all()
                self._report_jobs(live)
                return accepted()
            if phase == "text":
                text = data["text"].strip()
                if draft and live.draft_stopped:
                    # The final transcript raced the stop. Leave it in the bar for a manual send.
                    live.drop_draft()
                    self._report_jobs(live)
                    return 200, {"ok": False}
                if not stops(text):
                    spoken = live.draft_at if draft else None
                    if live.provisional():
                        # The same words may now refer to a different row in the same window.
                        if draft and text.rstrip(ENDING) == live.draft_words.rstrip(ENDING) and not turn.view_changed():
                            turn.journal.provisional = False
                            live.stopped = None
                            live.request_id = request
                            live.drop_draft()
                            if live.notice:
                                self._notice(live, **live.notice)  # the bar took no way to stop from the one sent while they spoke
                            self._frames.notify_all()
                            return accepted()
                        self._interrupt(live, reason="words")
                    if working and acknowledges(text) and turn.goes_on() and (turn.acts or live.heard is None):
                        live.request_id = request
                        live.heard = None
                        turn.journal.step("input", source="voice" if spoken is not None else "text", acknowledged=True)
                        live.drop_draft()
                        self._frames.notify_all()
                        self._report_jobs(live)
                        return accepted()
                    if live.turn:
                        live.request_id = request
                        self._cut_answer(live)
                        recent = "" if no_view(text) else self._activity(live, data.get("activity"))
                        live.turn.join(text, spoken, no_view(text), "; ".join(filter(None, (recent, self._unheard(live)))))
                        live.drop_draft()
                        return accepted()
                    cue = live.reactor.cue() if draft else None
                    cut = live.draft_turn if draft else None
                    live.drop_draft()
                    self._interrupt(live, reason="words")
                    live.request_id = request
                    self._request(live, text, spoken=spoken, recent=data.get("activity"), cut=cut)
                    if live.reactor.acknowledge(cue):
                        live.turn.journal.elapsed("submit_to_acknowledgement")
                    return accepted()
                if working or self._speaking() or draft and live.voice_cut:
                    live.voice_cut = False
                    self._interrupt(live, keep_notes=False, reason="stopped")
                    live.drop_draft()
                    self._notice(live, "interrupted")
                    self._report_jobs(live)
                    return accepted()
                if turn:
                    self._interrupt(live, keep_notes=False, reason="stopped")
                live.drop_draft()
                live.reactor.rest()
                if not stop_word(text):
                    self._notice(live, "interrupted")
                    return accepted()
            elif phase == "draft_begin":
                live.voice_cut = working or self._speaking()
                if live.provisional():
                    self._interrupt(live, reason="discarded")
                self._cut_answer(live)
                live.drop_draft()
                live.draft_id, live.drafting = draft, True
                live.reactor.listen(live.view if live.view and live.view["pid"] and not working else None,
                                    lambda: not working and not live.done.is_set() and not self._paused())
                return accepted()
        self._end(live, "stopped", cause="user" if phase == "end" else "stop_phrase")
        return 200, {"ok": True}

    def _activity(self, live, recent):
        """What the shell saw the user do, in words for the model, and where their pointer is."""
        recent, egress, told = recent or {}, self.egress(), []
        for event in recent.get("events", ()):
            text = event["kind"]
            for key in ("keys", "label", "role"):
                if value := event.get(key):
                    value = egress.observed(" ".join(value.splitlines()))
                    text += f" ({value})" if key == "role" else " " + json.dumps(value, ensure_ascii=False)
            told.append(f"{event['ago']:.1f} s ago {text}")
        view, pointer = live.view, recent.get("pointer")
        if view and pointer and contains(view["screens"][0], **pointer):
            told.append("pointer at ({}, {})".format(*pixel(view["screens"][0], view["views"][0], **pointer)))
        return "; ".join(told)

    def _cut_answer(self, live):
        heard = live.reactor.interrupt()
        if heard is not None:
            live.heard = heard

    @staticmethod
    def _unheard(live):
        """What the model is told, once, of an answer the user cut."""
        heard, live.heard = live.heard, None
        if heard is None:
            return ""
        return "cut your last answer off after hearing " + json.dumps(heard[-200:], ensure_ascii=False) if heard.strip() else \
            "cut your last answer off before hearing any of it"

    def _speaking(self):
        relay = self._voice()
        return relay is not None and relay.busy()

    def _interrupt(self, live, *, keep_notes=True, reason="revoked"):
        """Under _lock: the request at work ends, and what she says. reason "words": the user's words go on or are asked now."""
        live.active = self._clock()
        live.notice = None
        turn, live.turn = live.turn, None
        if turn:
            if turn.epoch is not None:
                if turn.journal.provisional:
                    live.unsaid = True
                else:
                    live.stopped = turn
            turn.cancel(reason)
        self._cut_answer(live)
        live.reactor.close(keep_notes=keep_notes, looking=reason == "words")
        live.answer = live.request_id = live.need = None
        live.revision += 1
        live.session.cut()
        self._acquire_view(live)
        self._frames.notify_all()

    def _taken_over(self, live):
        """Under _lock: the user worked on for so long that the request is theirs."""
        self._interrupt(live, reason="user_takeover")
        live.reactor.say(localized(self._language(), "接下来交给你。", "I'll leave the rest to you.", "続きはお任せします。"))
        self._notice(live, "ready")
        self._report_jobs(live)

    def _request(self, live, text, *, spoken=None, recent=None, provisional=False, cut=None):
        """Under _lock, with no request at work."""
        journal = Journal(self.trace, live.timings, live.revision, spoken, provisional)
        live.reactor.bind(journal)
        journal.step("input", source="voice" if spoken is not None else "text", model=live.model)
        self._acquire_view(live)
        unseen = no_view(text) or bool(cut and cut.unseen)
        if unseen:
            live.reactor.rest()
        told = "" if unseen else self._activity(live, recent)
        if cut:
            # A correction can turn into an unrelated question as the user edits it. Only the final words are a request.
            old = json.dumps("\n".join((cut.goal, *cut._words)), ensure_ascii=False)
            told = (told + "; " if told else "") + f"stopped request (context only, do not resume without being asked): {old}"
        if live.unsaid:
            live.unsaid = False
            told = "; ".join(filter(None, (told, "had not finished speaking when you last replied: nothing of that reply was carried out")))
        if live.stopped:
            done = ", ".join(step for step, why in live.stopped._steps if not why)
            how = "stopped you at" if live.stopped._cancelled.is_set() else "saw you break off in"
            told = "; ".join(filter(None, (told, how + " your reply to the last message: " +
                                           ("of its steps only these were carried out: " + done if done else "none of its steps is known to be carried out"),
                                           live.stopped._maybe())))
            if not provisional:
                live.stopped = None
        told = "; ".join(filter(None, (told, self._unheard(live))))
        live.task += 1
        live.need = None
        live.turn = Turn(self, live, text, journal, activity=told, unseen=unseen)
        if cut:
            live.turn._stopped.extend(cut._stopped)
            if cut._counted:
                live.turn._stopped.append(cut._counted.args[2])
        self._notice(live, "responding", token=live.turn.input_id, monitor=False)
        live.turn.start()

    def state(self):
        with self._lock:
            live = self._live
            state = self._state()
            if live and live.notice:
                state["panel_pending"] = True
            if live and live.answer:
                state["panel_answer"] = True
            # Queried by the host: never broadcast, persist or poll usage.
            if live:
                state |= {**self._step(live), **self._need(live)}
                state["usage"] = {"model": live.model, **live.timings.usage()}
            elif self._last_usage:
                state["usage"] = self._last_usage()
            return state

    def expire(self):
        """Seconds until the session on goes dormant for want of the user; None when none is on."""
        with self._lock:
            live = self._live
            if live is None:
                return None
            now = self._clock()
            self._report_jobs(live)
            if live.dormant or live.reopening:
                return IDLE_SECONDS
            waiting = live.turn and live.turn.waiting_for_words
            if live.drafting or live.turn and not (live.provisional() or waiting):
                live.active = now
                return 1
            left = live.active + IDLE_SECONDS - now
            if left > 0:
                return min(left, 1) if live.jobs else left
            # Decided and done under one lock hold: an action arriving meanwhile wakes it again.
            live.dormant = True
            live.dormancies += 1
            live.reactor.rest()
            if waiting:
                live.draft_turn = live.turn  # keep context for a later edit, never release the old input
                live.turn.frame = None
            if live.provisional() or waiting:
                self._interrupt(live, reason="idle")
            if live.notice and "transfer" in live.notice:
                self._notice(live, "ready")
            self._release_view(live)
            self._announce()
        LOG.info("live session dormant")
        return IDLE_SECONDS

    def _reconnect(self, live, said):
        """Goes on over a new connection, with what was said on the lost one."""
        try:
            session = open_session(live.model, live.config)
        except ProviderError as error:
            LOG.info("live session not reopened: %s", error.code)
            self._end(live, error.code if error.code in FATAL else "connection_failed")
            return
        with self._lock:
            if self._live is not live:
                session.close()
                return
            session.remember(said)
            live.session = live.retried = session
            live.reopening = False
            if live.turn and live.turn.epoch is not None:
                live.turn.reconnected()
            self._frames.notify_all()
            self._announce()
            if live.turn and live.notice:
                self._notice(live, **live.notice)
        threading.Thread(target=self._read, args=(live,), name="live-events", daemon=True).start()
        LOG.info("live connection reopened")

    def _refused(self, live, seq):
        """Under _lock: why a frame is not sent on, None when it is."""
        if self._paused():
            return "paused"
        if seq <= live.high_water:
            return "out_of_order"
        return None

    def _announce(self):
        state = self._state()
        if state != self._announced:
            self._announced = state.copy()
            self._publish("live", state)
            live = self._live
            if live and live.reopening and live.turn and live.notice:
                self._notice(live, **live.notice)  # to the shell "reconnecting" ends the request: this gives its stop back
        return state

    def _state(self):
        live = self._live
        if live is None:
            phase = "starting" if self._starting_scope else "idle" if not self._ended else \
                "stopped" if self._ended == "stopped" else "failed"
            return {"on": False, "wanted": False, "reason": "no_session", "ended": self._ended, "frame_side": OPENAI_SIDE,
                    "receiving": False, "phase": phase, "pending": 0,
                    **({"scope": self._starting_scope} if self._starting_scope else {})}
        reason = "paused" if self._paused() else None
        receiving = not reason and live.view is not None
        side, patches = live.config.chat.picture_limit if live.config.chat else (OPENAI_SIDE, None)
        notice = live.notice and live.notice["code"]
        phase = reason or ("reconnecting" if live.reopening and notice != "review" else notice) or (
            "dormant" if live.dormant else "listening" if live.drafting else "responding" if live.turn else "sharing" if receiving else "waiting")
        return {"on": True, "wanted": reason is None, "reason": reason, "ended": None,
                "receiving": receiving, "phase": phase, "pending": int(phase == "review"),
                **({"dormant": True} if live.dormant else {}),
                **({"capture_id": live.capture_id} if live.capture_id and not reason else {}),
                **({"display": live.display} if live.display and not reason else {}),
                **({"capture_error": live.capture_error} if live.capture_error == "capture_failed" else {}),
                "frame_side": side, **({"frame_patches": patches} if patches else {}), "scope": live.scope,
                "session_id": live.session_id,
                **({"watch_input": True} if plugins.on("computer_use") else {}),
                **({"page_text": True} if live.reactor.page_text else {})}

    def _read(self, live):
        session, reason, recovered = live.session, "protocol_error", False
        try:
            for event in session.events():
                if isinstance(event, Ended):
                    reason = event.reason
                    break
                recovered |= isinstance(event, ReplyEnd) and event.reason == "completed"
                with self._lock:
                    if self._live is not live or live.session is not session:
                        return
                    if live.turn and not self._paused():
                        live.turn.submit(event)
        except Exception:
            LOG.exception("live session events failed")
            reason = "provider_error"
        with self._lock:
            # response_failed ends a session whose replies fail one after another.
            again = self._live is live and reason not in (*FATAL, "response_failed") and not self._paused() and (live.retried is not session or recovered)
            if again:
                live.reopening, live.lost_at = True, time.time()
                self._announce()
        if again:
            LOG.info("live connection lost: %s", reason)
            session.close()
            threading.Thread(target=self._reconnect, args=(live, session.history()), name="live-reconnect", daemon=True).start()
        else:
            self._end(live, reason)

    def _watch(self, live):
        while True:
            left = self.expire()
            if left is None or live.done.wait(left):
                return

    def _end(self, live, reason, cause=None):
        with self._lock:
            if self._live is not live:
                return False
            seconds = int(self._clock() - live.started)
            self._live, self._ended = None, reason
            # The bill of a cancelled reply can come after the end.
            model, usage = live.model, live.timings.usage
            self._last_usage = lambda: {"model": model, **usage()}
            live.drop_view()
            live.done.set()
            turn, live.turn = live.turn, None
            if turn:
                turn.cancel(reason)
            self._release_view(live)
            self._frames.notify_all()
            live.reactor.close()
            self._announce()
        live.session.close()
        LOG.info("live session ended: %s", reason)
        LOG.info("live session summary: cause=%s ended=%s seconds=%d requests=%d dormant=%d", cause or reason, reason, seconds, live.task, live.dormancies)
        return True
