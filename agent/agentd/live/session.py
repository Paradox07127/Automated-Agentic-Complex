"""One user-started desktop or window session, separate from ambient observation and chat."""
from collections import OrderedDict, deque
import hashlib
import logging
import secrets
import threading
import time

from brain.parser import parse_command
from infra import plugins
from infra.platform import SHORTCUT_MODIFIER
from live import lookup
from live.commands import Command
from live.desktop import Desktop, Refused, background_request, edit_anchor, permits, takes_over
from live.guidance import takeover_reply
from live.geometry import changes, overlaps
from live.intent import classify, description_only, destination, needs_view, no_view, stops
from live.journal import Journal
from live.language import forbids_action, forbids_live, outside
from live.metrics import Timings
from live.record import ACCEPTED, DISPATCHING, UNKNOWN, VERIFIED, ExecutionRecord
from live.turn import Turn, message
from live.provider import CLOUD, Config, Ended, Interrupted, ProviderError, Say, Transcript, Unmark, open_session
from live.reactor import Reactor
from live.router import BUDGET
from observation.blacklist import HIDDEN

LOG = logging.getLogger(__name__)
PLUGIN = "screen_live"
IDLE_SECONDS = 60  # a session goes dormant once the user did nothing this long
DESKTOP_SIDE = 2560
FRAME_SIDE = 1280  # long side, in pixels, of the frames the shell sends at most
FRAMES_KEPT = 64  # frames of the current window a reply or mark may still be made on
PROMPT = ("The user started an explicit session to work together on {scope}. Only respond to their requests. "
          "Answer briefly in {language}. For a visible target use the latest picture's pixels. "
          "Black areas may be private windows or gaps between displays. Never infer their contents.")
QUEUE = 8  # requests typed while she acts that may wait for her at most


def _acts(text):
    """The local rules' word on a typed request: something to do on the computer."""
    return destination(text) is not None or classify(text) == "act"


def _decision(text, answer, mode, route_ms):
    """What the router's answer makes of an automatic text request, as _route takes it; mode: the local rules' decision,
    kept when there is no answer."""
    route = answer["route"] if answer else None
    if route in ("act", "handoff") and (takes_over(text) or forbids_action(text)):
        return ("guide", True, "model", route_ms, False, False, False)
    if route in ("act", "handoff"):
        return ("act", route == "act", "model", route_ms, True, route == "handoff", answer.get("steps") == "many")
    if route:
        return (route, True, "model", route_ms, False, False, False)
    return (mode, True, "fallback", route_ms, False, False, False)


def _decided(text, answer, route_ms):
    """_decision for an answer the router gave already, None where _route decides by the local rules alone (and when
    there is no answer)."""
    target = destination(text)
    mode = "act" if target else classify(text)
    if answer is None or target or mode == "act" or no_view(text) or mode in ("ask", "guide") and lookup.requested(text):
        return None
    return _decision(text, answer, mode, route_ms)


class _Live:
    def __init__(self, session, reactor, now, scope, fps, video, timings, model):
        self.timings, self.model = timings, model
        self.receipts = []
        self.takeover = []
        self.jobs = {}
        self.browser = None
        self.notice = None
        self.view_epoch = 0
        self.capture_id = self.capture_source = None
        self.single_view = False
        self.waiting = None
        self.quiet_until = 0
        self.moving = None
        self.panel_reply = self.request_id = None
        self.requests = set()  # IDs only. A late delivery must not become a fresh turn during this session.
        self.scope, self.fps, self.video = scope, fps, video
        self.audio_mode = self.voice_target = self.voice_egress = None
        self.voice_anchor = None
        self.draft_id = self.draft_target = None
        self.audio_bytes = 0
        self.session, self.reactor = session, reactor
        self.session_id = secrets.token_hex(12)
        self.high_water = -1
        self.capture_error = None
        self.started = self.active = now  # active: when the user last acted, or work for them was last in progress
        self.config = None
        # dormant: no capture and nothing sent until the user acts. offline: its provider connection ended meanwhile.
        self.dormant = self.offline = False
        self.backlog = None  # inputs held, in order, while a new provider connection opens
        # While a connection lost during her work reopens: (the turn it cut, capture_id, character) at the loss.
        self.lost = None
        self.retried = None  # the connection that reopened; lost before any event of it, the session ends
        self.queued = deque()  # (goal, request_id, router answer, route ms) typed while she acted, to start in order
        self.routing = []  # tickets of requests typed while she acted that the router is still placing
        self.last = None  # (seq, (pid, window_id)) of the last frame sent on
        self.pixels = None  # Only the newest encoded image. Never carry a match through a change and back.
        self.frames = OrderedDict()  # seq -> {"window_id", "width", "height", "bounds"} of the current window's
        self.done = threading.Event()
        self.revision = 0
        self.turn = None
        self.router = None  # where a typed or spoken request goes, said by a model; None: the local rules decide
        self.operating = None  # the start of the act request the newest request cut, for the router's state line
        self.voice_cut = False  # speaking up cut something she was doing or saying
        self.record = ExecutionRecord()
        self.task = 0  # the user request every write of the current turn belongs to
        self.turns = self.dormancies = 0  # turns started and times gone dormant, for the end-of-session summary

    def new_request(self):
        """The user asks anew after seeing the outcome: a write of unknown result no longer holds the next one."""
        for task in self.record.tasks():
            for entry in self.record.steps(task):
                if entry.state == UNKNOWN:
                    self.record.resolve_unknown(entry.key, False, evidence={"by": "user_request"})
        self.task += 1

    def cancel_turn(self, reason="revoked"):
        turn, self.turn = self.turn, None
        if turn is not None:
            self.receipts = [dict(e) for e in turn.receipts]
            turn.cancel(reason)

    def drop_queue(self):
        self.queued.clear()
        self.routing.clear()


