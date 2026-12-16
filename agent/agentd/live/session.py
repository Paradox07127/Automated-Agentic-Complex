"""The one live session at a time: pictures of the user's front window go to its model, at most one a second, none
while the screen intake is paused and none while she still answers the last one; what the model says and marks goes
out through the Reactor. A frame goes to the model only, never to disk or an observation store."""
from collections import OrderedDict
import logging
import threading
import time

from live.provider import Config, Ended, ProviderError, Say, Unmark, open_session
from live.reactor import Reactor

LOG = logging.getLogger(__name__)
PLUGIN = "screen_live"
MIN_INTERVAL = 1.0  # seconds between frames sent on: live models take one a second at most
CHANGE_MIN = 0.01  # share of its pixels a frame of the window last sent must have changed to be sent on
MAX_SECONDS = 30 * 60  # a session ends this long after it started
IDLE_SECONDS = 2 * 60  # a session ends once no frame went on and its model gave nothing this long
FRAME_SIDE = 1280  # long side, in pixels, of the frames the shell sends at most
FRAMES_KEPT = 64  # frames of the current window a reply or mark may still be made on
PROMPT = ("You watch the user's front window with them, one picture at a time, at most one a second. Speak only when "
          "something on it is worth saying, in one or two short sentences, in the language {language}. To show the "
          "user a place, mark it on the latest picture, in that picture's pixels.")


class _Live:
    def __init__(self, session, reactor, now):
        self.session, self.reactor = session, reactor
        self.started = self.active = now  # active: when the last frame went on or the model last gave something
        self.last = None  # (seq, window_id, clock time) of the last frame sent on
        self.frames = OrderedDict()  # seq -> {"window_id", "width", "height", "bounds"} of the current window's
        self.done = threading.Event()


