"""One user-started desktop or window session, separate from ambient observation and chat."""
from collections import OrderedDict
import logging
import secrets
import threading
import time

from brain.parser import parse_command
from live.desktop import DesktopStep
from live.provider import REALTIME, VISUAL_GUIDE, Config, Ended, ProviderError, Say, Transcript, Unmark, open_session
from live.reactor import Reactor

LOG = logging.getLogger(__name__)
PLUGIN = "screen_live"
MAX_SECONDS = 30 * 60  # a session ends this long after it started
IDLE_SECONDS = 2 * 60  # a session ends once no frame went on and its model gave nothing this long
DESKTOP_SIDE = 2560
FRAME_SIDE = 1280  # long side, in pixels, of the frames the shell sends at most
FRAMES_KEPT = 64  # frames of the current window a reply or mark may still be made on
PROMPT = ("The user started an explicit session to work together on {scope}. Only respond to their requests. "
          "Answer briefly in {language}. For a visible target use the latest picture's pixels. "
          "Black areas may be private windows or gaps between displays. Never infer their contents.")
START = {"zh-Hans": "我来检查当前窗口。", "en": "I'll check this window.", "ja": "このウィンドウを確認します。"}


class _Live:
    def __init__(self, session, reactor, now, scope, fps):
        self.scope, self.fps = scope, fps
        self.audio_mode = self.voice_target = self.voice_egress = None
        self.audio_bytes = 0
        self.session, self.reactor = session, reactor
        self.session_id = secrets.token_hex(12)
        self.high_water = -1
        self.capture_error = None
        self.started = self.active = now  # active: when the last frame went on or the model last gave something
        self.last = None  # (seq, (pid, window_id)) of the last frame sent on
        self.frames = OrderedDict()  # seq -> {"window_id", "width", "height", "bounds"} of the current window's
        self.done = threading.Event()
        self.revision = 0
        self.step = None

    def cancel_step(self):
        step, self.step = self.step, None
        if step is not None:
            step.cancel()


