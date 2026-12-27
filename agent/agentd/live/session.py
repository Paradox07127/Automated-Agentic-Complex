from collections import OrderedDict, deque
from dataclasses import dataclass, replace
import json
import logging
import re
import secrets
import threading
import time

from brain.egress import EgressPolicy
from brain.language import SUPPORTED
from infra import plugins
from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live.desktop import Desktop, Refused, edit_anchor, window_only
from live.form import Form, parse as form_of, partial_form
from live.guidance import localized, progress, takeover_reply
from live.geometry import changes, overlaps
from live.intent import Destination, destination, may_forbid_view, no_view, stop_word, stops, takes_over, targeted
from live.journal import Journal
from brain.request_bounds import forbids_live, outside
from live.metrics import Timings
from live.record import REFUSED, UNKNOWN
from live.turn import HERS, VIEW_WAIT, Turn, message
from live.provider import Activity, CLOUD, Config, Ended, Event, FATAL, ProviderError, ReplyEnd, open_session
from live.reactor import Reactor

LOG = logging.getLogger(__name__)
IDLE_SECONDS = 60
FRAME_SIDE = 2560  # long side, in pixels, of the frames the shell sends at most
FRAMES_KEPT = 64
OPENING = 5  # seconds after a step of hers in which a window that comes to the front counts as opened by it
PROMPT = ("The user started an explicit session to work together on {scope}. Only respond to their requests. "
          "Answer briefly in {language}. For a visible target use the latest picture's pixels. "
          "Black areas may be private windows or gaps between displays. Never infer their contents.")
QUEUE = 8
STABLE = .25  # seconds the recognizer leaves a draft unchanged
ENDING = "。！？!?.,，、…；;：: \t\r\n"
SEEN_AS_ACT = "idle. The assistant that sees the screen takes this request for something the user tells it to do on the computer"
QUESTION = re.compile(r"[?？]|\b(what|where|when|why|who|which|how)\b|什么|怎么|多少|哪|谁|吗|何|どう|どこ|どれ|ですか", re.I)


def clock():
    """Seconds, those the computer sleeps counted: time.monotonic counts them on Windows only."""
    return time.clock_gettime(time.CLOCK_MONOTONIC) if hasattr(time, "clock_gettime") else time.monotonic()


@dataclass(frozen=True)
class Decision:
    """Where a request goes. target: what the request only opens or searches; bans: what the user told her not to do; each_step: they
    want to be asked before each step, None: they say nothing of it."""
    mode: str
    view: bool
    by: str
    ms: int | None = None
    handoff: bool = False
    many: bool = False
    target: Destination | None = None
    bans: tuple = ()
    each_step: bool | None = None
    form: Form | None = None


@dataclass
class _Pending:
    carry: Turn | None
    moved: bool
    epoch: int
    decided: Decision | None = None


def _local(text):
    """What needs no router; None for every other request."""
    if form := form_of(text):
        return Decision("act", True, "local", form=form)
    target = destination(text)
    return Decision("act", False, "local", target=target) if target else None


def _decision(text, answer, ms):
    """answer: the router's to text; without one she looks and answers, and never acts. A picture the user forbids is never sent."""
    route = answer["route"] if answer else "ask"
    by = "user" if no_view(text, act=route == "act") else "model" if answer else "fallback"
    if route not in ("act", "handoff"):
        view = route != "ask" or answer is None or answer["view"]
        return Decision("ask" if by == "user" else route, view and by != "user", by, ms, each_step=answer and answer.get("each_step"))
    target = answer.get("target") if route == "act" else None
    return Decision("act", route == "act" and not target and by != "user", by, ms, handoff=route == "handoff",
                    many=answer.get("steps") == "many", target=target, bans=tuple(answer.get("bans", ())),
                    each_step=answer.get("each_step"))


def _routed(router, text, state, draft=None):
    """Off the lock: (the router's answer with its target checked on this computer, or None; the milliseconds it took)."""
    started = time.monotonic()
    answer = router.route(text, state, router.budget, draft=draft) if router else None
    ms = round((time.monotonic() - started) * 1000)
    if answer and answer.get("target"):
        answer = {**answer, "target": targeted(text, **answer["target"])}
    return answer, ms


class _Live:
    def __init__(self, session, reactor, now, scope, config, model, router):
        self.config, self.timings, self.model = config, config.timings, model
        self.receipts = []
        self.takeover = []
        self.jobs = {}
        self.notice = None
        self.view_epoch = 0
        self.activity = None
        self.capture_id = None
        self.display = None  # the bounds of the display the model chose as the large view; None: the pointer's
        self.waiting = None  # the turn until routing and the first required picture are ready
        self.answer = self.request_id = None
        self.requests = {}  # IDs in submission order. A late delivery must not become a fresh turn.
        self.scope = scope
        self.drafting = False  # the user is speaking a draft
        self.drop_draft()
        self.asides = {}
        self.side_answer = None
        self.attending = False
        self.moves = []  # (edit_anchor before, after) of each step of hers since the last draft began
        self.stepped = float("-inf")  # monotonic time of her last input or launch
        self.session, self.reactor = session, reactor
        self.session_id = secrets.token_hex(12)
        self.high_water = -1
        self.capture_error = None
        self.started = self.active = now
        self.dormant = self.offline = False
        self.reopening = False
        self.held = None  # the user's last words while a new provider connection opens
        self.lost = None  # while a connection lost during the session reopens: [the turn it cut, character] at the loss
        self.retried = None
        self.queued = deque()
        self.routing = {}  # in speech order: ticket -> (operation spoken to, arguments ready to place)
        self.last = None
        self.pixels = None
        self.frames = OrderedDict()
        self.done = threading.Event()
        self.revision = 0
        self.turn = None
        self.router = router
        self.voice_cut = False
        self.writes = []
        self.task = 0
        self.turns = self.dormancies = 0
        self.each_step = False  # the user wants to be asked before each step, until they take it back

    def new_request(self):
        for write in self.writes:
            if write.state == UNKNOWN:
                write.state, write.lost = REFUSED, True
        self.task += 1

    def advance(self, heard=None):
        if self.side_answer and self.side_answer[0] not in self.asides:
            self.side_answer = None
        self.answer = self.request_id = None
        self.revision += 1
        self.session.interrupt(heard, keep_asides=bool(self.asides))

    def drop_view(self):
        self.frames.clear()
        self.last = self.pixels = None
        self.activity = self.draft_activity = None
        self.view_epoch += 1

    def cancel_turn(self, reason):
        turn, self.turn = self.turn, None
        if self.waiting:
            self.waiting.journal.step("end", "cancelled", reason=reason)
            self.waiting = None
        elif turn:
            self.receipts = [dict(e) for e in turn.receipts]
            turn.cancel(reason)

    def drop_draft(self):
        self.voice_anchor = self.draft_id = self.draft_target = None
        self.draft_activity = None
        self.draft_words = ""
        self.draft_at = 0  # monotonic seconds of the latest words, zero when only final text arrived
        self.draft_route = self.draft_carry = None
        self.draft_blind = False

    @property
    def foreground(self):
        return self.turn or self.waiting

    @property
    def answer_id(self):
        if self.side_answer and self.side_answer[2] == next(reversed(self.requests), None):
            return self.side_answer[2]
        return self.request_id

    def provisional(self):
        return self.foreground and self.foreground.journal.provisional

    def opening(self):
        return time.monotonic() - self.stepped < OPENING

    def drop_queue(self):
        self.queued.clear()
        self.routing.clear()


