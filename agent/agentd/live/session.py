from collections import OrderedDict, deque
from dataclasses import dataclass
import hashlib
import logging
import secrets
import threading
import time

from brain.egress import EgressPolicy
from brain.parser import parse_command
from infra import plugins
from infra.platform import SHORTCUT_MODIFIER
from live import lookup
from live.commands import Command
from live.desktop import Desktop, Refused, asked, edit_anchor
from live.form import Form, parse as form_of
from live.guidance import localized, takeover_reply
from live.geometry import changes, overlaps
from live.intent import Destination, destination, no_view, stops, takes_over, targeted
from live.journal import Journal
from brain.request_bounds import forbids_live, outside
from live.metrics import Timings
from live.record import REFUSED, UNKNOWN
from live.turn import HERS, VIEW_WAIT, Turn, message
from live.provider import CLOUD, Config, Ended, FATAL, Interrupted, ProviderError, Say, open_session
from live.reactor import Reactor
from live.router import BUDGET

LOG = logging.getLogger(__name__)
IDLE_SECONDS = 60
FRAME_SIDE = 2560  # long side, in pixels, of the frames the shell sends at most
FRAMES_KEPT = 64
OPENING = 5  # seconds after a step of hers in which a window that comes to the front counts as opened by it
PROMPT = ("The user started an explicit session to work together on {scope}. Only respond to their requests. "
          "Answer briefly in {language}. For a visible target use the latest picture's pixels. "
          "Black areas may be private windows or gaps between displays. Never infer their contents.")
QUEUE = 8


@dataclass(frozen=True)
class Decision:
    """Where a request goes. target: what the request only opens or searches; asks and bans: what cannot be taken back and
    the user told her to do or not to do."""
    mode: str
    view: bool
    by: str
    ms: int | None = None
    handoff: bool = False
    many: bool = False
    target: Destination | None = None
    asks: tuple = ()
    bans: tuple = ()
    form: Form | None = None


def _local(text):
    """What needs no router; None for every other request."""
    if no_view(text):
        return Decision("ask", False, "local")
    if form := form_of(text):
        return Decision("act", True, "local", form=form, asks=asked(form.presses))
    target = destination(text)
    return Decision("act", False, "local", target=target) if target else None


def _decision(answer, ms):
    """answer: the router's; without one she looks and answers, and never acts."""
    if answer is None:
        return Decision("ask", True, "fallback", ms)
    route = answer["route"]
    if route not in ("act", "handoff"):
        return Decision(route, route != "ask" or answer["view"], "model", ms)
    target = answer.get("target") if route == "act" else None
    return Decision("act", route == "act" and not target, "model", ms, handoff=route == "handoff",
                    many=answer.get("steps") == "many", target=target, asks=tuple(answer.get("asks", ())),
                    bans=tuple(answer.get("bans", ())))


def _routed(router, text, state):
    """Off the lock: (the router's answer with its target checked on this computer, or None; the milliseconds it took)."""
    started = time.monotonic()
    answer = router.route(text, state, BUDGET) if router else None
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
        self.browser = None
        self.notice = None
        self.view_epoch = 0
        self.capture_id = self.capture_source = None
        self.source = None  # the one app or site a lookup reads; None: the whole of scope
        self.display = None  # the bounds of the display the model chose as the large view; None: the pointer's
        self.waiting = None
        self.consulting = None  # the waiting journal while the router decides
        self.quiet_until = 0
        self.panel_reply = self.request_id = None
        self.requests = set()  # IDs only. A late delivery must not become a fresh turn during this session.
        self.scope = scope
        self.drafting = False  # the user is speaking a draft
        self.voice_anchor = None
        self.draft_id = self.draft_target = None
        self.moves = []  # (edit_anchor before, after) of each step of hers since the last draft began
        self.stepped = float("-inf")  # monotonic time of her last input or launch
        self.session, self.reactor = session, reactor
        self.session_id = secrets.token_hex(12)
        self.high_water = -1
        self.capture_error = None
        self.started = self.active = now
        self.dormant = self.offline = False
        self.reopening = False
        self.held = None  # the user's last (words, egress) while a new provider connection opens
        self.lost = None  # while a connection lost during the session reopens: [the turn it cut, character] at the loss
        self.retried = None
        self.queued = deque()
        self.routing = []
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

    def new_request(self):
        for write in self.writes:
            if write.state == UNKNOWN:
                write.state = REFUSED
        self.task += 1

    def operating_line(self):
        turn = self.turn
        return outside(turn.goal)[:80] if turn and turn.mode == "act" and turn.goal else None

    def drop_view(self):
        self.frames.clear()
        self.last = self.pixels = None
        self.view_epoch += 1

    def cancel_turn(self, reason="revoked"):
        turn, self.turn = self.turn, None
        if turn is not None:
            self.receipts = [dict(e) for e in turn.receipts]
            turn.cancel(reason)

    def drop_draft(self):
        self.voice_anchor = self.draft_id = self.draft_target = None

    def opening(self):
        return time.monotonic() - self.stepped < OPENING

    def drop_queue(self):
        self.queued.clear()
        self.routing.clear()