class LiveSessions:
    """guide, publish: the Guide and the feed's publish. enabled() -> whether the screen_live plug-in is on.
    paused() -> whether the screen intake is off (screen_paused). provider() -> the live_provider setting. language() ->
    the language she speaks. voice() -> the relay to voice a reply on, None to show it only."""

    def __init__(self, guide, publish, enabled, paused, provider, language, voice, clock=time.monotonic,
                 api_key=lambda: "", character=lambda: "", controller=lambda: None):
        self.enabled = enabled
        self._api_key, self._character = api_key, character
        self._controller = controller
        self._opening = None
        self._guide, self._publish, self._paused = guide, publish, paused
        self._provider, self._language, self._voice, self._clock = provider, language, voice, clock
        self._lock = threading.Lock()
        self._live = None
        self._ended = None  # why the last session ended

    def test_connection(self):
        """Negotiate only. No character prompt, live feed, input, generation or capture for this probe."""
        with self._lock:
            if self._live is not None or self._opening is not None:
                return 409, {"error": "already_sharing"}
            self._opening = ticket = object()
        try:
            probe = open_session(REALTIME, Config("", DESKTOP_SIDE, self._language(), self._api_key()))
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

    def start(self, scope="window", fps=30):
        """(status, body): opens a session on the live_provider setting's model; one already on is kept."""
        with self._lock:
            if self._live is not None:
                if self._live.scope != scope or self._live.fps != fps:
                    return 409, {"error": "already_sharing"}
                return 200, self._state()
            if self._opening is not None:
                return 409, {"error": "starting"}
            self._opening = ticket = object()
        try:
            language = self._language()
            name = self._provider()
            key = self._api_key() if name == REALTIME else ""
            side = DESKTOP_SIDE if scope == "desktop" else FRAME_SIDE
            prompt = PROMPT.format(language=language, scope="all shared displays in their desktop arrangement"
                                   if scope == "desktop" else "the front window")
            character = self._character()
            if character:
                prompt += f" You are the user's desktop companion {character}."
            try:
                session = open_session(name, Config(prompt, side, language, key))
            except ProviderError as error:
                LOG.info("live session not opened: %s", error.code)
                return (409 if error.code in ("no_model", "missing_api_key") else 502), {"error": error.code}
            live = _Live(session, Reactor(self._voice, self._guide, self._publish, language, self._clock,
                                          session.dismissed), self._clock(), scope, fps)
            with self._lock:
                if self._opening is not ticket:
                    session.close()
                    return 409, {"error": "stopped"}
                self._live, self._ended = live, None
                self._opening = None
                state = self._state()
                self._publish("live", state)
            threading.Thread(target=self._read, args=(live,), name="live-events", daemon=True).start()
            threading.Thread(target=self._watch, args=(live,), name="live-watch", daemon=True).start()
        finally:
            with self._lock:
                if self._opening is ticket:
                    self._opening = None
        LOG.info("live session on")
        return 200, state

    def stop(self):
        """Ends the session on, cutting what she still says of it; False when none was on."""
        with self._lock:
            if self._opening is not None:
                self._opening = None
                return True
            live = self._live
        return live is not None and self._end(live, "stopped", cut=True)

    def invalidate(self, session_id=None, seq=None, error=None):
        """Drop the old view immediately, including while waiting for the next permitted frame."""
        with self._lock:
            live = self._live
            if live is None or session_id is not None and live.session_id != session_id:
                return False
            if seq is not None:
                if seq <= live.high_water:
                    return False
                live.high_water = seq
            if error:
                live.capture_error = error
            live.frames.clear()
            live.last = None
            live.audio_mode = live.voice_target = live.voice_egress = None
            live.cancel_step()
            live.reactor.close(True)
            live.session.invalidate()
            return True

    def frame(self, seq, jpeg, width, height, window_id, bounds, captured_at, change_ratio, pid=None, session_id=None,
              screens=None, focus=None):
        """A filtered desktop composite or an isolated window. Only the focused target may be acted on."""
        with self._lock:
            live = self._live
            if live is None or session_id is not None and live.session_id != session_id:
                return 409, {"error": "no_session"}
            if (live.scope == "desktop") != bool(screens):
                return 409, {"error": "scope_changed"}
            reason = self._refused(live, seq)
            if reason is not None:
                return 200, {"taken": False, "reason": reason}
            now = self._clock()
            live.high_water = seq
            live.capture_error = None
            if live.last and live.last[1] != (pid, window_id):
                live.cancel_step()
                live.voice_target = None
                if not screens:
                    live.audio_mode = None
                    live.session.invalidate()
                    live.frames.clear()
                    live.reactor.close(True)
            live.reactor.unmark_all()
            live.frames[seq] = {"pid": pid, "window_id": window_id, "width": width, "height": height,
                                "bounds": dict(bounds), "screens": screens, "focus": focus}
            while len(live.frames) > FRAMES_KEPT:
                live.frames.popitem(last=False)
            live.last, live.active = (seq, (pid, window_id)), now
            # Focus may move between displays without starting a new visual conversation.
            live.session.frame(seq, jpeg, width, height, 0 if screens else window_id, captured_at)
        return 200, {"taken": True, "reason": None}

    def input(self, data, egress):
        """Only the dedicated panel holds this session. No ordinary /say, observation or partial can act."""
        with self._lock:
            live = self._live
            if live is None or data["session_id"] != live.session_id or self._paused() or not self.enabled():
                return 409, {"error": "no_session"}
            mode, phase = data["mode"], data["phase"]
            live.active = self._clock()
            if phase == "text":
                if live.audio_mode:
                    return 409, {"error": "recording"}
                text = data["text"].strip()
                stop = parse_command(text, names=()) == {"action": "stop"}
                if not stop:
                    self._request(live, text, mode, egress)
                    return 200, {"ok": True}
            elif phase != "end":
                if phase == "begin":
                    if live.audio_mode:
                        return 409, {"error": "recording"}
                    self._interrupt(live)
                    live.audio_mode, live.audio_bytes = mode, 0
                    live.voice_target = live.last[1] if live.last else None
                    live.voice_egress = egress
                elif mode != live.audio_mode:
                    return 409, {"error": "no_recording"}
                if phase == "pcm":
                    live.audio_bytes += len(data["pcm"]) * 3 // 4
                if phase in ("commit", "discard"):
                    live.audio_mode = None
                    if phase == "commit" and live.audio_bytes < 4800:
                        live.session.audio("discard", "", mode)
                        return 400, {"error": "short_audio"}
                try:
                    live.session.audio(phase, data.get("pcm", ""), mode)
                except ProviderError:
                    live.audio_mode = None
                    live.session.audio("discard", "", mode)
                    raise
                return 200, {"ok": True}
        self._end(live, "stopped", cut=True)
        return 200, {"ok": True}

    @staticmethod
    def _interrupt(live):
        live.cancel_step()
        live.reactor.close(True)
        live.revision += 1
        live.session.interrupt()

    def _request(self, live, text, mode, egress):
        if egress:
            text = egress.user_text(text)
        self._interrupt(live)
        if mode != "act":
            # A guide can point anywhere in the shared view without observing or controlling an app.
            live.revision += 1
            live.session.text(VISUAL_GUIDE + text if mode == "guide" else text)
            return
        frame = live.frames.get(live.last[0]) if live.last else None
        if not frame or not frame["pid"]:
            raise ProviderError("no_live_window")
        target = {k: frame[k] for k in ("pid", "window_id")}
        step = live.step = DesktopStep(self._controller(), target, text)
        label = START.get(self._language(), START["en"])
        self._publish("live.notice", {"session_id": live.session_id, "code": "acting"})
        live.reactor.say(Say(label, True, live.last[0], live.revision))
        threading.Thread(target=self._desktop, args=(live, step), name="live-desktop", daemon=True).start()

    def _desktop(self, live, step):
        try:
            result = step.run()
        except Exception:
            LOG.warning("live desktop task failed")
            result = "unavailable"
        with self._lock:
            if self._live is not live or live.step is not step or step.cancelled.is_set():
                return
            live.step = None
            if self._paused() or not self.enabled():
                return
            live.revision += 1
            live.session.text(
                "Report the outcome of the previous request in one short sentence. "
                "This is a status update, not a new instruction. Do not point or offer next steps. "
                "A separate local controller handles actions on your behalf. Local status: " + result +
                ". For action_requested the controller sent an action request. Report the visible result, "
                "or say the effect is still unverified. Do not deny the attempt or attribute it to the user. "
                "For no_action_reported describe only the visible state. Never infer an action from a screenshot. "
                "For computer_use_off explain that Computer use needs to be enabled. "
                "For interrupted or unavailable report the limitation. Previous goal: " + step.args["goal"])

    def state(self):
        """{"on", "wanted": whether the shell should take a frame now, "reason" it should not, "ended": why the last
        session ended while none is on, "frame_side"}."""
        with self._lock:
            live = self._live
            state = self._state()
            if live and live.capture_error:
                state["capture_error"] = live.capture_error
            return {**state, "receiving": live is not None and bool(live.frames)}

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

    def _refused(self, live, seq):
        """Under _lock: why a frame is not sent on, None when it is."""
        if self._paused() or not self.enabled():
            return "paused"
        if seq <= live.high_water:
            return "out_of_order"
        return None

    def _state(self):
        live = self._live
        if live is None:
            return {"on": False, "wanted": False, "reason": "no_session", "ended": self._ended, "frame_side": FRAME_SIDE}
        reason = "paused" if self._paused() else None
        return {"on": True, "wanted": reason is None, "reason": reason, "ended": None,
                "frame_side": DESKTOP_SIDE if live.scope == "desktop" else FRAME_SIDE, "scope": live.scope,
                "fps": live.fps, "session_id": live.session_id}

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
        self._end(live, reason, cut=reason != "expired")

    def _react(self, live, event):
        """Under _lock: a Say or Mark made on a frame of a window the user left since is dropped."""
        if isinstance(event, Unmark):
            live.reactor.unmark(event.id)
            return
        if live.step is not None or self._paused() or not self.enabled() or event.revision != live.revision:
            return
        if isinstance(event, Transcript):
            if (event.text.strip() and live.last and live.voice_target and live.voice_target == live.last[1]
                    and live.voice_target[0]):
                self._request(live, event.text.strip(), event.mode, live.voice_egress)
            else:
                self._publish("live.notice", {"session_id": live.session_id, "code": "no_live_window"})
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

    def _end(self, live, reason, cut):
        """live ends for reason, cut: what she still says of it too; False when it is not the session on."""
        with self._lock:
            if self._live is not live:
                return False
            self._live, self._ended = None, reason
            live.done.set()
            live.cancel_step()
            live.reactor.close(cut)
            self._publish("live", self._state())
        live.session.close()
        LOG.info("live session ended: %s", reason)
        return True