class LiveSessions:
    """voice() -> the relay to voice a reply on, None to show it only. router(key) -> its Router or None. reply_language() -> the
    language code the replies keep to, None to follow the user's."""

    def __init__(self, guide, publish, paused, provider, language, voice, clock=clock,
                 api_key=lambda: "", chat=lambda: None, character=lambda: "", controller=lambda: None, wake_voice=lambda: None,
                 appearance=lambda: "game", trace=None, user_turn=lambda active: None,
                 router=lambda key: None, secure_input=lambda: False, window_blocked=lambda window_id: None,
                 egress=EgressPolicy, speech_cancelled=lambda speech_id, reason: None, reply_language=lambda: None):
        self._router = router
        self._reply_language = reply_language
        self._speech_cancelled = speech_cancelled
        self.egress = egress
        self._user_turn = user_turn
        self.trace = trace
        self._appearance = appearance
        self._wake_voice = wake_voice
        self.blacklist = None
        self._secure_input = secure_input
        self._window_blocked = window_blocked
        self._api_key, self._chat, self._character = api_key, chat, character
        self._controller = controller
        self._opening = None
        self._guide, self._publish, self._paused = guide, publish, paused
        self._provider, self._language, self._voice, self._clock = provider, language, voice, clock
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
        """jobs: None while a job runs, its state until reported, "reported" for one waiting on the user."""
        self._dequeue(live)
        if live.foreground or live.draft_id or not live.jobs or self._paused():
            return
        for ident, state in list(live.jobs.items()):
            if state is None or state == "reported":
                continue
            if state == "waiting_user":
                live.jobs[ident] = "reported"
            else:
                del live.jobs[ident]
            if state == "cancelled":
                continue
            code = {"succeeded": "job_done", "waiting_user": "job_waiting"}.get(state, "job_failed")
            live.reactor.say(message(code, self._language()))

    def _dequeue(self, live):
        while live.queued and not (live.foreground or live.draft_id or live.notice or
                                   live.dormant or live.reopening or live.done.is_set() or self._paused()):
            goal, request, decided, spoken, anchor, began, activity, carry = live.queued.popleft()
            self._renew(live)
            live.request_id = request
            try:
                self._request(live, goal, "auto", spoken=spoken, anchor=anchor, decided=decided, began=began,
                              activity=activity, carry=carry)
            except ProviderError as error:
                self._failed(live, error, dequeue=False)

    def _failed(self, live, error, dequeue=True):
        """Under _lock."""
        live.session.finish(live.revision)
        live.reactor.end()
        self._notice(live, error.code)
        if dequeue:
            self._dequeue(live)

    def _abandon(self, live, journal, outcome, reason, notice):
        """Under _lock."""
        live.activity = None
        live.session.finish(live.revision)
        live.reactor.end()
        journal.step("end", outcome, reason=reason)
        self._notice(live, notice)
        self._report_jobs(live)

    def _renew(self, live):
        live.new_request()
        live.takeover = []
        if live.foreground:
            self._interrupt(live, keep_queue=True)
        else:
            live.advance()

    def _during(self, live, goal, request, accepted, spoken, anchor, activity):
        if len(live.queued) + len(live.routing) >= QUEUE:
            return 409, {"error": "queue_full"}
        if spoken is not None:
            live.drop_draft()
        began = time.time() * 1000
        ticket = object()
        live.routing[ticket] = live.turn, None
        line = outside(live.turn.goal)[:80]
        state = "operating: " + line if line else "operating"
        threading.Thread(target=self._triage, args=(live, goal, state, request, ticket, spoken, anchor, activity, began),
                         name="live-route", daemon=True).start()
        return accepted()

    def _triage(self, live, goal, state, request, ticket, spoken, anchor, activity, began):
        answer, route_ms = (None, None) if form_of(goal) else _routed(live.router, goal, state)
        with self._frames:
            if self._live is not live or ticket not in live.routing:
                return
            args = goal, request, answer, route_ms, spoken, anchor, activity, began
            origin, _ = live.routing[ticket]
            live.routing[ticket] = origin, args
            self._frames.notify_all()
            if answer and answer["route"] == "stop":
                self._place(live, origin, *args)
                return
            while live.routing:
                first = next(iter(live.routing))
                origin, ready = live.routing[first]
                if not ready:
                    break
                del live.routing[first]
                try:
                    self._place(live, origin, *ready)
                except ProviderError as error:
                    self._failed(live, error)

    def _place(self, live, origin, goal, request, answer, route_ms, spoken, anchor, activity, began):
        """Under _lock. answer: the router's; without one the request waits for her work."""
        acting = live.turn is not None and live.turn.mode == "act"
        if activity and activity.epoch != live.view_epoch:
            activity = None
        route = answer["route"] if answer else None
        when = answer.get("when", "now") if route in ("act", "handoff") else "after"
        if route == "stop":
            live.drop_queue()
            if live.foreground or live.asides or self._speaking():
                self._interrupt(live, keep_notes=False, reason="stopped")
                self._notice(live, "interrupted")
            self._report_jobs(live)
            return
        if when == "now" and origin is None:
            return
        if when == "instead" and origin:
            # Later words may still be routing against the operation this request replaces.
            for ticket, (other, ready) in live.routing.items():
                if other and other.task == origin.task:
                    live.routing[ticket] = None, ready
            live.queued = deque(item for item in live.queued if not item[-1] or item[-1].task != origin.task)
        decided = answer and _decision(goal, answer, route_ms)
        if decided and decided.each_step is not None and not decided.handoff:
            live.each_step = decided.each_step
            if acting:
                live.turn.each_step = live.each_step
            decided = replace(decided, each_step=None)
        if acting and route in ("ask", "guide"):
            journal = Journal(self.trace, spoken=spoken)
            journal.step("route", mode=route, route_ms=route_ms)
            live.asides[journal.id] = journal
            live.side_answer = journal.id, "", request
            live.session.aside(journal.id, goal, activity, view=answer["view"] and decided.view)
            return
        if when == "now" and acting and live.turn.task == origin.task:
            live.request_id = request
            live.activity = activity
            live.turn.join(goal, decided, spoken, anchor, began)
            return
        if when != "instead" or live.draft_id or live.reopening:
            carry = origin if when == "now" else None
            live.queued.append((goal, request, decided, spoken, anchor, began, activity, carry))
            turn = live.turn
            if acting and live.notice and live.notice["code"] == "acting" and live.notice.get("token") == turn.input_id:
                # The shell keeps watching for the user's input only through an acting notice with this token.
                self._notice(live, "acting", token=turn.input_id,
                             hint=message("queued", self._language()).format(n=len(live.queued)))
            self._dequeue(live)
            return
        self._renew(live)
        live.request_id = request
        self._request(live, goal, "auto", spoken=spoken, anchor=anchor, decided=decided, began=began, activity=activity)

    def test_connection(self):
        """Sends no character prompt, user words or capture."""
        with self._lock:
            if self._live is not None or self._opening is not None:
                return 409, {"error": "already_sharing"}
            self._opening = ticket = object()
        try:
            key = self._api_key()
            if not key and (chat := self._chat()):
                chat.test()
            else:
                session = open_session(self._provider(), Config("", key))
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

    def start(self, scope="display"):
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
            name = self._provider()
            key = self._api_key() if name in CLOUD else ""
            chat = self._chat() if name in CLOUD and not key else None
            name = chat.name if chat else name
            prompt = PROMPT.format(language=SUPPORTED.get(self._reply_language(), "the user's language"),
                                   scope="the large display under the cursor and smaller read-only previews"
                                   if scope == "display" else "the front window; the rest of its display is black")
            prompt += f" Use {SHORTCUT_MODIFIER} for primary keyboard shortcuts on this computer."
            character = self._character()
            if character:
                prompt += f" You are the user's desktop companion {character}."
            try:
                controller = self._controller()
                config = Config(prompt, key, Timings(controller.server.usage if controller and not chat else None, name),
                                self._appearance() == "page", chat)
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
                                          config.page_text, measure, lambda: live.drafting, self._speech_cancelled),
                         self._clock(), scope, config, name, chat.router() if chat else self._router(key))
            with self._lock:
                if self._opening is not ticket or self._paused():
                    failure = "paused"
                    session.close()
                    if live.router:
                        live.router.close()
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
        if live.capture_id:
            return
        live.capture_error = None
        live.capture_id = secrets.token_hex(12)

    def _show_display(self, live, bounds):
        """Under _lock: the next picture has the display at bounds (None: the pointer's) as its large view."""
        live.display = bounds
        live.drop_view()
        live.session.invalidate()
        self._announce()

    def _release_view(self, live):
        if live.capture_id:
            live.capture_id = live.display = None
            live.drop_view()
            live.session.invalidate()
            self._frames.notify_all()

    def invalidate(self, session_id=None, seq=None, error=None, capture_id=None):
        with self._lock:
            live = self._live
            if live is None or session_id is not None and live.session_id != session_id:
                return False
            if capture_id is not None and capture_id != live.capture_id:
                return False
            if seq is not None:
                if seq <= live.high_water:
                    return False
                live.high_water = seq
            turn = live.turn
            interrupted = turn is not None and turn.frame is not None or \
                live.waiting is not None and live.notice["code"] == "readingView"
            if error == "permission_denied" or \
                    error == "capture_failed" and interrupted:
                return self._end(live, error)
            if error and error != "blocked":
                live.capture_error = error
            live.drop_view()
            recording = live.draft_id is not None and (turn is not None or live.opening())
            if live.draft_id and error:
                interrupted, recording = True, False
                live.drafting = False
                live.drop_draft()
            elif recording:
                hers = not turn.aside and (turn.sent or live.opening()) if turn else live.opening()
                live.voice_anchor = HERS if hers else None
                if hers:
                    live.draft_target = None
            live.session.invalidate()
            if interrupted and turn and not error and not self._paused() and (turn.mode == "act" or not turn._parts):
                live.reactor.unmark_all()
                turn.restart("picture")
            elif interrupted:
                self._interrupt(live, keep_notes=False, reason=error or "view_changed")
                live.takeover = []
                self._notice(live, "ready" if recording else error or "interrupted")
            elif live.notice and "transfer" in live.notice:
                self._notice(live, "ready")
            self._announce()
            self._frames.notify_all()
            return True

    def frame(self, seq, jpeg, width, height, window_id, captured_at, screens, views, focus=None, pid=None, session_id=None,
              regions=None, gap=False, capture_id=None, chosen=False):
        with self._lock:
            self.expire()  # the wait of _watch stands still while the computer sleeps
            live = self._live
            if live is None or session_id is not None and live.session_id != session_id:
                return 409, {"error": "no_session"}
            if live.dormant or capture_id is not None and capture_id != live.capture_id or \
                    (screens[0] if chosen else None) != live.display:
                return 200, {"taken": False, "reason": "stale_capture"}
            reason = self._refused(live, seq, window_id)
            if reason is not None:
                if reason != "out_of_order":
                    self.invalidate(session_id, error=reason)
                return 200, {"taken": False, "reason": reason}
            live.high_water = seq
            live.capture_error = None
            geometry = (pid, window_id, width, height, screens, focus, views)
            if live.last and live.frames[live.last[0]]["geometry"] != geometry:
                self.invalidate(session_id)
                if capture_id is not None and capture_id != live.capture_id:
                    return 200, {"taken": False, "reason": "stale_capture"}
            previous = live.frames[live.last[0]] if live.last else None
            same = previous and not gap and live.pixels == jpeg
            picture = previous["picture"] if same else seq
            live.pixels = jpeg
            live.frames[seq] = {"seq": seq, "changes": changes(previous, regions, seq, same),
                                "picture": picture, "pid": pid, "window_id": window_id, "width": width, "height": height,
                                "screens": screens, "focus": focus, "views": views,
                                "captured_at": captured_at, "geometry": geometry}
            while len(live.frames) > FRAMES_KEPT:
                live.frames.popitem(last=False)
            live.last = (seq, (pid, window_id))
            live.timings.count(turn=live.revision, frames_received=1)
            self._frames.notify_all()
            live.session.frame(seq, jpeg, width, height, screens, views)
            if not previous:
                if live.drafting and pid:
                    self._follow_opened(live, seq)
                self._announce()
        return 200, {"taken": True, "reason": None}

    def _follow_opened(self, live, seq):
        """Under _lock. seq: the first picture of a window under a recording."""
        frame, anchor = live.frames[seq], live.voice_anchor
        if anchor and anchor != HERS and not live.turn and live.opening():
            target = anchor[0] if isinstance(anchor, tuple) else anchor
            if any(target[k] != frame[k] for k in ("pid", "window_id")):
                live.voice_anchor, live.draft_target = HERS, None
        if live.voice_anchor == HERS:
            threading.Thread(target=self._pin_edit, args=(live, live.draft_id, frame, live.view_epoch),
                             name="live-voice-target", daemon=True).start()

    def review_offer(self, text):
        """Only the user's confirmation may acquire the current view."""
        text = text.strip()
        if not text or len(text) > 2000 or forbids_live(text) or takes_over(text) or stops(text):
            return None

        def eligible(live):
            return (live is not None and not self._paused() and not live.foreground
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
                title = localized(self._language(), "将以下请求交给实时桌面协作？使用 API 单独计费。",
                                  "Send this request to Live Desktop Collaboration? API usage is billed separately.",
                                  "この依頼をリアルタイムデスクトップ共同作業に送りますか？ API の利用料が別途かかります。")
                self._notice(now, "review", token=secrets.token_hex(12), label=title + "\n" + text, transfer=text)
                return {"status": "awaiting_user_confirmation", "effect": "not_executed"}
        return propose

    def _notice(self, live, code, **details):
        # Only the host may read a pending proposal: never publish its text.
        progress = code in ("lookingUp", "readingResult", "responding")
        if progress and live.turn:
            details["token"] = live.turn.input_id
        pending = progress or code in ("readingView", "acting", "yielding", "review", "manual")
        if code == "acting" and live.side_answer and live.side_answer[1]:
            # The last line is the step's, also while it has none.
            details["label"] = live.side_answer[1] + "\n" + (details.pop("label", None) or details.pop("hint", None) or "")
        if live.drafting and not pending:
            code = "ready"  # any other code ends the recording on the bar
        live.notice = {"code": code, **details} if pending else None
        public = {} if code in ("review", "manual") else {k: v for k, v in details.items() if k in ("token", "hint", "monitor")}
        if code == "acting" and "label" in details:
            public["private"] = True  # names an app, a site or the request: the shell reads it from the panel phase
        if live.answer and code == "ready":
            public["answer"] = True
        self._publish("live.notice", {"session_id": live.session_id, "code": code, **public})
        self._announce()

    def _new_picture(self, turn, after, timeout):
        with self._frames:
            live = turn.live
            sequence, captured = after
            def fresh():
                # Coarse clocks can give two captures and a press the same time: a later sequence is required too.
                return not turn.current() or turn.changed or live.last and live.last[0] > sequence and \
                    live.frames[live.last[0]]["captured_at"] >= captured
            if self._frames.wait_for(fresh, timeout) and turn.current() and not turn.changed:
                return live.frames[live.last[0]]
            return None

    def _dismissed(self, live, revision):
        with self._lock:
            if live is self._live:
                if live.draft_id or revision != live.revision:
                    live.session.dismissed()
                    return
                self._interrupt(live, keep_notes=True)
                live.session.dismissed()
                self._notice(live, "ready")

    def _preview(self, live, text, heard, epoch, draft):
        decided = _local(text)
        if not decided:
            if partial_form(text):
                return
            answer, ms = _routed(live.router, text, "idle", draft)
            if answer and answer["route"] == "stop":
                return
            decided = _decision(text, answer, ms)
        with self._frames:
            def stale():
                return self._live is not live or heard != live.draft_at or live.dormant or live.reopening or self._paused()

            if stale():
                return
            previous, live.draft_route = live.draft_route, (heard, decided)
            if (not previous or previous[1].mode != decided.mode) and self._frames.wait_for(stale, heard + STABLE - time.monotonic()):
                return
            if decided.view and live.view_epoch != epoch or live.turn and live.turn.mode == "act":
                return
            if not live.draft_carry:
                live.new_request()
                self._interrupt(live, keep_queue=True)
            try:
                self._request(live, text, "auto", spoken=heard, anchor=live.voice_anchor, decided=decided,
                              provisional=True, carry=live.draft_carry, activity=live.draft_activity)
            except ProviderError as error:
                self._failed(live, error)
                return
            journal = live.foreground.journal
        self._user_turn(lambda: not journal.ended)

    def input(self, data):
        if data.get("phase") not in ("text", "confirm"):
            return self._input(data)
        with self._lock:
            live = self._live
            before = live and live.foreground
            result = self._input(data)
            active = live and live is self._live and live.foreground
            if result[0] != 200 or not active or active is before:
                return result
            journal = active.journal
        # Subscribers run outside the collaboration lock.
        self._user_turn(lambda: not journal.ended)
        return result

    def _input(self, data, activity=None):
        with self._lock:
            live = self._live
            if live is None or data["session_id"] != live.session_id or \
                    data["phase"] != "end" and self._paused():
                return 409, {"error": "no_session"}
            mode, phase = data["mode"], data["phase"]
            if phase == "panel":
                if live.notice:
                    return 200, {k: v for k, v in live.notice.items() if k != "transfer"}
                if live.answer:
                    label = live.answer
                    if live.side_answer:
                        label = "\n".join(filter(None, (label, live.side_answer[1])))
                    return 200, dict(code="answer", token=live.answer_id, label=label)
                return 200, {"code": "ready"}
            if phase == "dismiss":
                if not live.notice or live.notice["code"] != "manual" or live.notice["token"] != data["token"]:
                    return 409, {"error": "stale_turn"}
                self._notice(live, "ready")
                self._dequeue(live)
                return 200, {"ok": True}
            live.active = self._clock()
            if live.dormant and phase != "end":
                self._wake(live)
            if phase == "presence":
                return 200, {"ok": True}
            if "activity" in data:
                received = time.monotonic()
                data = data.copy()
                recent = data.pop("activity")
                events = []
                egress = self.egress()
                for event in recent.get("events", ()):
                    description = event["kind"]
                    for key in ("keys", "label", "role"):
                        if value := event.get(key):
                            value = egress.observed(" ".join(value.splitlines()))
                            description += f" ({value})" if key == "role" else " " + json.dumps(value, ensure_ascii=False)
                    events.append(Event(event["ago"], description))
                activity = Activity(tuple(events), recent.get("pointer"), received, live.view_epoch)
            if live.reopening and phase in ("text", "interrupt"):
                if phase == "text" and not stops(data["text"].strip()):
                    live.held = data, activity
                    return 200, {"ok": True}
                if live.held or live.queued or live.routing or live.lost and live.lost[0]:
                    if live.lost:
                        live.lost[0] = None
                    live.held = None
                    live.drop_queue()
                    self._notice(live, "interrupted")
                    return 200, {"ok": True}
                if phase == "interrupt":
                    return 200, {"ok": True}
            if phase in ("interrupt", "aside"):
                turn, notice = live.turn, live.notice or {}
                # A late event from a previous response must not interrupt a newer question or review.
                if phase == "aside":
                    # The shell saw the user's own input: only what acts now or will act yields to it.
                    active = live.foreground
                    if not active or data["token"] != "character:" + active.run_id or \
                            notice.get("code") not in ("acting", "yielding", "readingView"):
                        return 409, {"error": "stale_turn"}
                    if turn and turn.yields:
                        turn.step_aside()
                        self._notice(live, "yielding", token=turn.input_id)
                        return 200, {"ok": True}
                elif data["token"] != notice.get("token") if live.waiting else \
                        not turn or turn.review_id or data["token"] != turn.input_id:
                    return 409, {"error": "stale_turn"}
                self._interrupt(live, reason="user_takeover")
                if turn and turn.mode == "act":
                    live.takeover = live.receipts
                    live.session.feedback(live.revision, live.receipts + [{"skipped": "user_takeover"}])
                self._notice(live, "interrupted")
                return 200, {"ok": True}
            if phase in ("text", "draft_begin") and self._voice() is not None:
                self._wake_voice()
            if phase in ("confirm", "decline"):
                if live.notice and "transfer" in live.notice:
                    if live.notice["token"] != data.get("token") or "text" in data or live.turn or live.drafting:
                        return 409, {"error": "stale_review"}
                    text = live.notice["transfer"]
                    self._notice(live, "ready")
                    if phase == "decline":
                        return 200, {"ok": True}
                    return self._input({"session_id": live.session_id, "phase": "text", "mode": "auto", "text": text})
                turn = live.turn
                if not turn or not turn.review_id or data.get("token") != turn.review_id:
                    return 409, {"error": "stale_review"}
                if "text" in data:
                    if phase != "confirm" or turn.review_text is None:
                        return 409, {"error": "stale_review"}
                    turn.review_text = data["text"]
                turn.review_id = None
                turn.approved = phase == "confirm"
                if turn.approved:
                    turn.input_id = secrets.token_hex(12)
                    self._notice(live, "acting", token=turn.input_id)
                turn.reviewed.set()
                return 200, {"ok": True}
            request = data.get("request_id")
            if request and request in live.requests:
                if live.answer and live.answer_id == request and not live.notice:
                    self._notice(live, "ready")
                return 200, {"ok": True}

            def accepted():
                self._announce()
                if request:
                    live.requests[request] = None
                return 200, {"ok": True}

            draft = data.get("draft_id")
            if draft and phase != "draft_begin" and draft != live.draft_id:
                return 409, {"error": "stale_draft"}
            if phase == "draft_words":
                text = data["text"].strip()
                if text == live.draft_words and (not live.provisional() or activity is None or activity == live.draft_activity):
                    live.draft_activity = activity or live.draft_activity
                    return accepted()
                live.draft_activity = activity
                live.draft_words, live.draft_at = text, time.monotonic()
                live.draft_blind = may_forbid_view(text)
                self._frames.notify_all()
                if stops(text):
                    live.held = None
                    live.voice_cut |= bool(live.foreground or live.lost)
                    self._interrupt(live, keep_notes=False, reason="stopped")
                    self._notice(live, "interrupted")
                    return accepted()
                if live.provisional():
                    if live.turn:
                        live.draft_carry = live.turn
                    self._interrupt(live, reason="words", keep_queue=True)
                if text and not takes_over(text) and not (live.turn and live.turn.mode == "act" or live.reopening):
                    threading.Thread(target=self._preview, args=(live, text, live.draft_at, live.view_epoch, draft),
                                     name="live-route", daemon=True).start()
                return accepted()
            if phase in ("draft_ready", "draft_discard"):
                if live.drafting:
                    live.drafting = False
                    self._guide.glance(live.reactor, None)
                if phase == "draft_discard":
                    if live.provisional():
                        self._interrupt(live, reason="discarded", keep_queue=True)
                        self._notice(live, "ready")
                    live.reactor.rest()
                    live.drop_draft()
                self._report_jobs(live)
                return accepted()
            if phase == "text":
                if live.drafting:
                    return 409, {"error": "recording"}
                text = data["text"].strip()
                stop = stops(text)
                # After a step of hers its anchor follows the focus, and refuses only a move of the user's.
                changed = bool(draft) and live.draft_target is not None and data.get("target") != live.draft_target and \
                    not (live.moves and live.voice_anchor)
                window = {k: live.draft_target[k] for k in ("pid", "window_id")} if changed else None
                moved = changed and "target" in data and any(data["target"][k] != window[k] for k in window)
                if draft and live.voice_anchor == HERS and "focus_id" in data.get("target", {}):
                    live.voice_anchor = data["target"]  # the recording ended before the window she opened was read
                spoken = live.draft_at if draft else None
                if not stop:
                    same = draft and text.rstrip(ENDING) == live.draft_words.rstrip(ENDING)
                    if same and activity is None:
                        activity = live.draft_activity
                    carry = live.draft_carry if draft else None
                    decided = live.draft_route[1] if same and not moved and live.draft_route and live.draft_route[0] == spoken else None
                    if changed and (found := _local(text)) and (moved or found.form):
                        return 409, {"error": "stale_draft"}
                    takeover = takes_over(text)
                    provisional = live.provisional()
                    if provisional:
                        if same and not moved and not takeover and activity == live.draft_activity:
                            live.foreground.journal.provisional = False
                            live.activity = activity
                            live.request_id = request
                            if changed:
                                live.foreground._anchor = window
                            if live.turn:
                                live.each_step = live.turn.each_step
                                if live.turn.serial:
                                    live.session.accept()
                            live.drop_draft()
                            self._frames.notify_all()
                            return accepted()
                        if draft and live.turn:
                            carry = live.turn
                    # A click needs only the window. Text needs the caret too, which moved or could not be read.
                    anchor = window or live.voice_anchor if draft else None
                    was_acting = not provisional and live.turn and live.turn.mode == "act"
                    if was_acting and not takeover:
                        return self._during(live, text, request, accepted, spoken, anchor, activity)
                    cue = live.reactor.cue() if draft else None
                    live.drop_draft()
                    if not carry:
                        live.new_request()
                    if not carry or live.foreground:
                        self._interrupt(live, reason="words" if provisional else "revoked", keep_queue=True)
                    live.request_id = request
                    if takeover:
                        live.drop_queue()
                        self._acknowledge(live, live.receipts if was_acting else live.takeover)
                        return accepted()
                    live.takeover = []
                    self._request(live, text, mode, spoken=spoken, anchor=anchor, moved=moved, carry=carry,
                                  decided=decided, activity=activity)
                    if live.reactor.acknowledge(cue):
                        live.foreground.journal.elapsed("submit_to_acknowledgement")
                    return accepted()
                live.drop_queue()
                if live.foreground or live.asides or self._speaking() or draft and live.voice_cut:
                    live.voice_cut = False
                    self._interrupt(live, keep_notes=False, reason="stopped")
                    live.drop_draft()
                    self._notice(live, "interrupted")
                    self._report_jobs(live)
                    return accepted()
                live.drop_draft()
                if not stop_word(text):
                    return accepted()
            elif phase != "end":
                if live.drafting:
                    return 409, {"error": "recording"}
                turn = live.turn or live.lost and live.lost[0]
                was_acting = turn and turn.mode == "act"
                live.voice_cut = bool(live.foreground) or self._speaking()
                if live.provisional():
                    self._interrupt(live, reason="discarded", keep_queue=True)
                live.reactor.interrupt()
                live.drop_draft()
                live.draft_id, live.draft_target = draft, data.get("target")
                live.moves = []
                live.drafting = True
                target = live.draft_target
                frame = live.frames[live.last[0]] if was_acting and live.last else \
                    target and {**target, "focus": target["bounds"]}
                if data.get("unbound"):
                    frame = None
                live.reactor.listen(frame, lambda: not was_acting and not live.done.is_set() and not self._paused())
                if frame and frame["pid"] and plugins.on("computer_use"):
                    if frame.get("focus_id") and not was_acting:
                        # The draft's end must report the same focused element: only a confirmed write reads it.
                        live.voice_anchor = frame
                    else:
                        threading.Thread(target=self._pin_edit, args=(live, draft, frame),
                                         name="live-voice-target", daemon=True).start()
                return accepted()
        self._end(live, "stopped", cause="user" if phase == "end" else "stop_phrase")
        return 200, {"ok": True}

    def _pin_edit(self, live, draft, frame, epoch=None):
        """Neither this snapshot nor its selection goes to the model. epoch: the view's, for a window a step of hers opened;
        the anchor then follows what the app does while it opens, up to the user's first input."""
        def current():
            return live is self._live and live.draft_id == draft and live.drafting and epoch in (None, live.view_epoch) and \
                plugins.on("computer_use") and not self._paused()

        if not current():
            return
        controller, run_id = self._controller(), "live-" + secrets.token_hex(10)
        if controller is None:
            return
        desktop = Desktop(controller, run_id, frame, current, read_only=True)
        controller.tools.desktop.enter(run_id)
        try:
            desktop.acquire()
            inputs, until = desktop.view.get("user_inputs"), time.monotonic() + OPENING
            while desktop.view.get("user_inputs") == inputs:
                with self._lock:
                    if current() and (epoch is not None or live.voice_anchor is None):
                        live.voice_anchor = edit_anchor(desktop.view)
                if epoch is None or inputs is None or time.monotonic() > until:
                    break
                time.sleep(.4)
                desktop.observe()
        except Refused:
            pass  # A late or unreadable selection cannot authorize a write.
        finally:
            controller.tools.desktop.release(run_id, "run_end")

    def _speaking(self):
        relay = self._voice()
        return relay is not None and relay.busy()

    def _interrupt(self, live, *, keep_notes=True, reason="revoked", keep_queue=False):
        live.active = self._clock()
        if not keep_queue:
            live.drop_queue()
        live.notice = None
        if reason == "user_takeover" and live.provisional():
            live.drafting = False
            live.drop_draft()
        if reason == "stopped" and live.turn and live.turn.journal.last_input is not None:
            stop = live.draft_at if stops(live.draft_words) else time.monotonic()
            live.turn.journal.step("stop", stop_to_last_input_ms=round((live.turn.journal.last_input - stop) * 1000, 2))
        live.activity = None
        live.asides.clear()
        live.cancel_turn(reason)
        if live.lost:
            live.lost[0] = None
        self._acquire_view(live)
        live.advance(live.reactor.close(keep_notes=keep_notes))
        self._frames.notify_all()

    def _taken_over(self, live):
        """Under _lock: the user worked on for so long that the request is theirs."""
        self._interrupt(live, reason="user_takeover")
        live.session.feedback(live.revision, live.receipts + [{"skipped": "user_takeover"}])
        self._acknowledge(live, live.receipts)

    def _acknowledge(self, live, receipts):
        live.takeover = []
        live.receipts = receipts
        live.reactor.say(takeover_reply(receipts, self._language()))
        self._notice(live, "ready")

    def _request(self, live, text, mode, *, spoken=None, anchor=None, decided=None, moved=False, carry=None, began=None,
                 provisional=False, activity=None, epoch=None):
        """began: when a request that waited was said, for a Stop pressed since."""
        live.activity = activity if activity and activity.epoch == live.view_epoch else None
        journal = Journal(self.trace, live.timings, live.revision, spoken, provisional)
        journal.began = began or journal.began
        live.reactor.bind(journal)
        journal.step("input", source="voice" if spoken is not None else "text", model=live.model)
        pending = _Pending(carry, moved, live.view_epoch if epoch is None else epoch)
        turn = Turn(self, live, text, journal, anchor, pending)
        if mode == "auto":
            decided = _local(text) or decided
        elif no_view(text, act=mode == "act"):
            decided = Decision("act" if mode == "act" else "ask", False, "user")
        else:
            decided = Decision(mode, True, "local")
        if decided:
            self._route(turn, decided, automatic=mode == "auto")
            return
        live.waiting = turn
        self._notice(live, "responding", token=turn.input_id, monitor=False)
        if live.last and live.router and pending.epoch == live.view_epoch and not (carry or moved or may_forbid_view(text)):
            frame = live.frames[live.last[0]]
            guess = "ask" if QUESTION.search(outside(text)) else "act"
            if (guess == "ask" or frame["pid"] and plugins.on("computer_use")) and \
                    not (window_only(anchor) and any(frame[k] != v for k, v in anchor.items())):
                turn.mode, turn.frame, turn.first_seq = guess, frame, frame["seq"]
                turn.ask(text, guess, routing=True)
        threading.Thread(target=self._decide, args=(turn,), name="live-route", daemon=True).start()

    def _route(self, turn, decided, *, automatic=True):
        live, journal, mode = turn.live, turn.journal, decided.mode
        target = decided.target
        try:
            if mode == "act" and not automatic and not live.last:
                raise ProviderError("no_live_window")
            if mode == "act" and not plugins.on("computer_use"):
                raise ProviderError("computer_use_off")
            if automatic and decided.view and not live.last:
                live.waiting = turn
                turn.pending.decided = decided
                if live.capture_error:
                    self._release_view(live)
                self._acquire_view(live)
                self._notice(live, "readingView", token=turn.input_id, monitor=mode == "act")
                threading.Thread(target=self._await_view, args=(turn,), name="live-view", daemon=True).start()
                return
            frame = live.frames[live.last[0]] if live.last and decided.view else None
            journal.step("route", mode=mode, destination=target.kind if target else None,
                         has_view=bool(frame), has_target=bool(frame and frame["pid"]), by=decided.by,
                         **({"route_ms": decided.ms} if decided.ms is not None else {}))
            if frame and automatic and window_only(turn._anchor) and any(frame[k] != v for k, v in turn._anchor.items()):
                raise ProviderError("stale_draft")
            # The model can turn to another display it was shown.
            if mode == "act" and frame and (not frame["pid"] or
                    len(frame["screens"]) == 1 and not overlaps(frame["screens"][0], frame["focus"])):
                raise ProviderError("no_live_window")
        except ProviderError as exc:
            live.activity = None
            self._announce()
            journal.step("end", "blocked", reason=exc.code)
            raise
        live.turn = turn
        turn.configure(decided)
        early = bool(turn.serial)
        if early:
            live.session.accept()
        else:
            turn.frame = frame
            turn.first_seq = live.last[0] if live.last else None
        if turn.pending.carry:
            turn.carry(turn.pending.carry)
        turn.pending = None
        live.turns += 1
        turn.may_act = automatic and mode == "ask"
        turn.may_look = turn.may_act and decided.by == "model" and not decided.view
        if mode == "act":
            self._notice(live, "acting", token=turn.input_id)
        else:
            if not early:
                turn.ask(turn.goal, mode if decided.view else "plain" if turn.may_look else "blind")
            self._notice(live, "responding")
        if early:
            # Only now may commands be journalled or reach the worker.
            for _ in range(turn.queue.qsize()):
                self._react(live, turn.queue.get_nowait())
                if live.turn is not turn:
                    return
        turn.start()

    def _reconsider(self, turn):
        """Only a fresh router decision can authorize a suggested act and supply its restrictions."""
        live = turn.live
        answer, route_ms = _routed(live.router, turn.goal, SEEN_AS_ACT)
        decided = _decision(turn.goal, answer, route_ms)
        with turn.held():
            turn.journal.step("route", mode=decided.mode, by=decided.by, route_ms=route_ms)
            if decided.mode != "act":
                return False
            turn.configure(decided)
            if decided.view and not turn.frame:
                turn._first_picture()
            self._notice(live, "acting", token=turn.input_id)
        return True

    def _decide(self, turn):
        live, text, journal = turn.live, turn.goal, turn.journal
        answer, route_ms = _routed(live.router, text, "idle")
        with self._lock:
            if live.waiting is not turn:
                return
            live.waiting = None
            if answer and answer["route"] == "stop":
                journal.step("route", mode="stop", by="model", route_ms=route_ms)
                live.drop_queue()
                live.reactor.rest()
                self._abandon(live, journal, "cancelled", "stopped", "interrupted")
                return
            decided = _decision(text, answer, route_ms)
            if turn.pending.moved and (decided.view or decided.mode == "act"):
                # The draft was spoken over another window: no act or answer may take this one for it.
                self._abandon(live, journal, "blocked", "stale_draft", "stale_draft")
                return
            if decided.view and live.view_epoch != turn.pending.epoch:
                self._abandon(live, journal, "cancelled", "view_changed", "interrupted")
                return
            if turn.serial and (not answer or answer["route"] != turn.mode or not answer["view"] or
                                decided.target or answer.get("bans") or answer.get("each_step", live.each_step)):
                turn.serial, turn.asked = 0, False
                while not turn.queue.empty():
                    turn.queue.get_nowait()
                live.session.finish(live.revision)
            try:
                self._route(turn, decided)
            except ProviderError as error:
                self._failed(live, error)

    def _await_view(self, turn):
        live, journal, decided = turn.live, turn.journal, turn.pending.decided
        controller = self._controller() if decided.mode == "act" else None
        if controller:
            # The user's own input ends it already while the first picture is awaited.
            controller.tools.desktop.enter(journal.run_id, journal.began)
            controller.tools.desktop.call(journal.run_id, "desktop_watch", {"aside": True}, timeout=VIEW_WAIT)
        try:
            with self._frames:
                self._frames.wait_for(lambda: live.waiting is not turn or live.last or live.capture_error, VIEW_WAIT)
                if live.waiting is not turn:
                    return
                live.waiting = None
                journal.elapsed("request_to_view")
                if not live.last or self._paused():
                    reason = live.capture_error or "no_live_window"
                    self._abandon(live, journal, "blocked", reason, reason)
                    return
                try:
                    self._route(turn, decided)
                except ProviderError as error:
                    self._failed(live, error)
        finally:
            if controller and live.turn is not turn:
                controller.tools.desktop.release(journal.run_id, "run_end")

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
                state["usage"] = {"model": live.model, **live.timings.usage(), **(live.router.usage() if live.router else {})}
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
            if live.dormant or live.reopening:
                return IDLE_SECONDS
            if live.drafting or live.foreground and not live.provisional():
                live.active = now
                return 1
            left = live.active + IDLE_SECONDS - now
            if left > 0:
                return left
            # Decided and done under one lock hold: an action arriving meanwhile wakes it again.
            live.dormant = True
            live.dormancies += 1
            if live.provisional():
                if live.turn:
                    live.draft_carry = live.turn
                self._interrupt(live, reason="idle")
            live.drop_queue()
            self._release_view(live)
            self._announce()
        LOG.info("live session dormant")
        return IDLE_SECONDS

    def _wake(self, live):
        """Under _lock."""
        live.dormant = False
        self._acquire_view(live)
        if live.offline:
            live.offline, live.reopening = False, True
            threading.Thread(target=self._reconnect, args=(live,), name="live-wake", daemon=True).start()
        self._announce()

    def _reconnect(self, live):
        try:
            session = open_session(live.model, live.config)
        except ProviderError as error:
            LOG.info("live session not reopened: %s", error.code)
            self._end(live, "connection_failed")
            return
        journal = None
        with self._lock:
            if self._live is not live:
                session.close()
                return
            lost, live.lost = live.lost, None
            changed = lost is not None and (self._paused() or self._character() != lost[1])
            if not changed:
                session.align(live.revision, () if lost is None else live.session.history())
                live.session = session
                live.attending = False
                if lost is not None:
                    live.retried = session
                if live.last and live.pixels:
                    view = live.frames[live.last[0]]
                    session.frame(view["seq"], live.pixels, view["width"], view["height"],
                                  view["screens"], view["views"])
                threading.Thread(target=self._read, args=(live,), name="live-events", daemon=True).start()
                live.reopening = False
                if lost and lost[0]:
                    self._take_up(live, lost[0])
                held, live.held = live.held, None
                if held:
                    try:
                        status, body = self._input(*held)
                        refused = body["error"] if status != 200 else None
                    except ProviderError as error:
                        refused = error.code
                    if refused:
                        shown = live.notice
                        self._notice(live, refused)
                        if live.turn and shown and shown["code"] == "acting":
                            # The shell watches for the user's own input only through an acting notice with its token.
                            self._notice(live, **shown)
                self._dequeue(live)
                self._announce()
                if live.foreground:
                    journal = live.foreground.journal
        if changed:
            session.close()
            self._end(live, "connection_lost")
            return
        LOG.info("live connection reopened: taking up its work" if lost is not None else
                 "live session awake on a new connection")
        if journal is not None:
            self._user_turn(lambda: not journal.ended)

    def _refused(self, live, seq, window_id):
        """Under _lock: why a frame is not sent on, None when it is."""
        if self._paused():
            return "paused"
        if self._secure_input():
            return "secure_input"
        if self.blacklist is not None and self.blacklist.rules().get("all"):
            return "blacklisted"
        if window_id:
            blocked = self._window_blocked(window_id)
            if blocked:
                return blocked
        if seq <= live.high_water:
            return "out_of_order"
        return None

    def _announce(self):
        live = self._live
        if live:
            turn = live.turn
            on = not live.dormant and not live.draft_blind and bool(
                live.draft_id or turn and turn.frame and (turn.mode != "act" or turn.asked))
            if on != live.attending:
                live.session.attend(on)
                live.attending = on
        state = self._state()
        if state != self._announced:
            self._announced = state.copy()
            self._publish("live", state)
        return state

    def _state(self):
        live = self._live
        if live is None:
            phase = "starting" if self._starting_scope else "idle" if not self._ended else \
                "stopped" if self._ended == "stopped" else "failed"
            return {"on": False, "wanted": False, "reason": "no_session", "ended": self._ended, "frame_side": FRAME_SIDE,
                    "receiving": False, "phase": phase, "pending": 0,
                    **({"scope": self._starting_scope} if self._starting_scope else {})}
        reason = "paused" if self._paused() else None
        receiving = not reason and bool(live.frames)
        notice = live.notice and live.notice["code"]
        phase = reason or notice or ("reconnecting" if live.lost is not None else "waking" if live.reopening
                                     else "dormant" if live.dormant
                                     else "listening" if live.drafting else "responding" if live.foreground else "sharing" if receiving else "waiting")
        return {"on": True, "wanted": reason is None, "reason": reason, "ended": None,
                "receiving": receiving, "phase": phase, "pending": int(phase in ("review", "manual")),
                **({"dormant": True} if live.dormant else {}),
                **({"capture_id": live.capture_id} if live.capture_id and not reason else {}),
                **({"display": live.display} if live.display and not reason else {}),
                **({"capture_error": live.capture_error} if live.capture_error else {}),
                "frame_side": live.config.chat.frame_side if live.config.chat else FRAME_SIDE, "scope": live.scope,
                "session_id": live.session_id,
                **({"watch_input": True} if plugins.on("computer_use") else {}),
                **({"page_text": True} if live.reactor.page_text else {})}

    def _read(self, live):
        session = live.session
        reason = "protocol_error"
        heard = False
        try:
            for event in session.events():
                if isinstance(event, Ended):
                    reason = event.reason
                    break
                heard = True
                with self._lock:
                    if self._live is not live or live.session is not session:
                        return
                    self._react(live, event)
        except Exception:
            LOG.exception("live session events failed")
            reason = "provider_error"
        with self._lock:
            if self._live is live and live.session is not session:
                return
            offline = self._live is live and live.dormant and live.turn is None
            if offline:
                live.offline = True
            # response_failed ends a session whose replies fail one after another.
            retry = self._live is live and reason not in (*FATAL, "response_failed") and not live.dormant and \
                not self._paused() and (live.retried is not session or heard and reason == "connection_lost")
            if retry:
                self._hold(live)
        if offline:
            LOG.info("live connection ended while dormant: %s", reason)
            session.close()
            return
        if retry:
            LOG.info("live connection lost while running: reconnecting: %s", reason)
            session.close()
            threading.Thread(target=self._reconnect, args=(live,), name="live-reconnect", daemon=True).start()
            return
        self._end(live, reason)

    def _hold(self, live):
        """Under _lock: nothing more is dispatched; the turn the loss cut is kept to take up on the next connection."""
        turn = live.foreground
        if turn and turn.journal.provisional:
            if live.turn:
                live.draft_carry = turn
            turn = None
        live.lost = [turn, self._character()]
        live.asides.clear()
        live.side_answer = None
        live.reopening = True
        live.notice = None
        live.cancel_turn("connection_lost")
        live.reactor.rest()
        live.reactor.end()
        live.revision += 1
        self._frames.notify_all()
        self._announce()

    def _take_up(self, live, turn):
        """Under _lock."""
        try:
            if pending := turn.pending:
                anchor = turn._anchor if turn.voice else HERS
                self._request(live, turn.goal, "auto", spoken=turn.journal.spoken, anchor=anchor, began=turn.journal.began,
                              activity=live.activity, carry=pending.carry, decided=pending.decided, moved=pending.moved,
                              epoch=pending.epoch)
            elif turn.mode == "act" and turn.asked and not turn.corrected and live.last:
                self._request(live, turn.goal, "auto", carry=turn, activity=live.activity,
                              decided=Decision("act", turn._needs_view, "local", many=turn.many, bans=turn.bans))
            elif turn.mode in ("ask", "guide") and turn.goal:
                self._request(live, turn.goal, "auto", activity=live.activity)
            else:
                self._notice(live, "interrupted")
        except ProviderError as error:
            self._failed(live, error, dequeue=False)

    def _react(self, live, event):
        """Under _lock. Side answers never enter the desktop command queue."""
        if self._paused():
            return
        if event.aside:
            if event.aside not in live.asides:
                return
            journal = live.asides[event.aside]
            if isinstance(event, ReplyEnd):
                del live.asides[event.aside]
                journal.step("end")
                return
            journal.answering()
            text = event.args[0]
            live.reactor.say(text)
            ident, previous, request = live.side_answer
            if event.aside != ident:
                return
            live.side_answer = ident, previous + text, request
            if live.foreground:
                if live.notice and live.notice["code"] == "acting":
                    turn = live.turn
                    self._notice(live, "acting", token=turn.input_id, hint=progress(turn.receipts, self._language(), turn._done))
            elif not live.notice and live.answer_id:
                self._notice(live, "ready")
            return
        turn = live.foreground
        if turn is None or event.revision != live.revision:
            return
        if event.words != turn.serial and not (isinstance(event, ReplyEnd) and event.reason == "cut"):
            if isinstance(event, Command):
                turn.journal.dropped += 1
            return
        if live.waiting:
            turn.queue.put_nowait(event)
            return
        if isinstance(event, ReplyEnd) and event.reason.startswith("response_"):
            if turn.journal.provisional:
                live.draft_carry = turn
                self._interrupt(live, reason=event.reason, keep_queue=True)
                self._notice(live, "ready")
                return
            turn.journal.step("interrupted", "failed", reason=event.reason)
            self._interrupt(live, reason=event.reason, keep_queue=True)
            unknown = any(r.get("sent") is not False and not r.get("verified") for r in live.receipts)
            text = message("sent" if unknown else event.reason, self._language())
            live.reactor.say(text)
            self._notice(live, event.reason)
            self._report_jobs(live)
            return
        turn.submit(event)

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
            model, usage, routed = live.model, live.timings.usage, live.router.usage() if live.router else {}
            self._last_usage = lambda: {"model": model, **usage(), **routed}
            live.session.attend(False)
            live.drop_view()
            live.done.set()
            live.cancel_turn(reason)
            self._release_view(live)
            self._frames.notify_all()
            live.reactor.close()
            self._announce()
        live.session.close()
        if live.router:
            live.router.close()
        LOG.info("live session ended: %s", reason)
        states = [write.state for write in live.writes]
        LOG.info("live session summary: cause=%s ended=%s seconds=%d requests=%d turns=%d writes=%d unknown=%d dormant=%d",
                 cause or reason, reason, seconds, live.task, live.turns,
                 len(states) - states.count(REFUSED), states.count(UNKNOWN), live.dormancies)
        return True
