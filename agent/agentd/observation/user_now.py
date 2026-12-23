from collections import deque
from copy import deepcopy
import threading
import time
from types import MappingProxyType

from traces.motion_lane import MotionLane
from traces.trace_store import new_trace_id

ABSENT = ("asleep", "locked", "away")
AT_ONCE = ("away", "sharing", "meeting")  # these begin and end without the hold
HOLD = 3.0  # seconds another judgement must last before it takes effect
FOCUSED_ENTER, FOCUSED_LEAVE = 600, 60
AWAY_AFTER = 180.0  # HID idle seconds
TURN_PRESENT = 60.0  # seconds past the end of a turn the user started in which HID idle alone is not away
GAP = 5.0  # beats further apart than this leave presence unknown, unless a lock or sleep edge came first
GPU_BUSY, GPU_MIN, GPU_BEATS = 0.2, 3, 5  # gaming: fullscreen and front_gpu >= GPU_BUSY in GPU_MIN of GPU_BEATS beats (a saturating Metal loop reads ~0.4)
# typing starts at TYPING_KEYS keys in 10 s with the keyboard idle at most TYPING_IDLE s, and ends at TYPING_REST s idle
TYPING_KEYS, TYPING_IDLE, TYPING_REST = 8, 2.0, 5.0
SUSTAINED = 60.0  # without key counts, a run of input this long is typing
# seconds a new stage holds before it takes effect, and out of quiet; an immediate one takes effect at once
STAGE_ENTER, QUIET_LEAVE = 3.0, 5.0
FOCUS_SWITCHES = 1
READ_DWELL = 20.0  # seconds on one browser window without a key before it counts as reading
SOUND_KEYS_IDLE = 10.0  # seconds without a key before sound alone counts as watching
TICK = 1.0
FLAGS = ("fullscreen", "music", "user_speaking", "focused")
SET = ("dnd", "hidden")


def _freeze(state):
    return MappingProxyType({k: MappingProxyType(dict(v)) if isinstance(v, dict) else v for k, v in state.items()})


def judge(presence, typing, beat, gpu_busy, front, correction, ts):
    """(away, sharing, meeting, gaming, watching, coding, typing, reading or other; what shows it or None). beat: {} without one. front: what observation.activity.front() gives, or None."""
    if presence in ABSENT:
        return "away", "presence"
    on = lambda key: beat.get(key) is True  # noqa: E731
    if on("screen_captured") or beat.get("screen_mode") == "presentation":
        return "sharing", "screen"
    if on("camera_active") or on("mic_active"):
        return "meeting", "camera" if on("camera_active") else "microphone"
    if front and front["kind"] is None:
        return "other", "withheld"
    return _corrected(correction, front and front["window"], ts) or _in_window(typing, beat, gpu_busy, front, ts)


def _corrected(correction, window, ts):
    if correction is not None and ts < correction["until"] and correction["window"] in (None, window):
        return correction["activity"], "user"


def _in_window(typing, beat, gpu_busy, front, ts):
    """judge() of a front window that may be read, or of None."""
    on = lambda key: beat.get(key) is True  # noqa: E731
    mode, kind = beat.get("screen_mode"), front and front["kind"]
    key_idle = (beat.get("input") or {}).get("key_idle_s")
    if kind == "game":
        return "gaming", "app"
    if kind in (None, "other") and not on("front_video") and (mode == "exclusive" or on("fullscreen") and gpu_busy):
        return "gaming", "graphics"
    if on("front_video") or kind == "video":
        return "watching", "app" if kind == "video" else "video"
    if front and front["video_page"]:
        return "watching", "page"
    if "front_video" not in beat and on("front_audio_out") and key_idle is not None and key_idle >= SOUND_KEYS_IDLE \
            and (kind == "media" or kind == "browsing" and on("fullscreen")):
        return "watching", "sound"
    if kind in ("coding", "terminal"):
        return "coding", "app"
    if typing:
        return "typing", "keys"
    if kind == "reading":
        return "reading", "app"
    if kind == "browsing" and ts - front["since"] >= READ_DWELL and (key_idle is None or key_idle >= READ_DWELL):
        return "reading", "page"
    return "other", None


