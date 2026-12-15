"""The one place that judges the user's presence, activity and input, and the character's stage; memory only."""
from collections import deque
from copy import deepcopy
import threading
import time
from types import MappingProxyType

from traces.motion_lane import MotionLane
from traces.trace_store import new_trace_id

PRESENCE = ("asleep", "locked", "away", "present", "unknown")  # the first that holds wins
DOING = ("sharing", "meeting", "gaming", "watching", "typing", "reading", "browsing", "idle")
# The beat's own sharing, meeting, gaming and watching come first; the others are activity.DOING's for the conclusion.
SENSED_DOING = ("sharing", "meeting", "gaming", "watching")
CONTENT_KINDS = ("game",)  # the front app's category that is a doing of its own
# The helper's screen_mode: presentation is sharing, exclusive (a full-screen exclusive Direct3D program) a game.
SCREEN_MODES = ("windowed", "fullscreen", "exclusive", "presentation")
ABSENT = ("asleep", "locked", "away")
# (enter, leave) seconds. A move to a value earlier in PRESENCE or DOING waits that value's enter time, a move to a
# later one the current value's leave time; out of unknown nothing waits.
HOLD = {"default": (3, 5), "sharing": (0, 0), "meeting": (0, 0), "locked": (0, 0), "asleep": (0, 0),
        "focused": (600, 60)}
AWAY_AFTER = 180.0  # HID idle seconds
TURN_PRESENT = 60.0  # seconds past the end of a turn the user started in which HID idle alone is not away
GAP = 5.0  # beats further apart than this leave presence unknown, unless a lock or sleep edge came first
GPU_BUSY, GPU_MIN, GPU_BEATS = 0.2, 3, 5  # gaming: fullscreen and front_gpu >= GPU_BUSY in GPU_MIN of GPU_BEATS beats (a saturating Metal loop reads ~0.4)
# Typing with key counts: TYPING_KEYS keys in 10 s with the keyboard idle at most TYPING_IDLE start it; the keyboard
# idle TYPING_REST seconds ends it, and HID idle as long ends a run of input without them. input_active is HID idle at
# most TYPING_IDLE.
TYPING_KEYS, TYPING_IDLE, TYPING_REST = 8, 2.0, 5.0
SUSTAINED = 60.0  # without key counts, a run of input this long is typing
# Seconds a new stage between quiet, normal and engaged holds before it takes effect, and out of quiet; a row of
# IMMEDIATE, or leaving one, takes effect at once.
STAGE_ENTER, QUIET_LEAVE = 3.0, 5.0
FOCUS_SWITCHES = 1  # focused: fewer app switches than this in switches_60s
ENGAGED = 60.0  # seconds a return keeps her engaged
LATE_NIGHT = (23, 6)  # local hours [from, to): the night band of character.character_state.energy_target
EVENTS_KEPT = 20
TICK = 1.0
KEEP = object()
FLAGS = ("fullscreen", "music", "late_night", "user_speaking", "focused")
SET = ("meeting_manual", "dnd", "focus_timer", "hidden")  # signal.changed keys of the overrides


def typing(snapshot):
    """Whether the user types, as user_now judged it."""
    return snapshot["typing"]


def _freeze(state):
    return MappingProxyType({k: MappingProxyType(dict(v)) if isinstance(v, dict) else v for k, v in state.items()})


def _signals(state):
    """The judged values signal.changed reports, by key; unknown for a value not known."""
    flags, overrides = state["flags"], state["overrides"]
    values = {"presence": state["presence"], "doing": state["doing"], "input_active": state["input_active"],
              "typing": state["typing"], "absent": state["absence"] is not None, **{k: flags[k] for k in FLAGS},
              "meeting_manual": overrides["meeting_manual"], "dnd": overrides["dnd_until"] is not None,
              "focus_timer": overrides["focus_timer"], "hidden": overrides["hidden"], "paused": state["paused"]}
    return {key: "unknown" if value is None else value for key, value in values.items()}