class LiveSessions:
    """guide, publish: the Guide and the feed's publish. enabled() -> whether the screen_live plug-in is on.
    paused() -> whether the screen intake is off (screen_paused). provider() -> the live_provider setting. language() ->
    the language she speaks. voice() -> the relay to voice a reply on, None to show it only."""

    def __init__(self, guide, publish, enabled, paused, provider, language, voice, clock=time.monotonic):
        self.enabled = enabled
        self._guide, self._publish, self._paused = guide, publish, paused
        self._provider, self._language, self._voice, self._clock = provider, language, voice, clock
        self._lock = threading.Lock()
        self._starting = threading.Lock()  # one start opens a session at a time
        self._live = None
        self._ended = None  # why the last session ended

    def start(self):
        """(status, body): opens a session on the live_provider setting's model; one already on is kept."""
        with self._starting:
            with self._lock:
                if self._live is not None:
                    return 200, self._state()
            language = self._language()
            try:
                session = open_session(self._provider(), Config(PROMPT.format(language=language), FRAME_SIDE, language))
            except ProviderError as error:
                LOG.info("live session not opened: %s", error.code)
                return (409 if error.code == "no_model" else 502), {"error": error.code}
            live = _Live(session, Reactor(self._voice, self._guide, self._publish, language, self._clock,
                                          session.dismissed), self._clock())
            with self._lock:
                self._live, self._ended = live, None
                state = self._state()
                self._publish("live", state)
            threading.Thread(target=self._read, args=(live,), name="live-events", daemon=True).start()
            threading.Thread(target=self._watch, args=(live,), name="live-watch", daemon=True).start()
        LOG.info("live session on")
        return 200, state

    def stop(self):
        """Ends the session on, cutting what she still says of it; False when none was on."""
        with self._lock:
            live = self._live
        return live is not None and self._end(live, "stopped", cut=True)

    def frame(self, seq, jpeg, width, height, window_id, bounds, captured_at, change_ratio):
        """(status, body): a picture of the user's front window, sent on to the model or dropped, and why.
        bounds: the window's {"x", "y", "width", "height"} in points; change_ratio: the share of its pixels that changed
        since the last frame the shell took of it."""
        with self._lock:
            live = self._live
            if live is None:
                return 409, {"error": "no_session"}
            reason = self._refused(live, seq, window_id, change_ratio)
            if reason is not None:
                return 200, {"taken": False, "reason": reason}
            now = self._clock()
            if live.last is not None and live.last[1] != window_id:
                live.frames.clear()  # what the model makes of the window left is stale from here
            live.frames[seq] = {"window_id": window_id, "width": width, "height": height, "bounds": dict(bounds)}
            while len(live.frames) > FRAMES_KEPT:
                live.frames.popitem(last=False)
            live.last, live.active = (seq, window_id, now), now
            live.session.frame(seq, jpeg, width, height, window_id, captured_at)
        return 200, {"taken": True, "reason": None}

    def text(self, text):
        """What the user said goes to the session on; False when none is on."""
        with self._lock:
            live = self._live
            if live is None:
                return False
            live.active = self._clock()
            live.session.text(text)
        return True

    def state(self):
        """{"on", "wanted": whether the shell should take a frame now, "reason" it should not, "ended": why the last
        session ended while none is on, "frame_side"}."""
        with self._lock:
            return self._state()

    def expire(self):
        """Ends the session on once it ran MAX_SECONDS or gave and took nothing for IDLE_SECONDS: the seconds until
        it would, None when none is on any more."""
        with self._lock:
            live = self._live
            if live is None:
                return None
            now = self._clock()
            reason = "expired" if now >= live.started + MAX_SECONDS else "idle" if now >= live.active + IDLE_SECONDS \
                else None
            left = min(live.started + MAX_SECONDS, live.active + IDLE_SECONDS) - now
        if reason is None:
            return left
        self._end(live, reason, cut=True)
        return None

    def _refused(self, live, seq, window_id, change_ratio):
        """Under _lock: why a frame is not sent on, None when it is."""
        last = live.last
        if self._paused():
            return "paused"
        if last is not None and seq <= last[0]:
            return "out_of_order"
        if live.reactor.busy():
            return "held"
        if last is not None and self._clock() - last[2] < MIN_INTERVAL:
            return "rate"
        if last is not None and window_id == last[1] and change_ratio < CHANGE_MIN:
            return "unchanged"
        return None

    def _state(self):
        live = self._live
        if live is None:
            return {"on": False, "wanted": False, "reason": "no_session", "ended": self._ended, "frame_side": FRAME_SIDE}
        reason = "paused" if self._paused() else "held" if live.reactor.busy() else None
        return {"on": True, "wanted": reason is None, "reason": reason, "ended": None, "frame_side": FRAME_SIDE}

    def _read(self, live):
        """The session's events, carried out until it ends."""
        reason = "protocol_error"  # its events ended without Ended
        try:
            for event in live.session.events():
                if isinstance(event, Ended):
                    reason = event.reason
                    break
                with self._lock:
                    if self._live is not live:
                        return
                    live.active = self._clock()
                    self._react(live, event)
        except Exception:
            LOG.exception("live session events failed")
            reason = "provider_error"
        self._end(live, reason, cut=False)

    def _react(self, live, event):
        """Under _lock: a Say or Mark made on a frame of a window the user left since is dropped."""
        if isinstance(event, Unmark):
            live.reactor.unmark(event.id)
            return
        frame = live.frames.get(event.seq)
        if frame is None:
            LOG.info("live %s dropped: made on frame %d, stale", type(event).__name__, event.seq)
            if isinstance(event, Say):
                live.reactor.end()
        elif isinstance(event, Say):
            live.reactor.say(event)
        elif self._paused():
            LOG.info("live Mark dropped: screen paused")
        else:
            live.reactor.mark(event, frame)

    def _watch(self, live):
        while True:
            left = self.expire()
            if left is None or live.done.wait(left):
                return

    def _end(self, live, reason, cut):
        """live ends for reason, cut: what she still says of it too; False when it is not the session on."""
        with self._lock:
            if self._live is not live:
                return False
            self._live, self._ended = None, reason
            live.done.set()
            live.reactor.close(cut)
            self._publish("live", self._state())
        live.session.close()
        LOG.info("live session ended: %s", reason)
        return True