class LiveSessions:
    """guide, publish: the Guide and the feed's publish. enabled() -> whether the screen_live plug-in is on.
    paused() -> whether the screen intake is off (screen_paused). provider() -> the live_provider setting. language() ->
    the language she speaks. voice() -> the relay to voice a reply on, None to show it only. router(key) -> the session's
    live.router.Router, None for none."""

    def __init__(self, guide, publish, enabled, paused, provider, language, voice, clock=time.monotonic,
                 api_key=lambda: "", character=lambda: "", controller=lambda: None, wake_voice=lambda: None,
                 appearance=lambda: "game", trace=None, allow_text=lambda: False,
                 allow_browser=lambda: False, allow_page=lambda: False, user_turn=lambda active: None,
                 router=lambda key: None, secure_input=lambda: False, window_blocked=lambda window_id: None):
        self._router = router
        self._user_turn = user_turn
        self.allow_browser, self.allow_page = allow_browser, allow_page
        self.allow_text = allow_text
        self.trace = trace
        self._appearance = appearance
        self._wake_voice = wake_voice
        self.enabled = enabled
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
        self._ended = None  # why the last session ended
        self._starting_scope = None
        self._announced = None
        self._last_usage = None  # totals only, from the last session in this process

    def active(self):
        """For the ambient speech gate, including during negotiation. No acquisition of the switch lock."""
        return self._live is not None or self._opening is not None

    def browser_step(self, identity, reply, ok, *, title="", loaded=False, root=False, links=None):
        """One foreground document per live session. A lost acknowledgement must not replay a step."""
        with self._lock:
            live = self._live
            if not live or not self.enabled() or not plugins.on("computer_use") or self._paused():
                return {}
            # A dispatch acknowledgment describes the source tab, possibly after a newer
            # document has already connected. Never replace a fresh document with a stale ACK.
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
                # A changed document in the same foreground tab can only refuse. An old or duplicate
                # response cannot turn a refusal into success, or undo an already accepted dispatch.
                same = turn.browser == identity
                if turn.issued and turn.browser_ok is None and reply == turn.input_id and \
                        (same or ok is False and identity[:2] == turn.browser[:2]):
                    turn.browser_ok = ok is True
                    turn.journal.elapsed("action_to_readback", turn.browser_sent)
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
            if self._live and self.enabled() and not self._paused():
                self._live.reactor.reached(speech_id, started)

    def measurements(self):
        with self._lock:
            live = self._live
            return {"samples": live.timings.samples(), "receipts": list(live.receipts),
                    "usage": {**live.timings.usage(), **(live.router.usage() if live.router else {})}} if live else {}

    def _track(self, live, controller, ident):
        with self._lock:
            if live is not self._live:
                return
            live.jobs[ident] = None
        # A job can finish before submit_job returns. Check once after subscribing to its events.
        job = controller.jobs.store.get(ident)
        if job:
            self.job_updated(ident, job["state"])

    def job_updated(self, ident, state):
        """Only this session's own background tasks may report. Never send the result back to the model."""
        with self._lock:
            live = self._live
            if live is None or ident not in live.jobs:
                return
            if state in ("succeeded", "needs_review", "failed", "cancelled", "interrupted", "waiting_user"):
                live.jobs[ident] = state
                self._report_jobs(live)
            elif state in ("queued", "running"):
                live.jobs[ident] = None

    def _report_jobs(self, live):
        """jobs: None while a job runs, its state until reported, "reported" for one waiting on the user. A request
        waiting for her goes first."""
        self._dequeue(live)
        if live.turn or live.waiting or live.audio_mode or live.draft_id or not live.jobs or self._paused() or \
                not self.enabled():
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
            code = {"succeeded": "job_done", "waiting_user": "job_waiting",
                    "needs_review": "job_waiting"}.get(state, "job_failed")
            live.reactor.say(Say(message(code, self._language()), True, live.high_water, live.revision))

    def _dequeue(self, live):
        """Once nothing runs or waits, the oldest request typed while she acted starts; one that cannot start is told
        and the next one goes."""
        while live.queued and not (live.turn or live.waiting or live.audio_mode or live.draft_id or live.notice or
                                   live.dormant or live.backlog is not None or live.done.is_set() or self._paused()
                                   or not self.enabled()):
            goal, request, answer, route_ms = live.queued.popleft()
            self._renew(live)
            live.request_id = request
            try:
                self._request(live, goal, "auto", decided=_decided(goal, answer, route_ms))
            except ProviderError as error:
                live.session.finish(live.revision)
                self._notice(live, error.code)

    def _renew(self, live):
        """A new request once nothing runs: as _interrupt, but what she still says goes on."""
        live.new_request()
        live.revision += 1
        live.session.interrupt()
        live.voice_anchor = live.operating = None
        live.takeover = []

    def _during(self, live, text, egress, request, accepted):
        """A request typed while she acts. A correction or a change of mind cuts her work; another task or a question
        waits until she is done, as the router says; without its answer the local rules do."""
        goal = egress.user_text(text) if egress else text
        turn = live.turn
        waiting = len(live.queued) + len(live.routing)
        if live.router and waiting < QUEUE:
            ticket = object()
            live.routing.append(ticket)
            state = "operating: " + outside(turn.goal)[:80] if turn.goal else "operating"
            threading.Thread(target=self._triage, args=(live, live.router, goal, state, request, ticket),
                             name="live-route", daemon=True).start()
            return accepted()
        if waiting >= QUEUE and not _acts(goal):
            return 409, {"error": "queue_full"}
        self._place(live, goal, request, None, None)
        return accepted()

    def _triage(self, live, router, goal, state, request, ticket):
        started = time.monotonic()
        answer = router.route(goal, state, BUDGET)
        route_ms = round((time.monotonic() - started) * 1000)
        with self._lock:
            # A stop, a takeover or the session's end dropped the ticket meanwhile.
            if self._live is not live or ticket not in live.routing:
                return
            live.routing.remove(ticket)
            try:
                self._place(live, goal, request, answer, route_ms)
            except ProviderError as error:
                live.session.finish(live.revision)
                self._notice(live, error.code)
                self._dequeue(live)

    def _place(self, live, goal, request, answer, route_ms):
        """Under _lock: start, queue or stop on a request typed while she acted; answer: the router's, None for the
        local rules. Her work may have ended meanwhile: then it starts at once."""
        acting = live.turn is not None and live.turn.mode == "act"
        route = answer["route"] if answer else None
        # Only an act can be a correction of her work: a question waits, whatever the router says of when.
        now = route in ("act", "handoff") and answer.get("when", "now") == "now" if answer else _acts(goal)
        # A refusal ("don't delete anything") never waits behind the work it refuses.
        if route == "stop" or acting and not now and forbids_action(goal):
            live.drop_queue()
            if live.turn or live.waiting or self._speaking():
                self._interrupt(live, keep_notes=False, reason="stopped")
                self._notice(live, "interrupted")
            self._report_jobs(live)
            return
        # A recording holds the next request, as a typed one is refused during it.
        if acting and not now or live.audio_mode or live.draft_id:
            live.queued.append((goal, request, answer, route_ms))
            turn = live.turn
            if acting and live.notice and live.notice["code"] == "acting" and live.notice.get("token") == turn.input_id:
                # The shell keeps watching for the user's input only through an acting notice with this token.
                self._notice(live, "acting", token=turn.input_id,
                             hint=message("queued", self._language()).format(n=len(live.queued)))
            return
        if live.turn or live.waiting:
            live.operating = outside(live.turn.goal)[:80] if acting and live.turn.goal else None
            live.new_request()
            self._interrupt(live, keep_queue=True)
            live.takeover = []
        else:
            self._renew(live)
        live.request_id = request
        self._request(live, goal, "auto", decided=_decided(goal, answer, route_ms))

    def test_connection(self):
        """Negotiate only. No character prompt, live feed, input, generation or capture for this probe."""
        with self._lock:
            if self._live is not None or self._opening is not None:
                return 409, {"error": "already_sharing"}
            self._opening = ticket = object()
        try:
            probe = open_session(self._provider(), Config("", DESKTOP_SIDE, self._language(), self._api_key()))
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

    def start(self, scope="window", fps=30, video=False):
        """(status, body): opens a session on the live_provider setting's model; one already on is kept."""
        with self._lock:
            if self._live is not None:
                if self._live.scope != scope or self._live.fps != fps or self._live.video != video:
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
            side = FRAME_SIDE if scope == "window" else DESKTOP_SIDE
            prompt = PROMPT.format(language=language, scope="the large display under the cursor and smaller read-only previews"
                                   if scope == "desktop" else "the display under the cursor" if scope == "display" else "the front window")
            prompt += f" Use {SHORTCUT_MODIFIER} for primary keyboard shortcuts on this computer."
            character = self._character()
            if character:
                prompt += f" You are the user's desktop companion {character}."
            try:
                timings = Timings()
                page_text = self._appearance() == "page"
                config = Config(prompt, side, language, key, timings, page_text=page_text)
                session = open_session(name, config)
            except ProviderError as error:
                failure = error.code
                LOG.info("live session not opened: %s", error.code)
                return (409 if error.code in ("no_model", "missing_api_key") else 502), {"error": error.code}
            def measure(window_id, x, y):
                if live.capture_id:
                    self._publish("live.layout", dict(session_id=live.session_id, capture_id=live.capture_id,
                                                       window_id=window_id, x=x, y=y))

            live = _Live(session, Reactor(self._voice, self._guide, self._publish, language, self._clock,
                                          lambda key, revision: self._dismissed(live, key, revision),
                                          revision=lambda: live.revision, page_text=page_text, measure=measure),
                         self._clock(), scope, fps, video, timings, name)
            live.config = config
            live.router = self._router(key)
            with self._lock:
                if self._opening is not ticket or self._paused() or not self.enabled():
                    failure = "paused"
                    session.close()
                    if live.router:
                        live.router.close()
                    return 409, {"error": "stopped"}
                self._live, self._ended = live, None
                self._opening = None
                self._starting_scope = None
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
        """Ends the session on for cause, cutting what she still says of it; False when none was on."""
        with self._lock:
            if self._opening is not None:
                self._opening = None
                if self._starting_scope:
                    self._starting_scope, self._ended = None, "stopped"
                    self._announce()
                LOG.info("live session start cancelled: cause=%s", cause)
                return True
            live = self._live
        return live is not None and self._end(live, "stopped", cut=True, cause=cause)

    def _acquire_view(self, live, *, source=None):
        """One short-lived host capture per visual request, independent of the sharing grant."""
        if not live.capture_id:
            live.capture_error = None
            live.capture_id = secrets.token_hex(12)
            # The shared feed must not contain an installed app name, domain or query.
            live.capture_source = hashlib.sha256((live.capture_id + source).encode()).hexdigest() if source else None

    def _release_view(self, live, reason="revoked"):
        live.active = self._clock()  # every turn ends here: the idle minute counts from now
        if live.waiting:
            live.waiting.step("end", "cancelled", reason=reason)
            live.waiting = None
        if live.capture_id or live.single_view:
            live.single_view = False
            live.capture_id = live.capture_source = live.last = live.pixels = live.moving = None
            live.frames.clear()
            live.view_epoch += 1
            live.session.invalidate()
            self._frames.notify_all()

    def invalidate(self, session_id=None, seq=None, error=None, moving=False, capture_id=None):
        """Drop the old view immediately, including while waiting for the next permitted frame."""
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
            if error == "permission_denied" or error == "capture_failed" and live.scope != "window" and not live.capture_source:
                # Losing the desktop track is terminal. Only a window stream can recover on a new front window.
                return self._end(live, error, cut=True)
            if error and error != "blocked":
                live.capture_error = error
            live.moving = None
            if moving and not error and live.last and live.scope == "window" and not (live.turn or live.audio_mode or live.notice):
                view = live.frames[live.last[0]]
                old = view["bounds"]
                # No screenshot, control lease or confirmation survives. Only the shell can attest
                # to the same visible pixels, monitor, process, non-editable focus and uncovered view.
                live.moving = (view["seq"], view["pid"], view["window_id"], view["width"], view["height"],
                               old["width"], old["height"])
            live.frames.clear()
            live.pixels = None
            live.view_epoch += 1
            live.browser = None
            live.takeover = []
            live.last = None
            # Opening a browser intentionally replaces the shared window. Keep only its readback;
            # no desktop lease or pending review can survive a window change.
            landing = live.turn and (live.turn.landing or live.turn.issued or live.turn.reading_launch) and not error and not live.turn.review_id
            # A change during first capture is just as significant as one during a click.
            # Never let the new window silently fulfil a request meant for the old one.
            interrupted = (live.turn is not None and not landing) or live.waiting or live.audio_mode is not None or live.draft_id is not None
            live.audio_mode = live.voice_target = live.voice_egress = None
            live.voice_anchor = None
            if interrupted:
                self._interrupt(live, keep_notes=False, reason=error or "view_changed")
                self._notice(live, error or "interrupted")
            elif not landing:
                live.reactor.close(True, keep_notes=live.moving is not None)
                if live.notice:
                    self._notice(live, "ready")
            live.session.invalidate()
            self._announce()
            self._frames.notify_all()
            return True

    def frame(self, seq, jpeg, width, height, window_id, bounds, captured_at, change_ratio, pid=None, session_id=None,
              screens=None, focus=None, views=None, left=None, capture_ms=None, regions=None, gap=False, moved_from=None,
              capture_id=None, window=None, secure_input=False):
        """A filtered desktop composite or an isolated window. Only the focused target may be acted on."""
        with self._lock:
            live = self._live
            if live is None or session_id is not None and live.session_id != session_id:
                return 409, {"error": "no_session"}
            if (live.scope != "window" and not live.capture_source) != bool(screens):
                return 409, {"error": "scope_changed"}
            if live.single_view or live.dormant or live.backlog is not None or \
                    (capture_id is not None and capture_id != live.capture_id):
                return 200, {"taken": False, "reason": "stale_capture"}
            reason = self._refused(live, seq, window_id=window_id, window=window, secure_input=secure_input)
            if reason is not None:
                return 200, {"taken": False, "reason": reason}
            live.high_water = seq
            live.capture_error = None
            geometry = (pid, window_id, width, height, bounds, screens, focus, views, left)
            if live.last and live.frames[live.last[0]]["geometry"] != geometry:
                self.invalidate(session_id, moving=moved_from is not None and not gap and live.pixels == jpeg)
                if capture_id is not None and capture_id != live.capture_id:
                    return 200, {"taken": False, "reason": "stale_capture"}
            if live.moving is not None:
                if gap or not pid or live.moving != (moved_from, pid, window_id, width, height, bounds["width"], bounds["height"]):
                    live.reactor.unmark_all()
                live.moving = None
            previous = live.frames[live.last[0]] if live.last else None
            same = previous and not gap and live.pixels == jpeg
            picture = previous["picture"] if same else seq
            live.pixels = jpeg
            live.frames[seq] = {"seq": seq, "changes": changes(previous, regions, seq, same),
                                "picture": picture, "pid": pid, "window_id": window_id, "width": width, "height": height,
                                "bounds": dict(bounds), "screens": screens, "focus": focus, "views": views, "left": left,
                                "captured_at": captured_at, "change_ratio": change_ratio, "geometry": geometry}
            while len(live.frames) > FRAMES_KEPT:
                live.frames.popitem(last=False)
            live.last = (seq, (pid, window_id))
            live.timings.count(turn=live.revision, frames_received=1)
            if capture_ms is not None:
                live.timings.record("capture", capture_ms / 1000, seq=seq)
            self._frames.notify_all()
            live.session.frame(seq, jpeg, width, height, 0 if screens else window_id, captured_at, views)
            if not previous:
                self._announce()
        return 200, {"taken": True, "reason": None}

    def review_offer(self, text):
        """Offer an idle session a proposal. Only confirmation may acquire the current view."""
        text = text.strip()
        if not text or len(text) > 2000 or forbids_live(text) or takes_over(text) or background_request(text) or stops(text):
            return None
        writing = destination(text) is not None or classify(text) == "act"

        def eligible(live):
            return (live is not None and self.enabled() and not self._paused() and not live.waiting
                    and not live.turn and not live.notice and not live.audio_mode and not live.draft_id
                    and (not writing or plugins.on("computer_use")))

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
                now.view_epoch += 1  # Consume this offer even if the user declines it.
                title = {"en": "Send this request to live collaboration? API usage is billed separately.",
                         "ja": "この依頼をリアルタイム共有に送りますか？ API の利用料が別途かかります。"}.get(
                             self._language(), "将以下请求交给实时桌面协作？使用 API 单独计费。")
                self._notice(now, "review", token=secrets.token_hex(12), label=title + "\n" + text, transfer=text)
                return {"status": "awaiting_user_confirmation", "effect": "not_executed"}
        return propose

    def _notice(self, live, code, **details):
        # Keep review text out of the shared replay history. Only the host may read a pending proposal.
        progress = code in ("choosing", "lookingUp", "readingResult", "retryTool", "responding")
        if progress and live.turn:
            details["token"] = live.turn.input_id
        pending = progress or code in ("readingView", "transcribing", "acting", "yielding", "review", "practice", "manual")
        live.notice = {"code": code, **details} if pending else None
        public = {} if code in ("review", "manual") else {k: v for k, v in details.items() if k in ("token", "hint", "monitor")}
        if live.panel_reply and code == "ready":
            public["answer"] = True
        self._publish("live.notice", {"session_id": live.session_id, "code": code, **public})
        self._announce()

    def _new_picture(self, turn, after, timeout):
        with self._frames:
            live = turn.live
            sequence, captured = after
            def fresh():
                # Coarse clocks can give two captures and a press the same time. A later sequence is
                # required even if the earlier frame's clock was ahead. It only authorizes a re-read.
                return not turn.current() or live.last and live.last[0] > sequence and \
                    live.frames[live.last[0]]["captured_at"] >= captured
            if self._frames.wait_for(fresh, timeout) and turn.current():
                return live.frames[live.last[0]]
            return None

    def _dismissed(self, live, key, revision):
        """revision: the request the closed mark was made under."""
        with self._lock:
            if live is self._live:
                # Closing an earlier note doesn't submit or revoke a local draft, nor cut a newer request.
                # No provider response is running while the panel holds its text for review.
                if live.draft_id or revision != live.revision:
                    live.session.dismissed(key)
                    return
                self._interrupt(live, keep_notes=True)
                live.session.dismissed(key)
                self._notice(live, "ready")

    def input(self, data, egress):
        if data.get("phase") not in ("text", "commit", "confirm"):
            return self._input(data, egress)
        with self._lock:
            live = self._live
            before = live and (live.waiting or live.turn)
            result = self._input(data, egress)
            active = live and live is self._live and (live.waiting or live.turn)
            if result[0] != 200 or not active or active is before:
                return result
            journal = live.waiting or live.turn.journal
        # Voice and assistive input need not reset the OS idle timer. Like normal chat, only a
        # submitted request signals presence. Subscribers run outside the collaboration lock.
        self._user_turn(lambda: not journal.ended)
        return result

    def _input(self, data, egress):
        """Only the dedicated panel holds this session. No ordinary /say, observation or partial can act."""
        with self._lock:
            live = self._live
            if live is None or data["session_id"] != live.session_id or \
                    data["phase"] != "end" and (self._paused() or not self.enabled()):
                return 409, {"error": "no_session"}
            mode, phase = data["mode"], data["phase"]
            if phase in ("evidence", "bars"):
                turn = live.turn
                if not turn or not turn.current() or turn.read_started is None or \
                        (not turn.bar_request if phase == "bars" else turn.context not in ("table", "readback")) or data["token"] != turn.read_id or \
                        data["seq"] != turn.first_seq or turn.read_done.is_set():
                    return 409, {"error": "stale_turn"}
                if self.allow_text() and plugins.on("screen_reading"):
                    if phase == "bars":
                        turn.bars = data["bars"]
                    else:
                        turn.lines = data["lines"]
                turn.journal.elapsed("visual_measure" if phase == "bars" else "ocr", turn.read_started)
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
            if live.backlog is not None and phase != "end":
                live.backlog.append((data, egress))
                return 200, {"ok": True}
            if phase == "practice":
                turn = live.turn
                if not turn or turn.mode != "guide" or not turn.practice or data["token"] != turn.input_id:
                    return 409, {"error": "stale_turn"}
                turn.attempted.set()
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
                if not turn or turn.review_id or turn.mode not in ("auto", "act") or data["token"] != turn.input_id:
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
                # The user's own input while she acts makes her step aside; a stop has no input kind, and drops what
                # waits for her too.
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
                if turn.mode in ("act", "auto"):
                    live.takeover = live.receipts
                    live.session.feedback(live.revision, live.receipts + [{"skipped": "user_takeover"}])
                self._notice(live, "interrupted")
                return 200, {"ok": True}
            if phase == "begin" and mode == "act" and not plugins.on("computer_use"):
                return 409, {"error": "computer_use_off"}
            if phase in ("text", "begin", "draft_begin") and self._voice() is not None:
                self._wake_voice()
            if phase in ("confirm", "decline"):
                if live.notice and "transfer" in live.notice:
                    if live.notice["token"] != data.get("token") or "text" in data or live.turn or live.audio_mode:
                        return 409, {"error": "stale_review"}
                    text = live.notice["transfer"]
                    self._notice(live, "ready")
                    if phase == "decline":
                        return 200, {"ok": True}
                    # Re-enter the panel's normal text path, including intent, permissions and fresh target checks.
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
                if phase != "pcm":
                    self._announce()
                if request:
                    live.requests.add(request)
                return 200, {"ok": True}

            # A local dictation carries no audio or partial text. Preserve the same edit anchor
            # as spoken input until the user submits the edited line or abandons it.
            draft = data.get("draft_id")
            if draft and phase != "draft_begin" and draft != live.draft_id:
                return 409, {"error": "stale_draft"}
            if phase in ("draft_ready", "draft_discard"):
                if live.audio_mode == "draft":
                    live.audio_mode = None
                    live.reactor.rest()
                if phase == "draft_discard":
                    live.voice_anchor = live.draft_id = live.draft_target = live.operating = None
                self._report_jobs(live)
                return accepted()
            if phase == "text":
                if live.audio_mode:
                    return 409, {"error": "recording"}
                text = data["text"].strip()
                stop = stops(text)
                moved = bool(draft) and live.draft_target is not None and data.get("target") != live.draft_target
                if moved and not stop and (destination(text) or needs_view(text, classify(text))):
                    return 409, {"error": "stale_draft"}
                if not stop:
                    was_acting = live.turn and live.turn.mode == "act"
                    if was_acting and not draft and not takes_over(text):
                        return self._during(live, text, egress, request, accepted)
                    if not draft:  # a draft's was taken when it began, and the turn it cut is gone
                        live.operating = outside(live.turn.goal)[:80] if was_acting and live.turn.goal else None
                    anchor = live.voice_anchor if draft else None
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
                    return accepted()
                # A stop phrase stops what she is doing or saying and the session goes on. With nothing to stop, only
                # a plain stop command ends the session. A dictation that cut her work already stopped it.
                live.drop_queue()
                if live.turn or live.waiting or self._speaking() or draft and live.voice_cut:
                    live.voice_cut = False
                    self._interrupt(live, keep_notes=False, reason="stopped")
                    self._notice(live, "interrupted")
                    self._report_jobs(live)
                    return accepted()
                if parse_command(text, names=()) != {"action": "stop"}:
                    return accepted()
            elif phase != "end":
                if phase in ("begin", "draft_begin"):
                    if live.audio_mode:
                        return 409, {"error": "recording"}
                    was_acting = live.turn and live.turn.mode == "act"
                    live.operating = outside(live.turn.goal)[:80] if was_acting and live.turn.goal else None
                    live.voice_cut = bool(live.turn or live.waiting) or self._speaking()
                    live.new_request()
                    self._interrupt(live, keep_queue=True)
                    if was_acting:
                        live.takeover = live.receipts
                    if mode not in ("act", "auto"):
                        live.takeover = []
                    live.draft_id, live.draft_target = draft, data.get("target")
                    live.audio_mode, live.audio_bytes = "draft" if draft else mode, 0
                    live.voice_target = live.last[1] if live.last else None
                    live.voice_egress = egress
                    frame = live.frames.get(live.last[0]) if live.last else data.get("target")
                    if data.get("unbound"):
                        frame = None
                    live.reactor.listen(frame, lambda: not live.done.is_set() and self.enabled() and not self._paused())
                    if mode in ("act", "auto") and frame and frame["pid"] and plugins.on("computer_use"):
                        if draft and frame.get("focus_id"):
                            # Both ends of the draft must report the same focused element and empty selection.
                            # Only a confirmed write should inspect this window's contents.
                            live.voice_anchor = frame
                        else:
                            threading.Thread(target=self._pin_edit, args=(live, live.revision, frame),
                                             name="live-voice-target", daemon=True).start()
                    if draft:
                        return accepted()
                elif mode != live.audio_mode:
                    return 409, {"error": "no_recording"}
                if phase == "pcm":
                    live.audio_bytes += len(data["pcm"]) * 3 // 4
                if phase in ("commit", "discard"):
                    live.audio_mode = None
                    if phase == "discard":
                        live.voice_anchor = None
                        live.reactor.rest()
                    if phase == "commit" and live.audio_bytes < 4800:
                        live.voice_anchor = None
                        live.reactor.rest()
                        live.session.audio("discard", "", mode)
                        self._announce()
                        return 400, {"error": "short_audio"}
                try:
                    if phase == "commit":
                        if mode == "act" and (not live.last or live.last[1] != live.voice_target or not live.voice_target[0]):
                            raise ProviderError("no_live_window")
                        self._request(live, None, mode)
                    live.session.audio(phase, data.get("pcm", ""), mode)
                    if phase == "commit" and live.reactor.acknowledge():
                        live.timings.elapsed("submit_to_acknowledgement", live.turn.started, turn=live.revision)
                except ProviderError:
                    self._interrupt(live)
                    live.audio_mode = None
                    self._notice(live, "interrupted")
                    live.voice_anchor = None
                    live.session.audio("discard", "", mode)
                    raise
                return accepted()
        self._end(live, "stopped", cut=True, cause="user" if phase == "end" else "stop_phrase")
        return 200, {"ok": True}

    def _pin_edit(self, live, revision, frame):
        # Read once during speech. Neither this snapshot nor its selection goes to the model.
        def current():
            return live is self._live and live.revision == revision and live.audio_mode in ("act", "auto", "draft") and \
                self.enabled() and plugins.on("computer_use") and not self._paused()

        if not current():
            return
        desktop = Desktop(self._controller(), frame, current, read_only=True)
        try:
            desktop.acquire()
            anchor = edit_anchor(desktop.view)
            with self._lock:
                if current():
                    live.voice_anchor = anchor
        except Refused:
            pass  # A late or unreadable selection cannot authorize a write.
        finally:
            desktop.close()

    def _speaking(self):
        relay = self._voice()
        return relay is not None and relay.busy()

    def _interrupt(self, live, *, keep_notes=True, reason="revoked", keep_queue=False):
        """keep_queue: the user's next request cut her work, so what waited for her still does."""
        live.active = self._clock()
        if not keep_queue:
            live.drop_queue()
        if live.audio_mode == "draft":
            live.audio_mode = None
        live.voice_anchor = live.draft_id = live.draft_target = None
        live.notice = None
        live.panel_reply = live.request_id = None
        live.cancel_turn(reason)
        self._release_view(live, reason)
        live.quiet_until = 0
        heard = live.reactor.close(True, keep_notes=keep_notes)
        live.revision += 1
        live.session.interrupt(heard)
        self._frames.notify_all()

    def _acknowledge(self, live, receipts):
        live.takeover = []
        live.receipts = receipts
        live.reactor.say(Say(takeover_reply(receipts, self._language()), True, live.high_water, live.revision))
        self._notice(live, "ready")

    def _request(self, live, text, mode, *, spoken=False, journal=None, decided=None, moved=False, carry=None):
        """moved: a dictation whose focused target changed since it began; carry: the turn a lost connection cut on this
        request, whose progress the new one takes up."""
        if journal is None:
            journal = Journal(self.trace, live.timings, live.revision, live.last[0] if live.last else None)
            live.reactor.bind(journal)
            journal.step("input", source="voice" if text is None or spoken else "text", model=live.model)
        try:
            self._route(live, text, mode, spoken, journal, decided, moved, carry)
        except ProviderError as exc:
            self._release_view(live)
            self._announce()
            journal.step("end", "blocked", reason=exc.code)
            raise

    def _route(self, live, text, mode, spoken, journal, decided=None, moved=False, carry=None):
        """decided: what the router's answer made of an automatic text request: (mode, view, by, route_ms, granted, handoff,
        many)."""
        target = None
        automatic = mode == "auto"
        research = granted = handoff = many = False
        view, by, route_ms = None, "local", None
        if decided:
            mode, view, by, route_ms, granted, handoff, many = decided
        elif automatic and text is not None:
            target = destination(text)
            mode = "act" if target else classify(text)
            research = (mode in ("ask", "guide") or bool(target and target.kind == "search")) and lookup.requested(text)
            if research or no_view(text):
                target, mode = None, "ask"
            elif mode != "act" and live.router:
                self._consult(live, text, mode, spoken, journal, moved)
                return
        if mode == "auto":
            # Wait for the final transcript. Stop or a changed view revokes this pending turn.
            live.turn = Turn(self, live, mode, None, None, journal=journal)
            if plugins.on("computer_use"):
                self._notice(live, "transcribing", token=live.turn.input_id)
            return
        if mode == "act" and not target and not automatic and not live.last and not background_request(text):
            raise ProviderError("no_live_window")
        if mode == "act" and not plugins.on("computer_use"):
            raise ProviderError("computer_use_off")
        visual = bool(text and automatic and not target and not research and not handoff and not background_request(text) and
                      (needs_view(text, mode) if view is None else mode == "act" or view))
        if visual and not live.last:
            # Return the receipt now. Input, takeover and end must remain usable during native startup.
            live.waiting = journal
            token = live.notice["token"] if live.notice and live.notice["code"] in ("transcribing", "readingView") \
                else secrets.token_hex(12)
            self._acquire_view(live)
            self._notice(live, "readingView", token=token, monitor=mode == "act")
            threading.Thread(target=self._await_view, args=(live, text, spoken, journal, decided), name="live-view",
                             daemon=True).start()
            return
        if decided and not visual:
            self._release_view(live)  # the view the router's wait began is not needed
        frame = live.frames.get(live.last[0]) if live.last else None
        journal.step("route", mode=mode, destination="lookup" if research else target.kind if target else None,
                     has_view=bool(frame), has_target=bool(frame and frame["pid"]), by=by,
                     **({"route_ms": route_ms} if route_ms is not None else {}))
        if mode == "act" and not target:
            if not (handoff or background_request(text)) and (
                    not frame or not frame["pid"] or frame.get("screens") and
                    not (frame.get("focus") and overlaps(frame["screens"][0], frame["focus"]))):
                raise ProviderError("no_live_window")
            if text is not None and not granted and not permits(text):
                mode = "guide"
        live.turn = Turn(self, live, mode, frame, text, destination=target, spoken=spoken, journal=journal,
                         granted=granted, handoff=handoff, many=many)
        if carry is not None:
            live.turn.carry(carry)
        live.turns += 1
        live.turn.may_lookup = automatic and mode == "ask"
        if research:
            live.turn.context = "lookup"
        live.voice_anchor = None
        if live.notice and live.notice["code"] in ("transcribing", "readingView"):
            # A stop in flight must still apply after the first image or final transcription.
            live.turn.input_id = live.notice["token"]
            live.turn.quiet_until = live.quiet_until
            live.quiet_until = 0
            live.notice = None
        if mode == "act":
            self._notice(live, "acting", token=live.turn.input_id)
        if text is not None and not target and not live.turn.context and mode != "act":
            request_mode = mode
            if automatic and not visual:
                request_mode = "plain"
            elif automatic and mode == "ask" and description_only(text):
                # A spoken description has no click, annotation or follow-up measurement to guard.
                # Retire the host track now. Only the provider needs this one frame until send.
                live.single_view = True
                live.capture_id = live.pixels = None
                live.turn.may_lookup = False
                request_mode = "describe"
            live.session.text(text, request_mode)
        if mode != "act" and not live.turn.context:
            self._notice(live, "responding")
        self._announce()
        live.turn.start()

    def _consult(self, live, text, mode, spoken, journal, moved):
        """Under _lock: the input returns now, the router decides off the lock, a stop or newer request wins; mode: the local
        rules' decision, kept when the router gives no answer; moved: as _request's."""
        live.waiting = journal
        token = live.notice["token"] if live.notice and live.notice["code"] == "transcribing" else secrets.token_hex(12)
        if not live.last:
            self._acquire_view(live)
        self._notice(live, "readingView", token=token, monitor=False)
        state = "operating: " + live.operating if live.operating else "idle"
        threading.Thread(target=self._decide, args=(live, live.router, text, mode, state, spoken, journal, moved),
                         name="live-route", daemon=True).start()

    def _decide(self, live, router, text, mode, state, spoken, journal, moved):
        started = time.monotonic()
        answer = router.route(text, state, BUDGET)
        route_ms = round((time.monotonic() - started) * 1000)
        with self._lock:
            if self._live is not live or live.waiting is not journal or live.done.is_set():
                return
            live.waiting = None
            route = answer["route"] if answer else None
            if route == "stop":
                journal.step("route", mode="stop", by="model", route_ms=route_ms)
                live.drop_queue()
                self._release_view(live)
                live.voice_anchor = None
                live.session.finish(live.revision)
                live.reactor.rest()
                live.reactor.end()
                journal.step("end", "cancelled", reason="stopped")
                self._notice(live, "interrupted")
                self._report_jobs(live)
                return
            if moved and route in ("act", "handoff"):
                # The draft was spoken for another focused control: no write may reach this one.
                self._release_view(live)
                live.voice_anchor = None
                live.session.finish(live.revision)
                journal.step("end", "blocked", reason="stale_draft")
                self._notice(live, "stale_draft")
                self._report_jobs(live)
                return
            # Every answer carries the view: the router sees no screen, so it cannot say when one is needed.
            decided = _decision(text, answer, mode, route_ms)
            try:
                self._request(live, text, "auto", spoken=spoken, journal=journal, decided=decided)
            except ProviderError as error:
                live.session.finish(live.revision)
                self._notice(live, error.code)
                self._dequeue(live)

    def _await_view(self, live, text, spoken, journal, decided=None):
        with self._frames:
            def current():
                return self._live is live and live.waiting is journal and not live.done.is_set()

            self._frames.wait_for(lambda: not current() or live.last or live.capture_error, 2.5)
            if not current():
                return
            live.waiting = None
            journal.elapsed("request_to_view")
            if not live.last or not self.enabled() or self._paused():
                reason = live.capture_error or "no_live_window"
                self._release_view(live)
                live.voice_anchor = None
                live.session.finish(live.revision)
                journal.step("end", "blocked", reason=reason)
                self._notice(live, reason)
                self._report_jobs(live)
                return
            try:
                self._request(live, text, "auto", spoken=spoken, journal=journal, decided=decided)
            except ProviderError as error:
                live.session.finish(live.revision)
                self._notice(live, error.code)
                self._dequeue(live)

    def state(self):
        """{"on", "wanted": active sharing permission, "capture_id": current request for pixels, "ended": why the last
        session ended while none is on, "frame_side"}."""
        with self._lock:
            live = self._live
            state = self._state()
            if live and live.notice:
                state["panel_pending"] = True
            if live and live.panel_reply:
                state["panel_answer"] = True
            # Queried explicitly by the host. Do not broadcast, persist or poll for usage.
            if live:
                state["usage"] = {"model": live.model, **live.timings.usage(), **(live.router.usage() if live.router else {})}
            elif self._last_usage:
                state["usage"] = self._last_usage()
            return state

    def expire(self):
        """Lets the session on go dormant once the user did nothing for IDLE_SECONDS: the seconds until it would, None
        when none is on any more."""
        with self._lock:
            live = self._live
            if live is None:
                return None
            now = self._clock()
            if live.dormant or live.backlog is not None:
                return IDLE_SECONDS
            if live.turn or live.waiting or live.audio_mode or None in live.jobs.values():
                live.active = now
                return 1  # busy: look again soon, so the idle minute counts from when the work ends
            left = live.active + IDLE_SECONDS - now
            if left > 0:
                return left
            # Decided and done under one lock hold: an action arriving meanwhile wakes it again.
            live.dormant = True
            live.dormancies += 1
            live.drop_queue()
            self._release_view(live, "idle")
            live.frames.clear()
            live.last = live.pixels = live.moving = None
            live.view_epoch += 1
            live.session.invalidate()
            self._frames.notify_all()
            self._announce()
        LOG.info("live session dormant")
        return IDLE_SECONDS

    def _wake(self, live):
        """Under _lock: the user acted on a dormant session. A connection that ended meanwhile opens again first."""
        live.dormant = False
        if live.offline:
            live.offline = False
            live.backlog = []
            threading.Thread(target=self._reconnect, args=(live,), name="live-wake", daemon=True).start()
        self._announce()

    def _reconnect(self, live):
        try:
            session = open_session(live.model, live.config)
        except ProviderError as error:
            LOG.info("live session not reopened: %s", error.code)
            self._end(live, "connection_failed", cut=True)
            return
        journal = None
        with self._lock:
            if self._live is not live:
                session.close()
                return
            lost, live.lost = live.lost, None
            changed = lost is not None and (self._paused() or not self.enabled() or live.capture_id != lost[1] or
                                            self._character() != lost[2])
            if not changed:
                live.session = session
                session.align(live.revision)
                if lost is not None:
                    live.retried = session
                    if live.last and live.pixels:
                        view = live.frames[live.last[0]]
                        session.frame(view["seq"], live.pixels, view["width"], view["height"],
                                      0 if view["screens"] else view["window_id"], view["captured_at"], view["views"])
                threading.Thread(target=self._read, args=(live,), name="live-events", daemon=True).start()
                backlog = live.backlog
                # A stop typed meanwhile ends the cut turn and supersedes what was typed before it.
                stop = next((i for i in reversed(range(len(backlog))) if backlog[i][0]["phase"] == "text" and
                             stops(backlog[i][0]["text"].strip()) or
                             backlog[i][0]["phase"] == "interrupt" and "input" not in backlog[i][0]), None)
                if lost is not None and lost[0] is not None:
                    if stop is None:
                        self._take_up(live, lost[0])
                    else:
                        backlog = backlog[stop + 1:]
                        live.drop_queue()
                        self._notice(live, "interrupted")
                live.backlog = None
                for data, egress in backlog:
                    try:
                        self._input(data, egress)
                    except ProviderError as error:
                        self._notice(live, error.code)
                if lost is not None:
                    self._dequeue(live)
                self._announce()
                if live.waiting or live.turn:
                    journal = live.waiting or live.turn.journal
        if changed:
            session.close()
            self._end(live, "connection_lost", cut=True)
            return
        LOG.info("live connection reopened: taking up its work" if lost is not None else
                 "live session awake on a new connection")
        if journal is not None:
            self._user_turn(lambda: not journal.ended)

    def _refused(self, live, seq, window_id=None, window=None, secure_input=False):
        """Under _lock: why a frame is not sent on, None when it is."""
        if self._paused() or not self.enabled():
            return "paused"
        if secure_input or self._secure_input():
            return "secure_input"
        if self.blacklist is not None:
            if self.blacklist._load().get("all"):
                return "blacklisted"
            if isinstance(window, dict) and (window.get("app") == HIDDEN["app"] or self.blacklist.hides(window)):
                return "blacklisted"
        if window_id:
            blocked = self._window_blocked(window_id)
            if blocked:
                return blocked
        if seq <= live.high_water:
            return "out_of_order"
        return None

    def _announce(self):
        # One sanitized snapshot per transition. The host alone reads the original proposal.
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
        reason = "paused" if self._paused() or not self.enabled() else None
        receiving = not reason and not live.single_view and bool(live.frames)
        notice = live.notice and live.notice["code"]
        phase = reason or notice or ("reconnecting" if live.lost is not None else "waking" if live.backlog is not None
                                     else "dormant" if live.dormant
                                     else "listening" if live.audio_mode else "transcribing" if live.turn and live.turn.mode == "auto"
                                     else "responding" if live.turn or live.waiting else "sharing" if receiving else "waiting")
        return {"on": True, "wanted": reason is None, "reason": reason, "ended": None,
                "receiving": receiving, "phase": phase, "pending": int(phase in ("review", "manual")),
                **({"dormant": True} if live.dormant else {}),
                **({"capture_id": live.capture_id} if live.capture_id and not reason else {}),
                **({"capture_source": live.capture_source} if live.capture_source and not reason else {}),
                **({"capture_error": live.capture_error} if live.capture_error else {}),
                "frame_side": DESKTOP_SIDE if live.scope != "window" and not live.capture_source else FRAME_SIDE, "scope": live.scope,
                "fps": live.fps, "video": live.video, "session_id": live.session_id,
                **({"watch_input": True} if plugins.on("computer_use") else {}),
                **({"page_text": True} if live.reactor.page_text else {})}

    def _read(self, live):
        """The session's events, carried out until it ends."""
        session = live.session
        reason = "protocol_error"  # its events ended without Ended
        heard = False  # an event came on this connection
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
            # Nothing was running: the user's next action opens a new connection.
            offline = self._live is live and live.dormant and live.turn is None
            if offline:
                live.offline = True
            # Once per loss: a connection reopened for it that is lost before any event of it ends the session.
            retry = self._live is live and reason == "connection_lost" and not live.dormant and not self._paused() and \
                self.enabled() and (heard or live.retried is not session)
            if retry:
                self._hold(live)
        if offline:
            LOG.info("live connection ended while dormant: %s", reason)
            session.close()
            return
        if retry:
            LOG.info("live connection lost while running: reconnecting")
            session.close()
            threading.Thread(target=self._reconnect, args=(live,), name="live-reconnect", daemon=True).start()
            return
        self._end(live, reason, cut=True)

    def _hold(self, live):
        """Under _lock: the connection was lost while the session ran. Nothing more is dispatched; the turn it cut is kept
        with the view and character it was on, to take up on the next connection. What she still says goes on."""
        live.lost = (live.turn, live.capture_id, self._character())
        live.backlog = []
        live.notice = None
        if live.waiting:
            live.waiting.step("end", "cancelled", reason="connection_lost")
            live.waiting = None
        live.cancel_turn("connection_lost")
        live.reactor.rest()
        live.reactor.end()
        live.revision += 1
        self._frames.notify_all()
        self._announce()

    def _take_up(self, live, turn):
        """Under _lock, on the new connection: an act the model was carrying out is asked again with what was dispatched
        of it, on the same view; a question is asked again; anything else was interrupted."""
        try:
            if turn.mode == "act" and turn.asked and live.last:
                self._request(live, turn.goal, "auto", decided=("act", True, "local", None, turn.granted, False, turn.many),
                              carry=turn)
            elif turn.mode in ("ask", "guide") and turn.goal:
                self._request(live, turn.goal, "auto")
            else:
                self._notice(live, "interrupted")
        except ProviderError as error:
            live.session.finish(live.revision)
            self._notice(live, error.code)

    def _react(self, live, event):
        """Under _lock: a Say or Mark made on a frame of a window the user left since is dropped."""
        if isinstance(event, Unmark):
            live.reactor.unmark(event.id)
            return
        if self._paused() or not self.enabled() or event.revision != live.revision:
            return
        turn = live.turn
        if isinstance(event, Interrupted):
            if event.frame_seq is not None:
                if live.last and live.last[0] <= event.frame_seq:
                    live.frames.clear()
                    live.last = live.pixels = None
                    live.view_epoch += 1
                    live.browser = None
                    self._announce()
                    self._frames.notify_all()
                # A background upload is independent of a local review or a recording.
                if not turn and live.audio_mode:
                    return
            if turn:
                turn.journal.step("interrupted", "failed", reason=event.reason)
                self._interrupt(live, reason=event.reason, keep_queue=True)
                unknown = any(r.get("sent") is not False and not r.get("verified") for r in live.receipts)
                text = message("sent" if unknown else event.reason, self._language())
                live.reactor.say(Say(text, True, live.high_water, live.revision))
            self._notice(live, event.reason)
            self._report_jobs(live)
            return
        if isinstance(event, Transcript):
            if turn and turn.mode == event.mode and turn.goal is None:
                text = event.text.strip()
                if takes_over(text):
                    live.drop_queue()
                    self._interrupt(live)
                    self._acknowledge(live, live.takeover)
                    return
                live.takeover = []
                goal = live.voice_egress.user_text(text) if live.voice_egress else text
                if event.mode == "auto":
                    live.timings.elapsed("submit_to_transcript", turn.started, turn=turn.revision)
                    live.turn = None
                    try:
                        if not goal:
                            raise ProviderError("short_audio")
                        if stops(goal):
                            # Speaking up already stopped her. With nothing cut, a plain stop command ends the session.
                            live.drop_queue()
                            if live.voice_cut or parse_command(goal, names=()) != {"action": "stop"}:
                                raise ProviderError("interrupted")
                            turn.journal.step("end", "cancelled", reason="stopped")
                            self._end(live, "stopped", cut=True, cause="stop_phrase")
                            return
                        self._request(live, goal, "auto", spoken=True, journal=turn.journal)
                        if live.turn:
                            live.turn.quiet_until = max(live.turn.quiet_until, turn.quiet_until)
                        elif live.waiting:
                            live.quiet_until = max(live.quiet_until, turn.quiet_until)
                    except ProviderError as error:
                        turn.journal.step("end", "blocked", reason=error.code)
                        live.voice_anchor = None
                        live.session.finish(live.revision)
                        live.reactor.rest()
                        live.reactor.end()
                        self._notice(live, error.code)
                        self._dequeue(live)
                    return
                turn.goal = goal
                turn.transcribed.set()
                live.timings.elapsed("submit_to_transcript", turn.started, turn=turn.revision)
            return
        if isinstance(event, Command) or isinstance(event, Say) and not event.text and event.final:
            if turn:
                turn.submit(event)
            return
        frame = live.frames.get(event.seq)
        if isinstance(event, Say):
            if frame is not None:
                live.reactor.say(event)
                if event.final:
                    self._publish("live.notice", {"session_id": live.session_id, "code": "ready"})
        elif frame is not None and event.seq == live.last[0]:
            live.reactor.mark(event, frame)

    def _watch(self, live):
        while True:
            left = self.expire()
            if left is None or live.done.wait(left):
                return

    def _end(self, live, reason, cut, cause=None):
        """live ends for reason, the `ended` the shell is told, and cause, the specific one only logged (reason when
        None); cut: what she still says of it too. False when it is not the session on."""
        with self._lock:
            if self._live is not live:
                return False
            seconds = int(self._clock() - live.started)
            self._live, self._ended = None, reason
            usage, routed = live.timings.final_usage_reader(live.model), live.router.usage() if live.router else {}
            self._last_usage = lambda: {**usage(), **routed}
            live.pixels = live.last = live.browser = live.notice = live.voice_anchor = live.voice_egress = live.moving = None
            live.frames.clear()
            live.audio_mode = live.voice_target = live.draft_id = live.draft_target = None
            live.done.set()
            live.panel_reply = live.request_id = None
            live.drop_queue()
            live.cancel_turn(reason)
            self._release_view(live, reason)
            self._frames.notify_all()
            live.reactor.close(cut)
            self._announce()
        live.session.close()
        if live.router:
            live.router.close()
        LOG.info("live session ended: %s", reason)
        states = [e.state for task in live.record.tasks() for e in live.record.steps(task)]
        LOG.info("live session summary: cause=%s ended=%s seconds=%d requests=%d turns=%d writes=%d unknown=%d dormant=%d",
                 cause or reason, reason, seconds, live.task, live.turns,
                 sum(s in (DISPATCHING, ACCEPTED, VERIFIED, UNKNOWN) for s in states), states.count(UNKNOWN),
                 live.dormancies)
        return True