class UserNow:
    def __init__(self, clock=time.time, lane=None):
        """lane: the MotionLane each committed change goes to as signal.changed and stage.changed."""
        self.clock = clock
        self.lane = lane or MotionLane()
        self._lock = threading.Lock()
        self._subscribers = []
        self._events = deque(maxlen=EVENTS_KEPT)
        self._boot = int(clock() * 1000)  # absence ids stay unique across restarts
        self._absences = 0
        self._beat = None  # the last accepted coarse beat
        self._locked = self._asleep = False
        self._lock_edge = self._sleep_edge = False  # that edge came and still stands
        self._slept_at = None  # ts of the beat with the last sleep edge, until a wake
        self._input_at = None  # time of the latest input a beat read
        self._gpu = deque(maxlen=GPU_BEATS)
        self._content = None  # (ts, kind) of the last content hint
        self._concluded = None  # (ts, doing) of the activity conclusion
        self._pending = {}  # name -> (the value it moves to, since)
        self._input_since = None  # start of the run of input that typing without key counts measures
        self._typing = False
        self._stage_hard = False  # the stage in effect came from an immediate row
        self._focus_doing = None
        self._returned_at = None
        self._turn = None  # [live() of the latest turn the user started, ts it was first seen over or None]
        self._turned_at = float("-inf")  # the latest ts a turn held the user present; no absence starts before it
        self._paused_until = self._dnd_until = None
        self._meeting_manual = self._focus_timer = self._hidden = False
        self._state = {"revision": 0, "presence": "unknown", "doing": "idle", "input_active": False, "typing": False,
                       "flags": {"fullscreen": False, "music": False, "late_night": False, "user_speaking": False,
                                 "focused": None},
                       "overrides": {"meeting_manual": False, "dnd_until": None, "focus_timer": False, "hidden": False},
                       "stage": "normal", "absence": None, "paused": False}
        self._snapshot = _freeze(self._state)

    def snapshot(self):
        """The state as of the last change; reading never judges."""
        return self._snapshot

    def events(self, n=20):
        """The last n events, oldest first: {revision, ts, name, data}."""
        with self._lock:
            return deepcopy(list(self._events)[-n:]) if n > 0 else []

    def subscribe(self, fn):
        """fn(event) for each event, called outside the lock."""
        with self._lock:
            self._subscribers.append(fn)

    def coarse(self, beat):
        """One validated C6 coarse beat. While observation is paused only presence is judged from it; the rest keeps
        its value."""
        with self._lock:
            state = deepcopy(self._state)
            ts = beat["ts"]
            if self._beat is not None and ts - self._beat["ts"] > GAP:
                self._forget(state)
            idle = beat["idle_s"]
            if idle is None:  # no reading: no input since the latest one read
                idle = None if self._input_at is None else ts - self._input_at
            else:
                self._input_at = ts - idle
            beat = self._beat = {**beat, "idle_s": idle}
            locked, asleep = beat.get("locked", self._lock_edge), beat.get("asleep", self._sleep_edge)
            edge = beat.get("edge")
            if edge in ("lock", "unlock"):  # the edge wins over the field
                locked = self._lock_edge = edge == "lock"
            elif edge in ("sleep", "wake"):
                asleep = self._sleep_edge = edge == "sleep"
                self._slept_at = ts if asleep else None
            if edge != "sleep" and self._slept_at is not None and idle is not None and ts - idle > self._slept_at:
                # input since the sleep edge: a sleeping system or display takes none, so a wake was missed
                asleep, self._slept_at = False, None
            self._locked, self._asleep = locked, asleep
            self._lock_edge &= locked
            self._sleep_edge &= asleep
            self._gpu.append((beat.get("front_gpu") or 0) >= GPU_BUSY)
            events = self._judge(state, ts)
        self._notify(events)

    def content(self, ts, kind):
        """The front window's category (a CONTENT_KINDS value or None) from the content path. Manual meeting pauses
        that path as it pauses observation; coarse beats go on."""
        with self._lock:
            if self._paused(self.clock()) or self._meeting_manual:
                return
            self._content = (ts, kind)
            events = self._judge(deepcopy(self._state), ts, "content")
        self._notify(events)

    def activity(self, ts, doing):
        """doing: activity.DOING's value for the activity conclusion at ts, which doing takes while no beat signal of
        its own holds. Paused with the content path."""
        with self._lock:
            if self._paused(self.clock()) or self._meeting_manual:
                return
            self._concluded = (ts, doing)
            events = self._judge(deepcopy(self._state), ts, "content")
        self._notify(events)

    def tick(self, now):
        """Applies what time alone changes: the beat gap, holds coming due and expiries."""
        with self._lock:
            state = deepcopy(self._state)
            if self._beat is not None and now - self._beat["ts"] > GAP:
                self._forget(state)
            events = self._judge(state, now)
        self._notify(events)

    def run(self, stopped):
        """tick() once a second until stopped is set."""
        while not stopped.wait(TICK):
            self.tick(self.clock())

    def set_overrides(self, *, meeting_manual=KEEP, dnd_until=KEEP, focus_timer=KEEP, hidden=KEEP):
        """The manual meeting switch, the quiet end (clock time or None), the focus timer and whether the shell hides
        her."""
        with self._lock:
            if meeting_manual is not KEEP:
                self._meeting_manual = meeting_manual
            if dnd_until is not KEEP:
                self._dnd_until = dnd_until
            if focus_timer is not KEEP:
                self._focus_timer = focus_timer
            if hidden is not KEEP:
                self._hidden = hidden
            events = self._judge(deepcopy(self._state), self.clock())
        self._notify(events)

    def user_turn(self, live):
        """The user started a turn by voice or text; live() -> whether it still runs. While it runs and TURN_PRESENT
        seconds past it HID idle alone is not away, and an absence it finds ends at once."""
        with self._lock:
            self._turn = [live, None]
            events = self._judge(deepcopy(self._state), self.clock(), "turn")
        self._notify(events)

    def _turning(self, ts):
        """Whether the user's latest turn holds them present at ts."""
        turn = self._turn
        if turn is None:
            return False
        if turn[1] is None and not turn[0]():
            turn[1] = ts
        return turn[1] is None or ts - turn[1] <= TURN_PRESENT

    def pause(self, until):
        """The observation pause (clock time or None): until then beats judge presence alone and the rest of the
        observed state holds."""
        with self._lock:
            self._paused_until = until
            events = self._judge(deepcopy(self._state), self.clock())
        self._notify(events)

    def _paused(self, now):
        return self._paused_until is not None and now < self._paused_until

    def _notify(self, events):
        subscribers = tuple(self._subscribers)
        for event in events:
            for fn in subscribers:
                fn(deepcopy(event))

    def _forget(self, state):
        """No beat for GAP seconds: what the beats said is gone; a lock or sleep edge before the gap still holds."""
        self._beat = None
        self._gpu.clear()
        self._pending.clear()
        self._input_since, self._typing, self._focus_doing = None, False, None
        if not (state["presence"] in ("locked", "asleep") and (self._lock_edge or self._sleep_edge)):
            state["presence"] = "unknown"
        state.update(doing="idle", input_active=False, typing=False)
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

    def _move(self, name, order, current, target, ts):
        if current == "unknown":
            delay = 0
        elif order.index(target) < order.index(current):
            delay = HOLD.get(target, HOLD["default"])[0]
        else:
            delay = HOLD.get(current, HOLD["default"])[1]
        return self._hold(name, current, target, ts, delay)

    def _judge(self, state, ts, source="coarse"):
        """source: the signal.changed source of what changed but the overrides and the pause."""
        self._observe(state, ts, self._paused(self.clock()))
        dnd = self._dnd_until if self._dnd_until is not None and ts < self._dnd_until else None
        state["overrides"] = {"meeting_manual": self._meeting_manual, "dnd_until": dnd,
                              "focus_timer": self._focus_timer, "hidden": self._hidden}
        hour = time.localtime(ts).tm_hour
        state["flags"]["late_night"] = hour >= LATE_NIGHT[0] or hour < LATE_NIGHT[1]
        state["paused"] = self._paused(self.clock())
        state["stage"] = self._settle(state["stage"], *self._stage(state, ts), ts)
        return self._commit(state, ts, source)

    def _observe(self, state, ts, presence_only):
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
            if turning and raw == "present":  # the user speaks or writes to her: no hold
                self._pending.pop("presence", None)
                presence = state["presence"] = raw
            else:
                presence = state["presence"] = self._move("presence", PRESENCE, state["presence"], raw, ts)
            if presence in ABSENT and state["absence"] is None:
                self._absences += 1
                # The absence began at the last input, idle_s before the beat that showed it.
                state["absence"] = {"id": f"{self._boot}-{self._absences}",
                                    "since": max(beat["ts"] - (idle or 0), self._turned_at)}
            elif presence == "present" and state["absence"] is not None:
                state["absence"], self._returned_at = None, ts
        if presence_only:
            return
        if beat is not None:
            idle, presence = beat["idle_s"], state["presence"]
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
        kind = self._content[1] if self._content is not None and ts - self._content[0] <= GAP else None
        concluded = self._concluded[1] if self._concluded is not None and ts - self._concluded[0] <= GAP else "idle"
        signals = {"sharing": flag("screen_captured") or mode == "presentation",
                   "meeting": self._meeting_manual or flag("camera_active") or flag("mic_active"),
                   # a video decode loads the GPU as well, and a player may take the screen exclusively: front_video,
                   # or a browser or player in front (the activity's watching, browsing or reading), outweighs both
                   "gaming": kind == "game" or (flag("fullscreen") and sum(self._gpu) >= GPU_MIN or mode == "exclusive")
                   and not flag("front_video") and concluded not in ("watching", "browsing", "reading"),
                   "watching": flag("front_video")}
        target = next((name for name in SENSED_DOING if signals[name]), concluded)
        doing = state["doing"] = self._move("doing", DOING, state["doing"], target, ts)
        switches = (beat.get("input") or {}).get("switches_60s") if beat is not None else None
        if switches is None:
            self._pending.pop("focused", None)
            self._focus_doing, state["flags"]["focused"] = None, None
            return
        held = state["flags"]["focused"] is True
        if not held and doing != self._focus_doing:  # the same activity for the whole enter time
            self._focus_doing = doing
            self._pending.pop("focused", None)
        signal = state["presence"] == "present" and switches < FOCUS_SWITCHES and doing == self._focus_doing
        state["flags"]["focused"] = self._hold("focused", held, signal, ts, HOLD["focused"][0 if signal else 1])

    def _stage(self, state, ts):
        """Design table: (stage, immediate) of the first row that holds. Fullscreen work is offstage only through
        hidden, as the shell hides her there and not over a video or game; typing leaves the stage alone."""
        flags, doing, overrides = state["flags"], state["doing"], state["overrides"]
        if overrides["hidden"] or doing == "sharing" or state["presence"] in ABSENT:
            return "offstage", True
        if doing == "meeting" or overrides["meeting_manual"] or overrides["dnd_until"] is not None:
            return "quiet", True
        if flags["focused"] or doing == "watching" or flags["fullscreen"] and doing == "gaming":
            return "quiet", False
        if self._returned_at is not None and ts - self._returned_at <= ENGAGED:
            return "engaged", False
        return "normal", False  # unknown presence, and everything else

    def _settle(self, current, stage, immediate, ts):
        """The stage in effect: stage at once when its row or the current one is immediate, else once it held
        STAGE_ENTER, or QUIET_LEAVE out of quiet."""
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
        if state["stage"] != before["stage"]:
            changes.append((f"stage.{state['stage']}", {}))
        events = [{"revision": revision, "ts": ts, "name": name, "data": data} for name, data in changes]
        self._events.extend(events)
        self._state, self._snapshot = state, _freeze(state)
        self._trace(before, state, revision, source)
        return events

    def _trace(self, before, state, revision, source):
        """Each judged value that changed starts its own trace; the stage change goes on in the last of them."""
        old, last = _signals(before), None
        for key, value in _signals(state).items():
            if value != old[key]:
                trace_id = new_trace_id()
                last = trace_id, self.lane.write("signal.changed", trace_id, None, input=True, attrs={
                    "source": "override" if key in SET else "pause" if key == "paused" else source, "key": key,
                    "value": value, "revision": revision})
        if state["stage"] != before["stage"]:
            trace_id, cause = last or (new_trace_id(), None)
            self.lane.write("stage.changed", trace_id, cause, input=True,
                            attrs={"from": before["stage"], "to": state["stage"], "revision": revision})