class LiveSessions:
    """voice() -> the relay to voice a reply on, None to show it only. router(key) -> its Router or None."""

    def __init__(self, guide, publish, paused, provider, language, voice, clock=time.monotonic,
                 api_key=lambda: "", character=lambda: "", controller=lambda: None, wake_voice=lambda: None,
                 appearance=lambda: "game", trace=None, allow_text=lambda: False,
                 allow_browser=lambda: False, allow_page=lambda: False, user_turn=lambda active: None,
                 router=lambda key: None, secure_input=lambda: False, window_blocked=lambda window_id: None,
                 egress=EgressPolicy, speech_cancelled=lambda speech_id, reason: None):
        self._router = router
        self._speech_cancelled = speech_cancelled
        self.egress = egress
        self._user_turn = user_turn
        self.allow_browser, self.allow_page = allow_browser, allow_page
        self.allow_text = allow_text
        self.trace = trace
        self._appearance = appearance
        self._wake_voice = wake_voice
        self.blacklist = None
        self._secure_input = secure_input
        self._window_blocked = window_blocked
        self._api_key, self._character = api_key, character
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

    def browser_step(self, identity, reply, ok, *, title="", loaded=False, root=False, links=None):
        """A lost acknowledgement must not replay a step."""
        with self._lock:
            live = self._live
            if not live or not plugins.on("computer_use") or self._paused():
                return {}
            # An acknowledgment describes the source tab: never replace a fresh document with a stale one.
            if not reply:
                live.browser = (identity, self._clock())
            turn = live.turn
            landing = turn.landing if turn else None  # the turn clears it outside this lock
            if landing and turn.current() and self.allow_browser():
                follow = landing.observe(identity, title, loaded, root, reply, links, self.allow_page)
                return {"active": True, **follow}
            if not turn or not turn.current() or not turn.browser or turn.browser_done.is_set():
                return {"active": True}
            action = turn.destination.value
            if reply:
                # An old or duplicate response cannot turn a refusal into success, or undo an accepted dispatch.
                same = turn.browser == identity
                if turn.issued and turn.browser_ok is None and reply == turn.input_id and \
                        (same or ok is False and identity[:2] == turn.browser[:2]):
                    turn.browser_ok = ok is True
                    turn.journal.add("action_to_readback", turn.browser_sent)
                    turn.receipts[-1].update(sent=turn.browser_ok, actor="assistant" if turn.browser_ok else None,
                                             reason="dispatched" if turn.browser_ok else "browser_failed")
                    if not turn.browser_ok or action in ("up", "down") or turn.browser_changed:
                        turn.browser_done.set()
            elif turn.browser != identity:
                if turn.issued and identity[:2] == turn.browser[:2] and action in ("back", "forward", "reload"):
                    if identity[2] != turn.browser[2] and loaded and title.strip() and \
                            (action != "reload" or identity[-1] == turn.browser[-1]):
                        turn.browser_changed = True
                        if turn.browser_ok is True:
                            turn.browser_done.set()
                else:
                    turn.browser = None
                    turn.browser_done.set()
            elif not turn.issued and turn.monitor_ready and time.monotonic() >= turn.quiet_until:
                turn.issued = True
                turn.browser_sent = time.monotonic()
                turn.journal.elapsed("submit_to_first_action")
                turn.receipts.append(dict(op=action, sent=None, verified=False, actor=None, reason="pending"))
                return {"ticket": turn.input_id, "action": action}
            return {"active": True}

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
        if live.turn or live.waiting or live.drafting or live.draft_id or not live.jobs or self._paused():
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
            live.reactor.say(Say(message(code, self._language()), True, live.high_water, live.revision))

    def _dequeue(self, live):
        while live.queued and not (live.turn or live.waiting or live.drafting or live.draft_id or live.notice or
                                   live.dormant or live.reopening or live.done.is_set() or self._paused()):
            goal, request, answer, route_ms, spoken, anchor = live.queued.popleft()
            self._renew(live)
            live.request_id, live.voice_anchor = request, anchor
            try:
                self._request(live, goal, "auto", spoken=spoken, decided=answer and _decision(answer, route_ms))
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
        live.voice_anchor = None
        live.session.finish(live.revision)
        live.reactor.end()
        journal.step("end", outcome, reason=reason)
        self._notice(live, notice)
        self._report_jobs(live)

    def _renew(self, live):
        live.new_request()
        live.revision += 1
        live.session.interrupt()
        live.voice_anchor = None
        live.takeover = []

    def _during(self, live, text, egress, request, accepted, spoken):
        if len(live.queued) + len(live.routing) >= QUEUE:
            return 409, {"error": "queue_full"}
        goal = egress.user_text(text) if egress else text
        anchor = None
        if spoken:
            anchor, live.voice_anchor, live.draft_id, live.draft_target = live.voice_anchor, None, None, None
        if (found := _local(goal)) and not found.target:
            self._place(live, goal, request, None, None, spoken, anchor)
            return accepted()
        ticket = object()
        live.routing.append(ticket)
        line = live.operating_line()
        state = "operating: " + line if line else "operating"
        threading.Thread(target=self._triage, args=(live, goal, state, request, ticket, spoken, anchor),
                         name="live-route", daemon=True).start()
        return accepted()

    def _triage(self, live, goal, state, request, ticket, spoken, anchor):
        answer, route_ms = _routed(live.router, goal, state)
        with self._lock:
            if self._live is not live or ticket not in live.routing:
                return
            live.routing.remove(ticket)
            try:
                self._place(live, goal, request, answer, route_ms, spoken, anchor)
            except ProviderError as error:
                self._failed(live, error)

    def _place(self, live, goal, request, answer, route_ms, spoken, anchor):
        """Under _lock. answer: the router's; without one the request waits for her work."""
        acting = live.turn is not None and live.turn.mode == "act"
        route = answer["route"] if answer else None
        when = answer.get("when", "now") if route in ("act", "handoff") else "after"
        now = when != "after"
        if route == "stop":
            live.drop_queue()
            if live.turn or live.waiting or self._speaking():
                self._interrupt(live, keep_notes=False, reason="stopped")
                self._notice(live, "interrupted")
            self._report_jobs(live)
            return
        if acting and not now or live.drafting or live.draft_id:
            live.queued.append((goal, request, answer, route_ms, spoken, anchor))
            turn = live.turn
            if acting and live.notice and live.notice["code"] == "acting" and live.notice.get("token") == turn.input_id:
                # The shell keeps watching for the user's input only through an acting notice with this token.
                self._notice(live, "acting", token=turn.input_id,
                             hint=message("queued", self._language()).format(n=len(live.queued)))
            return
        if live.turn or live.waiting:
            if when == "now" and acting:
                # What the user told her to do and not to do holds for the correction too, unless its words say otherwise.
                asks, bans = set(answer.get("asks", [])), set(answer.get("bans", []))
                answer = {**answer, "asks": sorted(live.turn.asks - live.turn.spent - bans | asks),
                          "bans": sorted(live.turn.bans - asks | bans)}
            live.new_request()
            self._interrupt(live, keep_queue=True)
            live.takeover = []
        else:
            self._renew(live)
        live.request_id, live.voice_anchor = request, anchor
        self._request(live, goal, "auto", spoken=spoken, decided=answer and _decision(answer, route_ms))

    def test_connection(self):
        """Sends no character prompt, input or capture."""
        with self._lock:
            if self._live is not None or self._opening is not None:
                return 409, {"error": "already_sharing"}
            self._opening = ticket = object()
        try:
            probe = open_session(self._provider(), Config("", self._api_key()))
            probe.close()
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
            prompt = PROMPT.format(language=language, scope="the large display under the cursor and smaller read-only previews"
                                   if scope == "display" else "the front window; the rest of its display is black")
            prompt += f" Use {SHORTCUT_MODIFIER} for primary keyboard shortcuts on this computer."
            character = self._character()
            if character:
                prompt += f" You are the user's desktop companion {character}."
            try:
                controller = self._controller()
                config = Config(prompt, key, Timings(controller.server.usage if controller else None, name),
                                self._appearance() == "page")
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
                         self._clock(), scope, config, name, self._router(key))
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

    def _acquire_view(self, live, source=None):
        """Under _lock: the capture of the whole scope, or of source alone. It stays on until the session goes idle or ends."""
        if live.dormant:
            return
        if live.display:
            self._show_display(live, None)
        if live.capture_id and live.source == source:
            return
        self._release_view(live)
        live.capture_error = None
        live.capture_id, live.source = secrets.token_hex(12), source
        # The shared feed must not contain an installed app name, domain or query.
        live.capture_source = hashlib.sha256((live.capture_id + source).encode()).hexdigest() if source else None

    def _show_display(self, live, bounds):
        """Under _lock: the next picture has the display at bounds (None: the pointer's) as its large view."""
        live.display = bounds
        live.drop_view()
        live.session.invalidate()
        self._announce()

    def _release_view(self, live):
        if live.capture_id:
            live.capture_id = live.capture_source = live.source = live.display = None
            live.drop_view()
            live.session.invalidate()
            self._frames.notify_all()

    def _end_waiting(self, live, reason):
        if live.waiting:
            live.waiting.step("end", "cancelled", reason=reason)
            live.waiting = None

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
            landing = turn and (turn.landing or turn.issued or turn.reading_launch) and not error and not turn.review_id
            # Never let the new window silently fulfil a request meant for the old one.
            interrupted = turn is not None and (turn.frame is not None or live.source is not None) and not landing or \
                live.waiting is not None and live.waiting is not live.consulting
            if error == "permission_denied" or \
                    error == "capture_failed" and interrupted and not live.source:
                return self._end(live, error)
            if error and error != "blocked":
                live.capture_error = error
            live.drop_view()
            live.browser = None
            recording = live.draft_id is not None and (turn is not None or live.opening())
            if recording and error:
                interrupted, recording = True, False
                live.drafting = False
                live.drop_draft()
            elif recording:
                hers = turn.aside is None and (turn.sent or bool(landing) or live.opening()) if turn else live.opening()
                live.voice_anchor = HERS if hers else None
                if hers:
                    live.draft_target = None
            if interrupted:
                self._interrupt(live, keep_notes=False, reason=error or "view_changed")
                live.takeover = []
                self._notice(live, "ready" if recording else error or "interrupted")
            elif live.notice and "transfer" in live.notice:
                self._notice(live, "ready")
            live.session.invalidate()
            self._announce()
            self._frames.notify_all()
            return True

    def frame(self, seq, jpeg, width, height, window_id, captured_at, screens, views, focus=None, pid=None, session_id=None,
              regions=None, gap=False, capture_id=None, chosen=False):
        with self._lock:
            live = self._live
            if live is None or session_id is not None and live.session_id != session_id:
                return 409, {"error": "no_session"}
            if live.dormant or capture_id is not None and capture_id != live.capture_id or \
                    (screens[0] if chosen else None) != live.display:
                return 200, {"taken": False, "reason": "stale_capture"}
            reason = self._refused(live, seq, window_id)
            if reason is not None:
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
            live.session.frame(seq, jpeg, width, height, captured_at, views)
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
            return (live is not None and not self._paused() and not live.waiting
                    and not live.turn and not live.notice and not live.drafting and not live.draft_id)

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
                                  "Send this request to live collaboration? API usage is billed separately.",
                                  "この依頼をリアルタイム共有に送りますか？ API の利用料が別途かかります。")
                self._notice(now, "review", token=secrets.token_hex(12), label=title + "\n" + text, transfer=text)
                return {"status": "awaiting_user_confirmation", "effect": "not_executed"}
        return propose

    def _notice(self, live, code, **details):
        # Only the host may read a pending proposal: never publish its text.
        progress = code in ("choosing", "lookingUp", "readingResult", "retryTool", "responding")
        if progress and live.turn:
            details["token"] = live.turn.input_id
        pending = progress or code in ("readingView", "acting", "yielding", "review", "manual")
        if live.drafting and not pending:
            code = "ready"  # any other code ends the recording on the bar
        live.notice = {"code": code, **details} if pending else None
        public = {} if code in ("review", "manual") else {k: v for k, v in details.items() if k in ("token", "hint", "monitor")}
        if code == "acting" and "label" in details:
            public["private"] = True  # names an app, a site or the request: the shell reads it from the panel phase
        if live.panel_reply and code == "ready":
            public["answer"] = True
        self._publish("live.notice", {"session_id": live.session_id, "code": code, **public})
        self._announce()

    def _new_picture(self, turn, after, timeout):
        with self._frames:
            live = turn.live
            sequence, captured = after
            def fresh():
                # Coarse clocks can give two captures and a press the same time: a later sequence is required too.
                return not turn.current() or live.last and live.last[0] > sequence and \
                    live.frames[live.last[0]]["captured_at"] >= captured
            if self._frames.wait_for(fresh, timeout) and turn.current():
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

    def input(self, data, egress):
        if data.get("phase") not in ("text", "confirm"):
            return self._input(data, egress)
        with self._lock:
            live = self._live
            before = live and (live.waiting or live.turn)
            result = self._input(data, egress)
            active = live and live is self._live and (live.waiting or live.turn)
            if result[0] != 200 or not active or active is before:
                return result
            journal = live.waiting or live.turn.journal
        # Subscribers run outside the collaboration lock.
        self._user_turn(lambda: not journal.ended)
        return result

    def _input(self, data, egress):
        with self._lock:
            live = self._live
            if live is None or data["session_id"] != live.session_id or \
                    data["phase"] != "end" and self._paused():
                return 409, {"error": "no_session"}
            mode, phase = data["mode"], data["phase"]
            if phase == "evidence":
                turn = live.turn
                if not turn or not turn.current() or turn.read_started is None or turn.context != "table" or \
                        data["token"] != turn.read_id or data["seq"] != turn.first_seq or turn.read_done.is_set():
                    return 409, {"error": "stale_turn"}
                if self.allow_text() and plugins.on("screen_reading"):
                    turn.lines = data["lines"]
                turn.journal.elapsed("ocr", turn.read_started)
                turn.read_done.set()
                return 200, {"ok": True}
            if phase == "panel":
                return 200, {k: v for k, v in (live.notice or live.panel_reply or {"code": "ready"}).items() if k != "transfer"}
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
            if live.reopening and (phase == "text" or phase == "interrupt" and "input" not in data):
                if phase == "text" and not stops(data["text"].strip()):
                    live.held = data, egress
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
            if phase in ("nudge", "interrupt") and live.waiting:
                if not live.notice or live.notice.get("token") != data["token"]:
                    return 409, {"error": "stale_turn"}
                if phase == "nudge":
                    live.quiet_until = time.monotonic() + .18
                else:
                    if "input" not in data:
                        live.drop_queue()
                    self._interrupt(live, reason="user_takeover")
                    self._notice(live, "interrupted")
                return 200, {"ok": True}
            if phase == "nudge":
                turn = live.turn
                if not turn or turn.review_id or turn.mode != "act" or data["token"] != turn.input_id:
                    return 409, {"error": "stale_turn"}
                turn.quiet_until = time.monotonic() + .18
                if turn.aside is not None:
                    turn.step_aside("move")
                return 200, {"ok": True}
            if phase in ("armed", "unwatched"):
                turn = live.turn
                if not turn or turn.mode != "act" or turn.review_id or data["token"] != turn.input_id or turn.monitored.is_set():
                    return 409, {"error": "stale_turn"}
                turn.monitor_ready = phase == "armed"
                turn.monitored.set()
                return 200, {"ok": True}
            if phase == "interrupt":
                # A late event from a previous response must not interrupt a newer question or review.
                turn = live.turn
                if not turn or turn.review_id or data["token"] != turn.input_id:
                    return 409, {"error": "stale_turn"}
                if "input" not in data:
                    live.drop_queue()
                if "input" in data and turn.yields:
                    began = turn.aside is None
                    if turn.step_aside(data["input"]):
                        if began:
                            self._notice(live, "yielding", token=turn.input_id)
                        return 200, {"ok": True}
                    self._interrupt(live, reason="user_takeover")
                    live.session.feedback(live.revision, live.receipts + [{"skipped": "user_takeover"}])
                    self._acknowledge(live, live.receipts)
                    return 200, {"ok": True}
                self._interrupt(live, reason="user_takeover")
                if turn.mode == "act":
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
                    return self._input({"session_id": live.session_id, "phase": "text", "mode": "auto", "text": text}, egress)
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
                if live.panel_reply and live.panel_reply["token"] == request and not live.notice:
                    self._notice(live, "ready")
                return 200, {"ok": True}

            def accepted():
                self._announce()
                if request:
                    live.requests.add(request)
                return 200, {"ok": True}

            draft = data.get("draft_id")
            if draft and phase != "draft_begin" and draft != live.draft_id:
                return 409, {"error": "stale_draft"}
            if phase in ("draft_ready", "draft_discard"):
                if live.drafting:
                    live.drafting = False
                    self._guide.glance(live.reactor, None)
                if phase == "draft_discard":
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
                moved = bool(draft) and live.draft_target is not None and data.get("target") != live.draft_target and \
                    not (live.moves and live.voice_anchor)
                if draft and live.voice_anchor == HERS and "focus_id" in data.get("target", {}):
                    live.voice_anchor = data["target"]  # the recording ended before the window she opened was read
                if not stop:
                    was_acting = live.turn and live.turn.mode == "act"
                    if was_acting and not takes_over(text):
                        return self._during(live, text, egress, request, accepted, bool(draft))
                    if moved and (found := _local(text)) and found.mode == "act":
                        return 409, {"error": "stale_draft"}
                    anchor = live.voice_anchor if draft else None
                    cue = live.reactor.cue() if draft else None
                    live.drop_draft()
                    live.new_request()
                    self._interrupt(live, keep_queue=True)
                    live.request_id = request
                    if takes_over(text):
                        live.drop_queue()
                        self._acknowledge(live, live.receipts if was_acting else live.takeover)
                        return accepted()
                    live.takeover = []
                    goal = egress.user_text(text) if egress else text
                    live.voice_anchor = anchor
                    self._request(live, goal, mode, spoken=bool(draft), moved=moved)
                    if live.reactor.acknowledge(cue):
                        (live.waiting or live.turn.journal).elapsed("submit_to_acknowledgement")
                    return accepted()
                live.drop_queue()
                if live.turn or live.waiting or self._speaking() or draft and live.voice_cut:
                    live.voice_cut = False
                    live.drop_draft()
                    self._interrupt(live, keep_notes=False, reason="stopped")
                    self._notice(live, "interrupted")
                    self._report_jobs(live)
                    return accepted()
                if parse_command(text, names=()) != {"action": "stop"}:
                    return accepted()
            elif phase != "end":
                if live.drafting:
                    return 409, {"error": "recording"}
                turn = live.turn or live.lost and live.lost[0]
                was_acting = turn and turn.mode == "act"
                live.voice_cut = bool(live.turn or live.waiting) or self._speaking()
                if was_acting:
                    live.reactor.interrupt()
                else:
                    live.new_request()
                    self._interrupt(live, keep_queue=True)
                live.voice_anchor, live.draft_id, live.draft_target = None, draft, data.get("target")
                live.moves = []
                live.drafting = True
                target = data.get("target")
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
        desktop = Desktop(self._controller(), frame, current, read_only=True)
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
            desktop.close()

    def _speaking(self):
        relay = self._voice()
        return relay is not None and relay.busy()

    def _interrupt(self, live, *, keep_notes=True, reason="revoked", keep_queue=False):
        live.active = self._clock()
        if not keep_queue:
            live.drop_queue()
        live.notice = None
        live.panel_reply = live.request_id = None
        live.cancel_turn(reason)
        if live.lost:
            live.lost[0] = None
        self._end_waiting(live, reason)
        self._acquire_view(live)
        live.quiet_until = 0
        heard = live.reactor.close(keep_notes=keep_notes)
        live.revision += 1
        live.session.interrupt(heard)
        self._frames.notify_all()

    def _acknowledge(self, live, receipts):
        live.takeover = []
        live.receipts = receipts
        live.reactor.say(Say(takeover_reply(receipts, self._language()), True, live.high_water, live.revision))
        self._notice(live, "ready")

    def _request(self, live, text, mode, *, spoken=False, journal=None, decided=None, moved=False, carry=None):
        if journal is None:
            journal = Journal(self.trace, live.timings, live.revision)
            live.reactor.bind(journal)
            journal.step("input", source="voice" if spoken else "text", model=live.model)
        try:
            self._route(live, text, mode, spoken, journal, decided, moved, carry)
        except ProviderError as exc:
            self._announce()
            journal.step("end", "blocked", reason=exc.code)
            raise

    def _route(self, live, text, mode, spoken, journal, decided=None, moved=False, carry=None):
        automatic, research = mode == "auto", False
        if not automatic:
            decided = Decision(mode, False, "local")
        else:
            decided = _local(text) or decided
            if decided is None:
                self._consult(live, text, spoken, journal, moved)
                return
            research = (decided.mode != "act" or bool(decided.target) and decided.target.kind == "search") and lookup.requested(text, self.egress())
        mode, target = ("ask", None) if research else (decided.mode, decided.target)
        if mode == "act" and not target and not automatic and not live.last:
            raise ProviderError("no_live_window")
        if mode == "act" and not plugins.on("computer_use"):
            raise ProviderError("computer_use_off")
        visual = decided.view and not research
        if visual and not live.last:
            live.waiting = journal
            token = live.notice["token"] if live.notice else secrets.token_hex(12)
            if live.capture_error:
                self._release_view(live)
            self._acquire_view(live)
            self._notice(live, "readingView", token=token, monitor=mode == "act")
            threading.Thread(target=self._await_view, args=(live, text, spoken, journal, decided), name="live-view",
                             daemon=True).start()
            return
        frame = live.frames[live.last[0]] if live.last and (visual or not automatic) else None
        journal.step("route", mode=mode, destination="lookup" if research else target.kind if target else None,
                     has_view=bool(frame), has_target=bool(frame and frame["pid"]), by=decided.by,
                     **({"route_ms": decided.ms} if decided.ms is not None else {}))
        if mode == "act" and not target:
            if not decided.handoff and (
                    not frame or not frame["pid"] or
                    # The model can turn to another display it was shown.
                    len(frame["screens"]) == 1 and not overlaps(frame["screens"][0], frame["focus"])):
                raise ProviderError("no_live_window")
        live.turn = Turn(self, live, mode, frame, text, destination=target, spoken=spoken, journal=journal,
                         handoff=decided.handoff, many=decided.many, asks=decided.asks, bans=decided.bans, form=decided.form)
        if carry is not None:
            live.turn.carry(carry)
        live.turns += 1
        live.turn.may_lookup = automatic and mode == "ask"
        live.turn.may_look = live.turn.may_lookup and decided.by == "model" and not visual
        if research:
            live.turn.context = "lookup"
        live.voice_anchor = None
        if live.notice:
            # A stop in flight must still apply after the first image.
            live.turn.input_id = live.notice["token"]
            live.turn.quiet_until = live.quiet_until
            live.quiet_until = 0
            live.notice = None
        if mode == "act":
            self._notice(live, "acting", token=live.turn.input_id)
        if not target and not live.turn.context and mode != "act":
            live.session.text(text, mode if visual or not automatic else "plain" if live.turn.may_look else "blind")
        if mode != "act" and not live.turn.context:
            self._notice(live, "responding")
        self._announce()
        live.turn.start()

    def _consult(self, live, text, spoken, journal, moved):
        """Under _lock: the router decides off the lock, and a stop or newer request wins."""
        live.waiting = live.consulting = journal
        self._notice(live, "responding", token=secrets.token_hex(12), monitor=False)
        threading.Thread(target=self._decide, args=(live, text, spoken, journal, moved, live.view_epoch),
                         name="live-route", daemon=True).start()

    def _decide(self, live, text, spoken, journal, moved, epoch):
        answer, route_ms = _routed(live.router, text, "idle")
        with self._lock:
            if self._live is not live or live.waiting is not journal or live.done.is_set():
                return
            live.waiting = live.consulting = None
            if answer and answer["route"] == "stop":
                journal.step("route", mode="stop", by="model", route_ms=route_ms)
                live.drop_queue()
                live.reactor.rest()
                self._abandon(live, journal, "cancelled", "stopped", "interrupted")
                return
            decided = _decision(answer, route_ms)
            if moved and (decided.view or decided.mode == "act"):
                # The draft was spoken over another focused control: no write or answer may take this one for it.
                self._abandon(live, journal, "blocked", "stale_draft", "stale_draft")
                return
            if decided.view and live.view_epoch != epoch:
                self._abandon(live, journal, "cancelled", "view_changed", "interrupted")
                return
            try:
                self._request(live, text, "auto", spoken=spoken, journal=journal, decided=decided)
            except ProviderError as error:
                self._failed(live, error)

    def _await_view(self, live, text, spoken, journal, decided=None):
        with self._frames:
            def current():
                return self._live is live and live.waiting is journal and not live.done.is_set()

            self._frames.wait_for(lambda: not current() or live.last or live.capture_error, VIEW_WAIT)
            if not current():
                return
            live.waiting = None
            journal.elapsed("request_to_view")
            if not live.last or self._paused():
                reason = live.capture_error or "no_live_window"
                self._abandon(live, journal, "blocked", reason, reason)
                return
            try:
                self._request(live, text, "auto", spoken=spoken, journal=journal, decided=decided)
            except ProviderError as error:
                self._failed(live, error)

    def state(self):
        with self._lock:
            live = self._live
            state = self._state()
            if live and live.notice:
                state["panel_pending"] = True
            if live and live.panel_reply:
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
            if live.turn or live.waiting or live.drafting:
                live.active = now
                return 1
            left = live.active + IDLE_SECONDS - now
            if left > 0:
                return left
            # Decided and done under one lock hold: an action arriving meanwhile wakes it again.
            live.dormant = True
            live.dormancies += 1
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
                if lost is not None:
                    live.retried = session
                if live.last and live.pixels:
                    view = live.frames[live.last[0]]
                    session.frame(view["seq"], live.pixels, view["width"], view["height"],
                                  view["captured_at"], view["views"])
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
                if live.waiting or live.turn:
                    journal = live.waiting or live.turn.journal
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
                                     else "listening" if live.drafting else "responding" if live.turn or live.waiting else "sharing" if receiving else "waiting")
        return {"on": True, "wanted": reason is None, "reason": reason, "ended": None,
                "receiving": receiving, "phase": phase, "pending": int(phase in ("review", "manual")),
                **({"dormant": True} if live.dormant else {}),
                **({"capture_id": live.capture_id} if live.capture_id and not reason else {}),
                **({"capture_source": live.capture_source} if live.capture_source and not reason else {}),
                **({"display": live.display} if live.display and not reason else {}),
                **({"capture_error": live.capture_error} if live.capture_error else {}),
                "frame_side": FRAME_SIDE, "scope": live.scope,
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
        live.lost = [live.turn, self._character()]
        live.reopening = True
        live.notice = None
        self._end_waiting(live, "connection_lost")
        live.cancel_turn("connection_lost")
        live.reactor.rest()
        live.reactor.end()
        live.revision += 1
        self._frames.notify_all()
        self._announce()

    def _take_up(self, live, turn):
        """Under _lock."""
        try:
            if turn.mode == "act" and turn.asked and not turn.corrected and live.last:
                self._request(live, turn.goal, "auto", carry=turn, decided=Decision("act", True, "local", many=turn.many,
                                                                                     asks=turn.asks, bans=turn.bans))
            elif turn.mode in ("ask", "guide") and turn.goal:
                self._request(live, turn.goal, "auto")
            else:
                self._notice(live, "interrupted")
        except ProviderError as error:
            self._failed(live, error, dequeue=False)

    def _react(self, live, event):
        """Under _lock: a Say made on a frame of a window the user left since is dropped."""
        if self._paused() or event.revision != live.revision:
            return
        turn = live.turn
        if isinstance(event, Interrupted):
            if turn:
                turn.journal.step("interrupted", "failed", reason=event.reason)
                self._interrupt(live, reason=event.reason, keep_queue=True)
                unknown = any(r.get("sent") is not False and not r.get("verified") for r in live.receipts)
                text = message("sent" if unknown else event.reason, self._language())
                live.reactor.say(Say(text, True, live.high_water, live.revision))
            self._notice(live, event.reason)
            self._report_jobs(live)
            return
        if isinstance(event, Command) or isinstance(event, Say) and not event.text and event.final:
            if turn:
                turn.submit(event)
            return
        if live.frames.get(event.seq) is not None:
            live.reactor.say(event)
            if event.final:
                self._publish("live.notice", {"session_id": live.session_id, "code": "ready"})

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
            live.drop_view()
            live.done.set()
            live.cancel_turn(reason)
            self._end_waiting(live, reason)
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