def _signals(state):
    flags, overrides = state["flags"], state["overrides"]
    values = {"presence": state["presence"], "doing": state["doing"], "input_active": state["input_active"],
              "typing": state["typing"], "absent": state["absence"] is not None, **{k: flags[k] for k in FLAGS},
              "dnd": overrides["dnd_until"] is not None, "hidden": overrides["hidden"]}
    return {key: "unknown" if value is None else value for key, value in values.items()}


class UserNow:
    def __init__(self, clock=time.time, lane=None):
        self.clock = clock
        self.lane = lane or MotionLane()
        self._lock = threading.Lock()
        self._subscribers = []
        self._boot = int(clock() * 1000)  # absence ids stay unique across restarts
        self._absences = 0
        self._beat = None
        self._locked = self._asleep = False
        self._lock_edge = self._sleep_edge = False
        self._slept_at = None
        self._input_at = None
        self._gpu = deque(maxlen=GPU_BEATS)
        self._front = None  # (ts, front) of the last beat that told the front window
        self._read = None  # (window, _in_window() of it) of the last front window that may be read
        self.correction = None
        self._pending = {}
        self._input_since = None
        self._typing = False
        self._stage_hard = False
        self._focus_doing = None
        self._turn = None  # [live() of the latest turn the user started, ts it was first seen over or None]
        self._turned_at = float("-inf")
        self._overrides = {"dnd_until": None, "hidden": False}
        self._state = {"revision": 0, "presence": "unknown", "doing": "other", "why": None, "input_active": False, "typing": False,
                       "flags": {"fullscreen": False, "music": False, "user_speaking": False, "focused": None},
                       "overrides": dict(self._overrides),
                       "stage": "normal", "absence": None}
        self._snapshot = _freeze(self._state)

    def snapshot(self):
        return self._snapshot

    def subscribe(self, fn):
        """Called outside the lock."""
        with self._lock:
            self._subscribers.append(fn)

    def coarse(self, beat):
        with self._lock:
            state = deepcopy(self._state)
            ts = beat["ts"]
            if self._beat is not None and ts - self._beat["ts"] > GAP:
                self._forget(state)
            idle = beat["idle_s"]
            if idle is None:
                idle = None if self._input_at is None else ts - self._input_at
            else:
                self._input_at = ts - idle
            beat = self._beat = {**beat, "idle_s": idle}
            locked, asleep = beat.get("locked", self._lock_edge), beat.get("asleep", self._sleep_edge)
            edge = beat.get("edge")
            if edge in ("lock", "unlock"):
                locked = self._lock_edge = edge == "lock"
            elif edge in ("sleep", "wake"):
                asleep = self._sleep_edge = edge == "sleep"
                self._slept_at = ts if asleep else None
            if edge != "sleep" and self._slept_at is not None and idle is not None and ts - idle > self._slept_at:
                asleep, self._slept_at = False, None
            self._locked, self._asleep = locked, asleep
            self._lock_edge &= locked
            self._sleep_edge &= asleep
            self._gpu.append((beat.get("front_gpu") or 0) >= GPU_BUSY)
            events = self._judge(state, ts)
        self._notify(events)

    def look(self, ts, front):
        """The front window at the beat of ts."""
        with self._lock:
            self._front = (ts, front)
            events = self._judge(deepcopy(self._state), ts, "content")
        self._notify(events)

    def correct(self, activity, until=None):
        """The user's own word, until then, for what they do in the last window that may be read, or None. They say it on
        her own page, which is in front by then."""
        with self._lock:
            self.correction = activity and {"activity": activity, "until": until, "window": self._read and self._read[0]}
            events = self._judge(deepcopy(self._state), self.clock(), "override")
        self._notify(events)

    def shown(self):
        """(doing, why) as her page shows it: of the window correct() is about while the one in front may not be read."""
        with self._lock:
            if self._state["why"] != "withheld" or self._read is None:
                return self._state["doing"], self._state["why"]
            window, judged = self._read
            return _corrected(self.correction, window, self.clock()) or judged

    def tick(self, now):
        with self._lock:
            state = deepcopy(self._state)
            if self._beat is not None and now - self._beat["ts"] > GAP:
                self._forget(state)
            events = self._judge(state, now)
        self._notify(events)

    def run(self, stopped):
        while not stopped.wait(TICK):
            self.tick(self.clock())

    def set_overrides(self, **changes):
        """dnd_until (clock time or None) and hidden: each one given changes."""
        with self._lock:
            self._overrides.update(changes)
            events = self._judge(deepcopy(self._state), self.clock())
        self._notify(events)

    def user_turn(self, live):
        """live() -> whether the turn still runs; until TURN_PRESENT seconds past it HID idle alone is not away."""
        with self._lock:
            self._turn = [live, None]
            events = self._judge(deepcopy(self._state), self.clock(), "turn")
        self._notify(events)

    def _turning(self, ts):
        turn = self._turn
        if turn is None:
            return False
        if turn[1] is None and not turn[0]():
            turn[1] = ts
        return turn[1] is None or ts - turn[1] <= TURN_PRESENT

    def _notify(self, events):
        subscribers = tuple(self._subscribers)
        for event in events:
            for fn in subscribers:
                fn(deepcopy(event))

    def _forget(self, state):
        """No beat for GAP seconds: only a lock or sleep edge before the gap still holds."""
        self._beat = None
        self._gpu.clear()
        self._pending.clear()
        self._input_since, self._typing, self._focus_doing = None, False, None
        if not (state["presence"] in ("locked", "asleep") and (self._lock_edge or self._sleep_edge)):
            state["presence"] = "unknown"
        state.update(doing="other", why=None, input_active=False, typing=False)
        state["flags"].update(fullscreen=False, music=False, user_speaking=False, focused=None)

    def _hold(self, name, current, target, ts, delay):
        """current until target has differed from it for delay seconds."""
        if target == current:
            self._pending.pop(name, None)
            return current
        if self._pending.get(name, (None,))[0] != target:
            self._pending[name] = (target, ts)
        if ts - self._pending[name][1] < delay:
            return current
        del self._pending[name]
        return target

    def _judge(self, state, ts, source="coarse"):
        self._observe(state, ts)
        dnd = self._overrides["dnd_until"]
        state["overrides"] = {**self._overrides, "dnd_until": dnd if dnd is not None and ts < dnd else None}
        state["stage"] = self._settle(state["stage"], *self._stage(state), ts)
        return self._commit(state, ts, source)

    def _observe(self, state, ts):
        beat = self._beat
        flag = lambda key: beat is not None and beat.get(key) is True  # noqa: E731
        mode = None if beat is None else beat.get("screen_mode")
        if beat is not None:
            idle = beat["idle_s"]  # None: no beat has read one
            # Watching, a call or a fullscreen game needs no keyboard or mouse; HID idle alone is not away then.
            occupied = flag("front_video") or flag("camera_active") or flag("mic_active") or \
                flag("fullscreen") and sum(self._gpu) >= GPU_MIN or mode == "exclusive"
            turning = self._turning(ts)
            if turning:
                self._turned_at = ts
            raw = "asleep" if self._asleep else "locked" if self._locked else \
                "away" if idle is not None and idle >= AWAY_AFTER and not occupied and not turning else "present"
            if turning and raw == "present":
                self._pending.pop("presence", None)
                presence = state["presence"] = raw
            else:
                sure = state["presence"] in ("unknown", "locked", "asleep") or raw in ("locked", "asleep")
                presence = state["presence"] = self._hold("presence", state["presence"], raw, ts, 0 if sure else HOLD)
            if presence in ABSENT and state["absence"] is None:
                self._absences += 1
                state["absence"] = {"id": f"{self._boot}-{self._absences}",
                                    "since": max(beat["ts"] - (idle or 0), self._turned_at)}
            elif presence == "present" and state["absence"] is not None:
                state["absence"] = None
            state["input_active"] = presence == "present" and idle is not None and idle <= TYPING_IDLE
            if presence != "present" or idle is None or idle >= TYPING_REST:
                self._input_since = None
            elif self._input_since is None and state["input_active"]:
                self._input_since = ts
            counts = beat.get("input")
            if counts is None:
                self._typing = False
                state["typing"] = self._input_since is not None and ts - self._input_since >= SUSTAINED
            else:
                key_idle = counts.get("key_idle_s", float("inf") if idle is None else idle)
                self._typing = state["typing"] = presence == "present" and key_idle < TYPING_REST and (
                    self._typing or counts.get("keys_10s", 0) >= TYPING_KEYS and key_idle <= TYPING_IDLE)
            state["flags"].update(fullscreen=flag("fullscreen"), user_speaking=flag("user_speaking"),
                                  music=flag("front_audio_out") and not flag("front_video"))
        fresh = self._front is not None and ts - self._front[0] <= GAP and self._overrides["dnd_until"] is None
        front = self._front[1] if fresh else None
        seen, gpu_busy = beat or {}, sum(self._gpu) >= GPU_MIN
        if front and front["kind"] is not None:
            self._read = front["window"], _in_window(state["typing"], seen, gpu_busy, front, ts)
        target, why = judge(state["presence"], state["typing"], seen, gpu_busy, front, self.correction, ts)
        at_once = {state["doing"], target} & set(AT_ONCE) or "user" in (state["why"], why)
        doing = state["doing"] = self._hold("doing", state["doing"], target, ts, 0 if at_once else HOLD)
        if doing == target:
            state["why"] = why
        switches = (beat.get("input") or {}).get("switches_60s") if beat is not None else None
        if switches is None:
            self._pending.pop("focused", None)
            self._focus_doing, state["flags"]["focused"] = None, None
            return
        held = state["flags"]["focused"] is True
        if not held and doing != self._focus_doing:
            self._focus_doing = doing
            self._pending.pop("focused", None)
        signal = state["presence"] == "present" and switches < FOCUS_SWITCHES and doing == self._focus_doing
        state["flags"]["focused"] = self._hold("focused", held, signal, ts, FOCUSED_ENTER if signal else FOCUSED_LEAVE)

    def _stage(self, state):
        flags, doing, overrides = state["flags"], state["doing"], state["overrides"]
        if overrides["hidden"] or doing == "sharing" or state["presence"] in ABSENT:
            return "offstage", True
        if doing == "meeting":
            return "quiet", True
        if state["why"] == "withheld":  # the beat alone still tells a video or a game
            doing, _ = _in_window(False, self._beat or {}, sum(self._gpu) >= GPU_MIN, None, None)
        if flags["focused"] or doing == "watching" or flags["fullscreen"] and doing == "gaming":
            return "quiet", False
        return "normal", False

    def _settle(self, current, stage, immediate, ts):
        if immediate or self._stage_hard:
            self._pending.pop("stage", None)
            settled = stage
        else:
            settled = self._hold("stage", current, stage, ts, QUIET_LEAVE if current == "quiet" else STAGE_ENTER)
        if settled == stage:
            self._stage_hard = immediate
        return settled

    def _commit(self, state, ts, source):
        before = self._state
        if state == before:
            return []
        revision = state["revision"] = before["revision"] + 1
        changes = []
        for key in ("presence", "doing"):
            if state[key] != before[key]:
                changes += [(f"user.leave.{before[key]}", {}), (f"user.enter.{state[key]}", {})]
        if before["absence"] is not None and state["absence"] is None:
            absence = before["absence"]
            changes.append(("user.return", {"absence_id": absence["id"], "away_s": ts - absence["since"]}))
        if state["typing"] and not before["typing"]:
            changes.append(("user.typing", {}))
        was, now = {**before["flags"], "typing": before["typing"]}, {**state["flags"], "typing": state["typing"]}
        changes += [(f"user.{key}_ended", {}) for key in ("typing", "fullscreen", "user_speaking") if was[key] and not now[key]]
        if state["stage"] != before["stage"]:
            changes.append((f"stage.{state['stage']}", {}))
        events = [{"revision": revision, "ts": ts, "name": name, "data": data} for name, data in changes]
        self._state, self._snapshot = state, _freeze(state)
        self._trace(before, state, revision, source)
        return events

    def _trace(self, before, state, revision, source):
        old, last = _signals(before), None
        for key, value in _signals(state).items():
            if value != old[key]:
                trace_id = new_trace_id()
                last = trace_id, self.lane.write("signal.changed", trace_id, None, input=True, attrs={
                    "source": "override" if key in SET else source, "key": key,
                    "value": value, "revision": revision})
        if state["stage"] != before["stage"]:
            trace_id, cause = last or (new_trace_id(), None)
            self.lane.write("stage.changed", trace_id, cause, input=True,
                            attrs={"from": before["stage"], "to": state["stage"], "revision": revision})
