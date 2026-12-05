"""Spatial behaviors: which sustained activity the character may do now, as `event: behavior`,
from session, user and speech events and a random tick, under the behavior switches; the avatar host's receipts end them."""
from collections import OrderedDict, deque
import json
import logging
import math
import random
import secrets
import threading
import time

import c1
from character.character_state import ENGAGED
from fsutil import atomic_write_json, read_json
from infra.loop_failures import LoopFailures
from traces.motion_lane import MotionLane
from traces.trace_store import new_trace_id
from character.interactions import preset
from motion.chooser import REGION_KEYS
from observation.window_scene import WindowScene

LOG = logging.getLogger(__name__)
POLL = 1.0  # seconds between checks for an event
TICK = (60.0, 120.0)  # seconds between random ticks, uniform
FIRST_TICK = (60.0, 120.0)  # seconds from begin() to the first random tick, uniform
RENEW = 30.0  # accompany and sit are renewed this many seconds before they expire
RENEWED = ("accompany", "sit", "listen", "attend_session")
BLOCKED_FOR = 60.0  # seconds a target that got `blocked` is not chosen again
# seconds a type, for a perform its clip, action or motion, that got `rejected` / `unsupported` is not sent again
UNSUPPORTED_FOR = 1800.0
BUSY_FOR = 10.0  # seconds at most a proposal of hers that got `rejected` / `busy` waits for a sign her body came free
EXIT_WAIT = 10.0  # seconds an expired floor sit holds her body without the renderer's terminal receipt
LOCAL_BUSY_MAX = 15.0  # seconds her local reaction holds the chosen performs after its last busy motion_state
RETURN_WAIT = 5.0  # seconds a return waits for the chooser to be ready before it is over with not_ready
WANDER = (180.0, 600.0)  # seconds from a short walk sent to the earliest next random one, uniform
WALK_BIAS = {"more": 0.5, "normal": 1.0, "less": 2.0, "stay": 1.0}  # walk_bias hint -> factor on the WANDER gap
SESSION_SETTLE = 1.5  # inferred session poses wait for a stable state; direct user signals do not
SESSION_MIN_HOLD = 3.0  # seconds before another inferred pose may replace one on the same session
RECOVERY_DELAY = 3.0  # seconds after a body behavior ends before another random body attempt
FOCUS_SETTLE = 10.0  # seconds the focus stays on another window before a walk toward it may be drawn
FOCUS_WALK_P = 0.5  # chance of that walk, drawn once per focus run
FOCUS_WALK_GAP = 60.0  # seconds from the last short walk sent to a focus walk
STILL = ("typing", "meeting", "gaming", "switching")  # ActivityContext activities with no focus walk
KEPT = 64  # behaviors that ended, latest last, whose state a receipt can still find, besides every one that runs
DEFAULT_SWITCHES = {"stay_in_place": False, "sit_window_top": True, "hold_window_edge": True}
ATTEND = ("awaiting_approval", "awaiting_input", "error", "done")
ACCOMPANY = ("thinking", "running_tool", "compacting", "subagent", "background")
TICK_TYPES = ("idle", "observe", "short_walk", "sit", "hold_window_edge", "climb_window_top")
EYES = ("eyes", "head")
# random tick type -> (channels, exit); hold_window_edge also takes the hand of its side
TICKED = {"idle": (("full_body",), ("speech_start",)),
          "observe": (EYES, ("focus_change", "target_gone")),
          "short_walk": (("full_body",), ("user_typing", "user_drag", "speech_start")),
          "sit": (("full_body", "contact"), ("target_gone", "user_drag")),
          "hold_window_edge": (("full_body", "contact"), ("target_gone", "user_drag")),
          "climb_window_top": (("full_body", "contact"), ("user_typing", "target_gone", "user_drag"))}
# receipt phase -> what agentd records once a behavior ends with it
OUTCOMES = {"completed": "done", "cancelled": "interrupted", "rejected": "rejected", "blocked": "blocked",
            "expired": "expired"}
# ActivityContext activity -> the sit variant it weighs up; under any activity a sit may take any of SIT_WEIGHTS
SIT_VARIANTS = {"reading": "read", "watching_video": "tea", "editing_code": "still", "comparing_sources": "still",
                "build_failed": "still", "waiting_approval": "still"}
SIT_WEIGHTS = {"tea": 1.0, "read": 1.0, "still": 1.0, None: 1.0}  # None: the plain sit
SIT_MATCH = 4.0  # factor on the weight of the variant the activity weighs up
SEATED = ("sit", "climb_window_top")  # types she sits in
CLIMB_SETTLE = 1.5  # keep the nearby rim stable for at least this long
CLIMB_LEASE = 6.0  # the Companion only renews while the edge remains usable
CLIMB_COOLDOWN = 45.0
SEAT_COVERED = "fullscreen"  # behavior_cancel reason of a window seat a window covers: C1's give-way reason
ROUTINE_RETRY = 15.0  # seconds before her routine tries again when nothing could start
LONG_WORK = 180.0  # seconds one session stays in ACCOMPANY before it counts as long work and she sits down with it
SIT_MIN_HOLD = 30.0  # seconds a long-work sit stays after she sat down unless the new state needs the user
NEEDS_USER = ("awaiting_approval", "awaiting_input", "error")
AWAY_REST = 600.0  # seconds the user is away before she rests: a short absence is a coffee, not the end of the day
NIGHT = (23, 7)  # local hours [from, to) in which a quiet desk is enough for her to rest
QUIET = 300.0  # seconds without key or mouse input that count as a quiet desk; any input inside it ends a rest
POSTURE = ("full_body", "contact")
REST_EXITS = ("speech_start", "session_state", "user_typing", "user_drag")
USER_SETTLE = 5.0  # seconds an ActivityContext activity holds before her body answers it
# ActivityContext activity -> (type, sit variant) answers, best first; the first the character can run is sent
USER_REACTIONS = {"reading": (("sit", "read"), ("observe", None)), "watching_video": (("sit", "tea"), ("observe", None)),
                  "editing_code": (("observe", None),), "meeting": (("idle", None),)}
# answer type -> (channels, exit, intensity, lifetime)
REACTION = {"sit": (POSTURE, ("target_gone", "user_drag"), 0.2, 300.0),
            "observe": (EYES, ("focus_change", "target_gone"), 0.3, 20.0),
            "idle": (("full_body",), ("focus_change",), 0.1, 600.0)}
QUIET_SLOW = 2.0  # factor on the random tick and wander gaps on the quiet stage
BODY = ("full_body", "contact")  # what the quiet stage and a held posture keep from task and speech behaviors
TASK = ("session", "agent", "decision")  # trigger sources of task behaviors
SPOKEN = ("speech", "agent")  # trigger sources of behaviors her speech drives
HELD = SEATED + ("hold_window_edge", "short_walk")  # postures her speech does not break
IN_PLACE = ("face", "idle", "think", "listen", "accompany")  # body types the renderer plays without holding her body
EDGE = {"kind": "edge", "side": "nearest"}  # where entering the quiet stage walks her
EDGE_PAUSE = 1.5  # seconds typing stays off before the edge walk starts
PARKED = c1.MOVING + ("hold_window_edge",)  # what her own schedule does not start from quiet entry until it ends
BLOCKING = ("offstage", "quiet")  # stages that consume a terminal arriving on them
FRAME = 1 / 60  # seconds per frame of the motion chooser
MOTION_WAKE = 0.1  # seconds between the motion clock's wakes; the frames since the last wake run as one batch
CATCH_UP = 2.0  # seconds of frames a late wake still runs; the chooser skips the rest of a longer stall
LOOP_TTL = 30.0  # ttl_s of a chosen base loop
LOOP_RENEW = 10.0  # seconds before its ttl_s a chosen base loop that still holds is renewed
HOLD_RETRY = 1.0  # seconds before the chooser's loop that does not run is proposed again
ONE_SHOT_WAIT = 6.0  # seconds past a one-shot clip's length agentd still counts its perform as running
GESTURES = ("speech.gesture", "speech_gestures")  # whys of the chooser's speech gestures
CHAINED = ("next of ", "exit of ", "source return of ")  # why prefixes of a clip its chain plays after another
# C1 snapshot `reactions` trigger -> the pack event whose pool the renderer draws from
REACTION_EVENTS = {"click": "click.single", "pat": "pat.head", "pinch": "pinch.cheek", "drag_lift": "drag.lift",
                   "attention_left": "look.left", "attention_right": "look.right", "present": "present.snap",
                   "hover": "user.hover", "click_repeat": "click.repeat", "pinch_annoyed": "pinch.annoyed",
                   "drop": "drag.land"}
REGION_TRIGGERS = {"click_head": "head_top", "click_cheek": "cheek_l", "click_hand": "hand_l"}  # -> chooser region
BASE_REACTIONS = ("drag_lift", "drop")  # reactions on the base layer while she sits, walks or holds an edge too
SEAT_MOVES = ("enter ", "loop ")  # why prefixes of the chooser's own seat clips, which the sit plays itself
# the least fade_s of a loop within a sit that the chooser leaves for the sit's own loop: HostSeat's offLoopReturnBlend
WITHIN_FADE = 0.8
RETURN_PRIORITY = 1  # the return performance's clips: above the chooser's own, so an idle tier does not cut them
RETURN_FACE = 10.0  # seconds she faces the user on a return
# return row -> (she faces the user, the welcome: "small", "full" or None, the report gesture)
RETURN_ROWS = {"look_welcome": (True, "small", False), "look_report": (True, None, True),
               "welcome": (False, "full", False), "welcome_report": (False, "full", True)}


def _spec(kind, target, source, event, priority, channels, exits, intensity, lifetime, display_session=None,
          turn_id=None, variant=None):
    spec = {"type": kind, "target": target, "trigger": {"source": source, "event": event},
            "display_session": display_session, "turn_id": turn_id, "priority": priority, "channels": list(channels),
            "exit": list(exits), "intensity": intensity, "lifetime": lifetime}
    if kind == "sit" and variant is not None:
        spec["variant"] = variant
    return spec


def sit_variant(activity, rng, matched=None):
    """A sit's variant drawn by SIT_WEIGHTS, the one the activity names (else matched) weighed up; drawn with uniform."""
    matched = SIT_VARIANTS.get(activity, matched)
    order = sorted(SIT_WEIGHTS, key=lambda v: v != matched)
    weights = [SIT_WEIGHTS[v] * (SIT_MATCH if v == matched else 1.0) for v in order]
    point = rng.uniform(0, sum(weights))
    for variant, weight in zip(order, weights):
        point -= weight
        if point < 0:
            return variant
    return order[-1]


def _key(spec):
    """Behaviors with the same key are one: a repeat is not sent again."""
    return (spec["type"], json.dumps(spec["target"], sort_keys=True), spec["trigger"]["source"],
            spec["trigger"]["event"], spec["display_session"], spec["turn_id"], spec.get('facing_yaw'),
            spec.get("layer"), json.dumps(spec.get("clip"), sort_keys=True))


def _speech(s):
    """The user speaks or the character's voice is in flight (exit speech_start / speech_end)."""
    return s["user_speaking"] or s["voicing"]


def _autonomous(spec):
    """Her own schedule: a random tick, a routine activity, a blocked one's retarget or a focus walk."""
    return spec["trigger"]["source"] in ("tick", "receipt") or spec["trigger"]["event"] == "focus_change"


def _holds_body(spec):
    """A behavior or proposal that makes the renderer refuse the user's play busy: a walk, sit, hold or climb,
    or a perform of a motion or action."""
    return spec["type"] not in IN_PLACE and bool(set(spec["channels"]) & set(BODY)) and "clip" not in spec


def _waits_for_exit(behavior):
    """A behavior the renderer stands her up from before it ends it (HostSeat's waitsForExit): a sit on the floor."""
    return behavior["type"] == "sit" and behavior["target"] is None


def _unsupported_key(kind, target, variant=None, asked=None):
    """`sit` without a target, `sit@window` on a window, `sit/read` as a reading sit, `perform:clip:wave` as a perform of
    the clip wave (asked: _asked's): the avatar host may run one and reject the other."""
    if asked is not None:
        return f"{kind}:{asked}"
    key = kind if target is None else f"{kind}@{target['kind']}"
    return key if variant is None else f"{key}/{variant}"


def _asked(spec):
    """What a perform asks the renderer to play, as payload:id (`clip:wave`, `action:...`, `motion:gm-...`); None for
    any other behavior."""
    if spec["type"] != "perform":
        return None
    return next(f"{key}:{spec[key]['id']}" for key in c1.PAYLOADS if key in spec)


def _target_key(kind, target):
    if target is None:
        return kind
    if target["kind"] == "window":
        return "window", target["window_id"]
    return json.dumps(target, sort_keys=True)


def _relocates(kind, target):
    """A behavior that takes her somewhere else: a walk, a climb, a window edge hold, a sit on a window."""
    return kind in PARKED or kind == "sit" and target is not None


def _reactions(chooser, standing, posture):
    """C1 snapshot `reactions`: each trigger the chooser's pack has a pool for -> its clips, weights and layer; a clip
    that starts a pack chain plays it, a clip in it for its pack hold_seconds, and on a trigger with an end its first
    loop is held instead. A region trigger draws from the first of its region's pools the pack has; with the pack's
    lift roles the pick-up is their chain and the drop plays nothing more, or land_start's chain when the pack has it.
    Hover's pool is standing, so it plays only while she stands. Standing, every reaction plays on the base layer: the
    game's clips are whole-body, and on the overlay their spine keeps the lean that offsets their own pelvis. posture:
    her body's, which closes the standing clips when it is not stand."""
    pack, pools = chooser.pack, {}
    pool = lambda event: chooser.pool(event, posture)  # noqa: E731
    for trigger, event in REACTION_EVENTS.items():
        pools[trigger] = pool(event) if standing or trigger != "hover" else []
    for trigger, region in REGION_TRIGGERS.items():
        pools[trigger] = next((rows for rows in map(pool, REGION_KEYS[region]) if rows), [])
    ends = {}
    if pack.lift is not None:
        pools["drag_lift"] = [(pack.lift[0], 1)] if chooser._open(pack.lift[0], posture) else []
        pools["drop"], ends["drag_lift"] = [], pack.lift[1]
        if pack.land is not None and chooser._open(pack.land, posture):
            pools["drop"] = [(pack.land, 1)]
    table = {}
    for trigger, pool in pools.items():
        layer = "base" if standing or trigger in BASE_REACTIONS else "overlay"
        for clip, weight in pool:
            entry = {"clip": clip, "weight": weight, "layer": layer}
            chain, hold, timed = pack.reaction_chain(clip, trigger in c1.HOLD_TRIGGERS, ends.get(trigger))
            if chain:
                entry["chain"] = chain
            if hold is not None:
                entry["hold"] = hold
            if timed:
                entry["hold_s"] = {c: round(t, 3) for c, t in timed.items()}  # the pack's float32 seconds, to the ms
            if trigger in c1.STROKE_TRIGGERS:
                strokes = {c: pack.entries[c].stroke_s for c in [clip] + entry.get("chain", [])
                           if c in pack.entries and pack.entries[c].stroke_s is not None}
                if strokes:
                    entry["stroke_s"] = strokes
            table.setdefault(trigger, []).append(entry)
    return table


class Consumed:
    """The terminal occurrences a stage in BLOCKING kept from being shown (C1 snapshot `consumed`), the newest
    CONSUMED_MAX; a consumed one is never shown later.
    Lock order: Spatial lock, registry.cv, then this lock, under which nothing else is locked."""

    def __init__(self, stage):
        self.stage = stage
        self.seen = lambda occurrence_id: None  # told each occurrence that comes here, shown or not, resends too
        self._ids = deque(maxlen=c1.CONSUMED_MAX)
        self._lock = threading.Lock()

    def take(self, occurrence_id):
        """True when the occurrence is not to be shown: consumed before, or consumed now by the stage."""
        self.seen(occurrence_id)
        with self._lock:
            if occurrence_id in self._ids:
                return True
            if self.stage() not in BLOCKING:
                return False
            self._ids.append(occurrence_id)
            return True

    def ids(self):
        with self._lock:
            return list(self._ids)


class Spatial:
    def __init__(self, observe, publish, generation, epoch, clock=time.time, rng=None, trace_id=new_trace_id,
                 walk_bias=lambda: None, state=None, session_settle=SESSION_SETTLE,
                 session_min_hold=SESSION_MIN_HOLD, recovery_delay=RECOVERY_DELAY, interaction_preset="balanced",
                 trace_epoch=lambda: None, routine=None, stage=lambda: "normal", lane=None, monotonic=time.monotonic):
        """observe() -> {fullscreen, user_speaking, speaking, voicing, line_id, typing, absence, session, state, related,
        window_id, activity, idle_s}: the gate flags, whether the mouth generates or speaks (and its line), whether the
        relay has audio in flight, user_now's typing and absence ({id, since} or None; may be absent), the focus
        session and its state, the ActivityContext related_session_ids, the focus window id (or None, also when
        blacklisted), the ActivityContext activity (may be absent) and the seconds since the last key or mouse input
        (absent or None when unknown).
        publish(event, data) -> seq; generation() -> the current turn_generation; epoch names the behavior ids.
        state: her CharacterState, told what she does and scaling the random tick; None leaves it out.
        routine: her Routine, which then picks the random tick's behavior and how long it lasts, and long work no
        longer sits her down; None keeps the plain random tick.
        stage() -> user_now's stage: offstage, quiet, normal or engaged.
        lane: the MotionLane her proposals, the chooser's choices and the renderer's motion_state go to.
        monotonic: the clock of window_scene's timers."""
        self.observe, self.publish, self.generation, self.epoch = observe, publish, generation, epoch
        self.lane = lane or MotionLane()
        self.routine, self.stage = routine, stage
        self._refused = {}  # admit reason -> how many proposals it refused
        self._stage_revision = 0  # C1 snapshot stage.revision: stage.* events seen, over restarts once kept
        self._kept = None  # the state-dir file keep() names; None keeps nothing over a restart
        self._kept_base = None  # {pack, clip, until_ms}: the base loop the renderer plays until until_ms, or None
        self._rows = set()  # behavior ids the event rows sent and that still run
        self._plan = None  # {name, ids}: the routine activity Spatial plays and the behaviors it sent for it
        # her own draws start from a seed spatial.began records, unless the caller gives the RNG
        self.seed = None if rng is not None else secrets.randbits(32)
        self.clock, self.rng, self.trace_id = clock, rng or random.Random(self.seed), trace_id
        self.trace_epoch = trace_epoch
        self.walk_bias = walk_bias
        self.interaction = preset(interaction_preset)
        self.session_settle, self.session_min_hold, self.recovery_delay = session_settle, session_min_hold, recovery_delay
        self._stable_session = self._pending_session = None
        self._recovery_at = 0.0
        self.state = state
        self.switches = dict(DEFAULT_SWITCHES)
        self.active = OrderedDict()  # behavior_id -> record of a behavior that still runs, oldest first
        self.records = OrderedDict()  # behavior_id -> {behavior, spec, since, phase, outcome, ended}
        self.capabilities = None  # loaded host report; None before the first one: every behavior counts as capable
        self.capability_character = None
        self.last_receipt = None
        self._count = 0
        self._event_key = None  # key of the latest event row that held
        self._next_tick = None
        self._blocked = {}  # target key -> clock time it may be chosen again
        self._unsupported = {}  # _unsupported_key the renderer does not run -> clock time it may be sent again
        # _key of a proposal the renderer rejected busy -> clock time it may be sent again; a sign that her body came
        # free (a terminal receipt, the end of the user's play or of her local reaction, a chosen clip's cycle end or
        # end) clears them all
        self._busy = {}
        self._window_climb = None  # ((id, generation), first seen, last seen)
        self._climb_after = -math.inf
        self._wander_at = None  # clock time a random short_walk may be sent again; a character switch keeps it
        self._walked_at = None  # clock time the last short_walk was sent
        self._focus = None  # {window_id, since, moved}: the focus run; moved None until it stays FOCUS_SETTLE
        self._settled = None  # window id of the last focus run that stayed FOCUS_SETTLE
        self._work = None  # {session, since}: the stabilized focus session's run in ACCOMPANY
        self._posture_key = None  # key of the long-work sit or rest that holds now, once sent; None when none holds
        self._activity_run = None  # {activity, since, sent, tries}: the activity's run and the last answer sent to it
        self.consumed = Consumed(lambda: self.stage())
        self._edge = None  # from quiet entry until it ends: {pending, walk: the edge walk's id or None, parked}
        self.parked = lambda on: None  # told True when she becomes parked at an edge, False when that ends
        self._typing_off = -math.inf  # clock time typing was last seen off after being on
        self.chooser = None  # the current character's MotionChooser; None chooses no clips
        self._motion_at = None  # clock time the chooser's frames have reached; None starts them at the next step
        self._intents = deque()  # (clock time, chooser input) of the registry's intents for the next motion step
        self._chosen = []  # (choice, source, input kind, blend_s) the chooser made and Spatial has not proposed
        self._base_id = None  # behavior id of the chosen perform on the base layer
        self._base_since = 0.0  # the chooser's t_s when that perform started
        self._overlay = None  # clip of the chosen overlay perform, while the chooser still plays it
        self._staged = None  # a clause's gesture the chooser staged behind its start family's base
        self._hold_at = 0.0  # clock time the chooser's loop that does not run may be proposed again
        self._held = False  # whether the current chooser has had a base loop sent
        self._user_play = False  # the user's own play or pose scene holds the base layer: no base clip goes out
        self._user_clip = None  # the clip the user's play last started, which her body's posture follows; None for none
        self._local_busy = False  # the renderer's local reaction chain holds her body: no chosen perform goes out
        self._local_at = 0.0  # clock time of her local reaction's last busy motion_state
        self._giving_way = False  # the last poll saw the fullscreen give-way hold
        # a chain perform got rejected / unsupported: one perform per clip until a report, a lost renderer or cancel_all
        self._chains_off = False
        # (behavior id of the chain perform, [_choose's arguments but s and now]) of the choices that wait for that chain
        # to end, first chosen first
        self._waiting = None
        self._refused_local = []  # _choose's arguments but s and now of the base choices her local reaction refused
        # whether the current chooser's entrance waits for a stage she shows on and for her to stand; a return
        # performance that plays meanwhile has greeted the user in its place
        self._enter = False
        self._within = None  # behavior id of the chosen perform she plays within her sit
        self._seated = self._voice = False  # what the chooser was told: she sits; her voice plays
        self._variant = None  # and the variant of the sit she sits in
        self._clauses = OrderedDict()  # clause key -> the intent of its clause_intent, until its clause_end
        self._reactions = None  # the chooser's snapshot reaction table
        self._prefs = None  # (action switches, motion overrides) the current character's chooser last took
        # what that table was built for: her body's posture is stand and no sit, walk or window hold runs; that posture
        self._standing, self._body_posture = True, "stand"
        self._seen = None  # the latest observe(), which chosen performs are admitted against
        self._return = None  # while the return performance plays: {steps, part, clip, intent, semantic}
        self._return_wait = None  # while it waits for the chooser to be ready: (clock time of the return, welcome, report)
        self._returned = []  # behavior ids of its clips; once it is over they lapse for the chooser's next clip
        self.last_return = None  # the last return decision with what of it played and why the rest did not
        self._began = False  # begin() has run: from then on the lane gets the inputs a replay needs
        self._observed = None  # the observe() fields the last situation.observed wrote
        self._lock = threading.RLock()
        self._wake = threading.Event()
        self._motion_wake = threading.Event()
        self.avatar_visible = lambda: True
        self.window_scene = WindowScene(self, monotonic)

    def run(self, stop, skip=lambda: False):
        """skip() -> True leaves this poll and the motion clock's steps out (agentd's reset or an open character
        switch)."""
        threading.Thread(target=self._motion_loop, args=(stop, skip), daemon=True).start()
        self.begin()
        failures = LoopFailures(LOG)
        while True:
            self._wake.wait(POLL if self.avatar_visible() else None)
            self._wake.clear()
            if stop.is_set():
                self._motion_wake.set()  # the motion clock may wait untimed while she is hidden
                return
            if skip() or not self.avatar_visible():
                continue
            with failures("spatial.poll"):  # a failed poll leaves the running behavior
                self.poll()

    def wake(self):
        """run() polls now instead of at the end of its POLL wait; safe to call under any lock."""
        self._wake.set()

    def begin(self):
        """Puts the first random tick FIRST_TICK away unless one is already set, after spatial.began and the inputs
        that hold now, which a replay starts from."""
        with self._lock:
            self._began, self._observed = True, None
            self._trace_input("spatial.began", {
                "seed": self.seed, "epoch": self.epoch, "preset": self.interaction.name, "stage": self.stage(),
                "session_settle": self.session_settle, "session_min_hold": self.session_min_hold,
                "recovery_delay": self.recovery_delay})
            self._trace_chooser(None if self._held else self._kept_base)
            self._trace_input("behavior.switches", {"switches": dict(self.switches)})
            if self.capabilities is not None:
                self._trace_input("behavior.capabilities", {"character": self.capability_character,
                                                            "capabilities": dict(self.capabilities)})
            if self._next_tick is None:
                self._next_tick = self.clock() + self.rng.uniform(*FIRST_TICK) * self.interaction.random_tick_scale

    def window_climb(self, target):
        """A geometry-only hint from the current desktop, with a short lease and no persistent state."""
        with self._lock:
            if target is None:
                self._window_climb = None
                return
            now = self.clock()
            key = (target["window_id"], target["generation"])
            previous = self._window_climb
            first = previous[1] if previous and previous[0] == key and now - previous[2] <= CLIMB_LEASE else now
            self._window_climb = (key, first, now)

    def window_context(self):
        """What window_scene's decisions read: user_now's typing as the last observe() saw it, and the switches."""
        with self._lock:
            seen, switches = self._seen or {}, self.switches
            return {"typing": bool(seen.get("typing")), "fullscreen": bool(seen.get("fullscreen")),
                    "stay": switches["stay_in_place"], "bust": switches.get("bust_framing", False),
                    "reduce_motion": switches.get("reduce_motion", False), "push": switches.get("window_push", False)}

    def trace_window(self, attrs):
        """window.decided: what window_scene decided, at each change of its why."""
        with self._lock:
            if self._began:
                self.lane.write("window.decided", self.trace_id(), None, attrs)

    def end_window_seat(self):
        """A window covers her where she sits on or climbs a window: that behavior gets behavior_cancel."""
        with self._lock:
            for record in list(self.active.values()):
                behavior = record["behavior"]
                if behavior["type"] in SEATED and (behavior["target"] or {}).get("kind") == "window" \
                        and not record.get("exiting"):
                    self._end(record, "covered")
                    self._cancel(record, SEAT_COVERED, "end_window_seat")

    def _climb_from_cover(self, s, now):
        hint = self._window_climb
        kind = "climb_window_top"
        if (hint is None or self.capabilities is None or kind not in self.capabilities
                or now < self._climb_after or now - hint[1] < CLIMB_SETTLE or now - hint[2] > CLIMB_LEASE
                or self.stage() != "normal" or self._user_play or self._local_busy or _speech(s)
                or s["user_speaking"] or s.get("activity") in ("switching", "meeting", "gaming")
                or self._plan is not None and self._plan["name"] != "idle"
                or any(set(r["behavior"]["channels"]) & {"full_body", "contact"}
                       and (r["behavior"]["type"] != "idle" or r["behavior"]["priority"] > 0 or r.get("exiting"))
                       for r in self.active.values())):
            return False
        target = {"kind": "window", "window_id": hint[0][0], "side": None}
        if not self._free(s, now, kind, target):
            return False
        channels, exits = TICKED[kind]
        admitted, _ = self._send(_spec(kind, target, "tick", "window_rim", 0, channels, exits, 0.55, 90.0), s, now)
        if admitted:
            if self._plan is not None:
                self.routine.end(now, self._plan["name"])
                self._plan = None
            self._climb_after = now + CLIMB_COOLDOWN
            self._next_tick = max(self._next_tick or now, now + 90.0)
        return admitted

    def poll(self):
        s = self._seen = self.observe()
        with self._lock:
            self._trace_observed(s, "poll")
            now = self.clock()
            if self.chooser is not None and s["voicing"] != self._voice:
                # the relay's estimate ends a voice without any receipt, so its end is also read here
                self._motion({"kind": "voice", "on": s["voicing"]})
            s = self._stabilize_session(s, now)
            self._track(s, now)
            if s["typing"]:
                self._typing_off = None
            elif self._typing_off is None:
                self._typing_off = now
            for record in list(self.active.values()):
                if record["behavior"]["expires_at_ms"] <= now * 1000 and not record.get("exiting"):
                    if _waits_for_exit(record["behavior"]) and record["phase"] is not None:
                        # it holds her body until the renderer's terminal receipt, or EXIT_WAIT without one
                        record["exiting"], record["exiting_at"] = True, now
                    else:
                        self._end(record, "expired")
                        # its receipt comes after it ended here, so the chooser hears its end now
                        if record["behavior"]["behavior_id"] == self._base_id and self.chooser is not None \
                                and self._steps(record) is not None:
                            self._chain_over(record, "expired")
                elif record.get("exiting") and now - record["exiting_at"] >= EXIT_WAIT:
                    self._end(record, "expired")
            give_way = s["fullscreen"]
            if give_way != self._giving_way:
                self._giving_way = give_way
                if give_way:
                    self._give_way(now)
            event, posture = self._event(s), self._posture(s, now)
            if not give_way:
                self._renew(s, now, (event, posture))
            key = event and _key(event)
            if key != self._event_key:
                self._event_key = key
                # a row that no longer holds owns nothing: the row that follows it ends it, whatever its priority
                lapsed = [r for r in self.active.values() if r["behavior"]["behavior_id"] in self._rows]
                if event is not None and not self._running(key) \
                        and self._blocked.get(_target_key(event["type"], event["target"]), 0) <= now \
                        and self._unsupported.get(_unsupported_key(event["type"], event["target"]), 0) <= now:
                    if self._send(event, s, now, lapsed)[0]:
                        self._rows.add(next(reversed(self.active)))
                    else:
                        self._event_key = None  # a refused row is proposed again at the next poll
            self._take_posture(posture, s, now)
            self._edge_walk(s, now)
            self._react(s, now, event, posture)
            self._focus_walk(s, now)
            climbing = not give_way and posture is None and self._climb_from_cover(s, now)
            if self.routine is not None and not climbing:
                self._follow_routine(s, now, give_way or posture is not None)
            elif self.routine is None and not climbing and not give_way and (self._next_tick is None or now >= self._next_tick):
                if self.state is not None:
                    self.state.advance(now)
                scale = 1.0 if self.state is None else self.state.tick_scale()
                self._next_tick = now + self.rng.uniform(*TICK) * scale * self.interaction.random_tick_scale \
                    * self._slow()
                spec = None if self._engaged() else self._pick(s, now, "tick", None)
                if spec is not None:
                    self._send(spec, s, now)
            self._exit(s)

    def _give_way(self, now):
        """The fullscreen give-way starts: each chosen base perform but the rest loop gets `behavior_cancel` /
        fullscreen, as the renderer's give-way walk waits while an agent clip holds her body, and the chooser goes on
        from what the base layer plays. Overlay performs and what plays within her sit play on."""
        ended = [r for r in self.active.values() if r["spec"].get("chosen") and r["spec"]["layer"] == "base"
                 and not r["spec"].get("rest") and "within" not in r["spec"]]
        for record in ended:
            self._end(record, "fullscreen")
            self._cancel(record, "fullscreen", "_give_way")
        if ended and self.chooser is not None and not self._seated:
            self._advance(now)  # its frames up to now, as the poll reads its playhead outside a motion step
            self.chooser.interrupt(*self._played())

    def running(self):
        """Every behavior that runs, oldest first (the C1 snapshot's `behaviors`), but an expired sit the renderer stands
        her up from and what plays within it or within a sit that ended; [] when none does."""
        with self._lock:
            def shown(record):
                sit = record["spec"].get("within")
                return not record.get("exiting") and (sit is None or sit in self.active
                                                      and not self.active[sit].get("exiting"))
            return [dict(record["behavior"]) for record in self.active.values() if shown(record)]

    def facing_available(self):
        with self._lock:
            return self.capabilities is not None and 'face' in self.capabilities and self.capabilities['face'] is None

    def facing_status(self,behavior_id=None):
        with self._lock:
            record=next((r for r in reversed(list(self.records.values())) if r['behavior']['type']=='face'
                and r.get('character')==self.capability_character
                and (behavior_id is None or r['behavior']['behavior_id']==behavior_id)),None)
            if record is None:return {'available':False,'reason':'no_facing_receipt'}
            return {'available':True,'behavior_id':record['behavior']['behavior_id'],
                'requested_yaw':record['behavior']['facing_yaw'],'phase':record['ended'] or record['phase'] or 'requested',
                'execution_phase':record['phase'],'outcome':record['outcome']}

    def request_facing(self, yaw, reason, hold_seconds=60, source='agent', valid=lambda:True, *,
                       trace_id=None, trace_turn_id=None, trace_epoch=None):
        """An explicit model/tool decision, never derived here from focus duration."""
        if isinstance(yaw,bool) or not isinstance(yaw,(int,float)) or not math.isfinite(yaw) or not -180<=yaw<=180 \
                or isinstance(hold_seconds,bool) or not isinstance(hold_seconds,(int,float)) or not math.isfinite(hold_seconds) \
                or not 1<=hold_seconds<=300 or not isinstance(reason,str) or not 1<=len(reason)<=200 \
                or source not in ('agent','decision'):
            raise ValueError('invalid_facing_decision')
        s = self.observe()
        with self._lock:
            self._trace_observed(s, "facing")
            if not valid():return {'accepted':False,'reason':'decision_stale'}
            trace = dict(trace_id=trace_id, trace_turn_id=trace_turn_id, trace_epoch=trace_epoch) if trace_id else {}
            return self._face(s, float(yaw), reason, hold_seconds, source, 'facing_decision', trace)

    def _face(self, s, yaw, reason, hold_seconds, source, event, trace):
        """A face toward yaw (0 faces the user) through admit: request_facing's answer."""
        if not self.facing_available() or self._forbidden('face', None, False):
            return {'accepted':False,'reason':'facing_unavailable'}
        if s['fullscreen']:
            return {'accepted':False,'reason':'fullscreen'}
        if any(r['behavior']['type'] not in ('face','idle','think','listen','accompany') and set(r['behavior']['channels']) & {'full_body','contact'}
               and 'clip' not in r['behavior'] for r in self.active.values()): return {'accepted':False,'reason':'body_busy'}
        exits = ('user_drag','focus_change') if source=='decision' else ('user_drag',)
        spec = _spec('face',None,source,event,0,('full_body',),exits,.2,hold_seconds)
        spec.update(facing_yaw=yaw,decision_reason=reason,**trace)
        admitted, refused = self._send(spec,s,self.clock())
        if not admitted:return {'accepted':False,'reason':refused}
        record = next(reversed(self.active.values()))
        return {'accepted':True,'behavior_id':record['behavior']['behavior_id'],
                'facing_yaw':yaw,'phase':'requested'}

    def set_capabilities(self, character, capabilities):
        """The actual loaded character's supported behaviors; values are null or an unavailable reason."""
        with self._lock:
            # a report, also the same one again, comes from a renderer that may have lost what it told before
            same = self.capability_character == character and self.capabilities == capabilities
            if not same or self._chains_off or self._local_busy:
                self._trace_input("behavior.capabilities", {"character": character, "capabilities": dict(capabilities)})
            self._chains_off = self._local_busy = False
            if same:
                return dict(self.capabilities)
            self.capability_character = character
            self.capabilities = dict(capabilities)
            self._unsupported.clear()
            self._event_key = self._posture_key = None
            # a renderer that no longer plays chain performs would renew none: the chooser goes on clip by clip
            chains = not self._chains()
            ended = [r for r in self.active.values()
                     if not self._capable(r["behavior"]["type"], r["behavior"]["target"])
                     or chains and self._steps(r) is not None]
            for record in ended:
                self._end(record, "switch_off")
                self._cancel(record, "switch_off", "set_capabilities")
            if self.chooser is not None and any(r["behavior"]["behavior_id"] == self._base_id
                                                and self._steps(r) is not None for r in ended):
                self._trace_clock()
                self.chooser.interrupt(*self._played())
            return dict(self.capabilities)

    def _capable(self, kind, target, variant=None):
        if self.capabilities is None:
            return True
        key = "sit@window" if kind == "sit" and target is not None and target.get("kind") == "window" else kind
        if kind == 'attend_session' and target is not None and target.get('window_id') is None:
            key = 'attend_session@user'
        # a variant key the host does not report (`still`) counts as capable
        return self.capabilities.get(key) is None and (variant is None or self.capabilities.get(f"{key}/{variant}") is None)

    def _chains(self):
        """Whether a chain the chooser starts goes out as one chain perform: the renderer's report has perform/chain,
        null (absent is not capable, unlike _capable's keys), and no chain perform got rejected / unsupported since."""
        return self.capabilities is not None and "perform/chain" in self.capabilities \
            and self.capabilities["perform/chain"] is None and not self._chains_off

    def set_interaction(self, interaction_preset):
        """PUT /settings/live: the preset of the random tick, wandering and focus walks from now on."""
        with self._lock:
            if interaction_preset != self.interaction.name:
                self.interaction = preset(interaction_preset)
                self._trace_input("interaction.preset", {"preset": interaction_preset})

    def set_switches(self, switches):
        """PUT /behavior/switches (body checked by c1.check_switches): a running behavior they now forbid gets
        `behavior_cancel` / `switch_off`, but an expired sit the renderer stands her up from; `bust_framing` also limits
        the chooser to standing clips; `hold_free_walks` only stops new ones (_free). Returns the stored values."""
        with self._lock:
            self.switches = dict(switches)
            self._trace_input("behavior.switches", {"switches": dict(switches)})
            if self.chooser is not None:
                self.chooser.set_framing("bust" if self.switches.get("bust_framing") else "full")
                self._publish_reactions()
            for record in list(self.active.values()):
                behavior = record["behavior"]
                if not record.get("exiting") and self._forbidden(behavior["type"], behavior["target"], False):
                    self._end(record, "switch_off")
                    self._cancel(record, "switch_off", "set_switches")
            return dict(self.switches)

    def cancel_all(self, reason):
        """Every running behavior gets `behavior_cancel` / reason (character switch prepare: character_switch)."""
        with self._lock:
            self._trace_input("behavior.cancel_all", {"reason": reason})
            for record in list(self.active.values()):
                self._end(record, reason)
                self._cancel(record, reason, "cancel_all")
            self._event_key = self._posture_key = None  # a row that still holds is sent again at the next poll
            self._unsupported.clear()  # the next character may run other types
            self._busy.clear()
            self._waiting, self._refused_local = None, []
            self._chains_off = self._local_busy = False
            if reason == "character_switch":
                self.capabilities = None
                self.capability_character = None
            self._stable_session = self._pending_session = None

    def receipt(self, body):
        """POST /behavior/receipts (body checked by c1): (applied, why); why is None, unknown_behavior,
        after_terminal or stale."""
        s = self.observe() if body["phase"] == "blocked" else None
        with self._lock:
            if s is not None:
                self._trace_observed(s, "receipt")
            record = self.records.get(body["behavior_id"])
            if record is None:
                return False, "unknown_behavior"
            if record["phase"] in c1.ENDED:
                return False, "after_terminal"
            if body["turn_generation"] != record["behavior"]["turn_generation"]:  # receipts carry the behavior's generation
                return False, "stale"
            now, phase = self.clock(), body["phase"]
            record["phase"] = phase
            if phase == "running":
                record.setdefault("running_at", now)
            self.last_receipt = {"behavior_id": body["behavior_id"], "phase": phase, "reason": body.get("reason"),
                                 "at": now}
            if phase in c1.ENDED:
                # only `completed` makes an arrival or a release a fact; a lost Avatar is neither done nor cut.
                record["outcome"] = "lost" if body.get("reason") == "connection_lost" else OUTCOMES[phase]
                self.active.pop(body["behavior_id"], None)
                self.records.move_to_end(body["behavior_id"])
                if record["behavior"]["priority"] == 0 and set(record["behavior"]["channels"]) & {"full_body", "contact"} \
                        and not record["spec"].get("chosen"):
                    self._recovery_at = max(self._recovery_at, now + self.recovery_delay)
                if self.state is not None and record["state_id"] is not None:
                    self.state.on_event("behavior_ended", behavior_id=record["state_id"],
                                        type=record["behavior"]["type"], outcome=record["outcome"])
                if self._edge is not None and self._edge["walk"] == body["behavior_id"]:
                    self._edge["parked"] = True
                    self.parked(True)
            if phase == "rejected" and record["ended"] is None:
                self._restore(record["behavior"]["replaces"], now)
                if body["behavior_id"] == self._base_id and not record["spec"].get("loop"):
                    self._unchoose(record)
            # what another character's renderer could not run says nothing of the one loaded now
            if phase == "rejected" and body.get("reason") == "unsupported" \
                    and record["character"] == self.capability_character:
                behavior = record["behavior"]
                if self._steps(record) is not None:  # the renderer may still play one clip per perform
                    self._chains_off = True
                else:
                    self._unsupported[_unsupported_key(behavior["type"], behavior["target"], behavior.get("variant"),
                                                       _asked(record["spec"]))] = now + UNSUPPORTED_FOR
            spec = record["spec"]
            # the Performer's asked-for motion or action is not proposed again
            if phase == "rejected" and body.get("reason") == "busy" \
                    and not (spec["type"] == "perform" and "clip" not in spec):
                for key in [key for key, until in self._busy.items() if until <= now]:
                    del self._busy[key]
                self._busy[_key(spec)] = now + BUSY_FOR
            elif phase in c1.ENDED and phase != "rejected":
                self._busy.clear()  # before the choice that waited for this end goes out
            if phase in ("completed", "cancelled", "expired") and record["ended"] is None \
                    and body["behavior_id"] == self._base_id and self._steps(record) is not None:
                self._chain_over(record, phase)
            # a sitting loop the renderer refused or left on its own: the chooser goes on from what the base layer plays
            if phase in ("cancelled", "rejected", "expired") and record["ended"] is None \
                    and body["behavior_id"] == self._base_id and record["spec"].get("loop") \
                    and self.chooser.pack.posture(record["spec"]["clip"]["id"]) != "stand":
                self._unchoose(record)
            if phase == "cancelled" and body.get("reason") == "user_play":
                self._user_play = True  # its started may come after this receipt
            if body.get("reason") == "connection_lost":
                self._unsupported.clear()  # the next Avatar may run other types
                self._local_busy = self._chains_off = False
                if self._user_play:
                    self._trace_clock()
                self._user_play_over()
            if phase == "blocked":
                behavior = record["behavior"]
                self._blocked[_target_key(behavior["type"], behavior["target"])] = now + BLOCKED_FOR
                if record.get("ended") is None and not s["fullscreen"]:
                    spec = self._pick(s, now, "receipt", f"blocked:{body['reason']}", behavior["type"])
                    if spec is not None:
                        self._send(spec, s, now)
            return True, None

    def _restore(self, behavior_id, now):
        """A rejected behavior replaced nothing on the renderer: the one its `replaces` named runs on, unless the
        renderer has ended it or it has run out."""
        record = self.records.get(behavior_id)
        if record is None or record["ended"] != "replaced" or record["phase"] in c1.ENDED \
                or record["behavior"]["expires_at_ms"] <= now * 1000:
            return
        record["ended"] = None
        self.active[behavior_id] = record
        for key in sorted(self.active, key=lambda i: self.active[i]["behavior"]["seq"]):
            self.active.move_to_end(key)

    def _unchoose(self, record):
        """The renderer rejected the chosen one-shot on the base layer: the chooser goes on from what that layer plays,
        so a chain whose start it was is drawn again from its start rather than followed to its next clip. A rejected
        standing loop stays the chooser's, which _hold proposes again."""
        replaced = self.active.get(record["behavior"]["replaces"])
        if replaced is not None and replaced["spec"].get("chosen") and replaced["spec"]["layer"] == "base":
            self._base_id = replaced["behavior"]["behavior_id"]
        self._trace_clock()
        self.chooser.interrupt(*self._played())

    def receipt_trace(self, behavior_id):
        with self._lock:
            record = self.records.get(behavior_id)
            if record is not None:
                return (record["behavior"]["trace_id"], record["spec"].get("trace_turn_id"),
                        record["behavior"]["type"], record["trace_epoch"])
        return None

    def diag(self):
        """/diag/state `behavior`; times are clock seconds."""
        with self._lock:
            running = [{"behavior_id": record["behavior"]["behavior_id"], "type": record["behavior"]["type"],
                        "target": record["behavior"]["target"], "since": record["since"]}
                       for record in self.active.values()]
            now = self.clock()
            unsupported = {kind: until - now for kind, until in self._unsupported.items() if until > now}
            return {"running": running, "switches": dict(self.switches),
                    "last_receipt": self.last_receipt and dict(self.last_receipt), "unsupported": unsupported,
                    "capability_character": self.capability_character, "capabilities": self.capabilities,
                    "refused": dict(self._refused), "consumed": len(self.consumed.ids()),
                    "parked": bool(self._edge and self._edge["parked"]),
                    "edge_pending": bool(self._edge and self._edge["pending"]),
                    "return": self.last_return and {**self.last_return, "played": list(self.last_return["played"])},
                    "motion_package": self.chooser and self.chooser.package_sha256}

    def admit(self, spec, s, now, lapsed=()):
        """Whether a proposal may run now: (True, None), or (False, the first check that fails): stale (its
        turn_generation is not the current one; a character switch moves it too), unsupported, switch_off, lifted (a sit
        while the chooser holds her in an air or boss posture), user_play (one that holds her body while the user's own
        play is asked for or plays), local (a chosen perform while the renderer's local reaction holds her body),
        fullscreen (a chosen base perform but the rest loop while the fullscreen give-way holds), stage, typing,
        speech, posture, busy (a higher priority owns one of its channels; a lapsed record owns none; a
        chosen perform takes no channel another owner holds; an expired sit owns its channels and its within until the
        renderer has stood her up; or the renderer rejected its key busy and her body has not come free since).
        Changes nothing."""
        with self._lock:
            kind, target, source = spec["type"], spec["target"], spec["trigger"]["source"]
            renewal = self._running(_key(spec))
            body = bool(set(spec["channels"]) & set(BODY))
            speaking = s["speaking"] or s["voicing"]
            if "turn_generation" in spec and spec["turn_generation"] != self.generation():
                return False, "stale"
            if not self._capable(kind, target):
                return False, "unsupported"
            if self._unsupported.get(_unsupported_key(kind, target, spec.get("variant"), _asked(spec)), 0) > now:
                return False, "unsupported"
            if self._forbidden(kind, target, False):
                return False, "switch_off"
            if kind in SEATED and self.chooser is not None and self.chooser.holds_lifted:
                return False, "lifted"
            if self._user_play and _holds_body(spec):
                return False, "user_play"
            if self._local_busy and spec.get("chosen"):
                return False, "local"
            if spec.get("chosen") and spec["layer"] == "base" and not spec.get("rest") and s["fullscreen"]:
                return False, "fullscreen"
            stage = self.stage()
            edge = target is not None and target["kind"] == "edge"
            # offstage keeps base rest only; quiet keeps task behaviors off the body but its own walk to the edge
            if not renewal and (stage == "offstage" and (kind != "idle" or _autonomous(spec)) and not spec.get("rest")
                                or stage == "quiet" and source in TASK and kind != "idle" and body and not edge):
                return False, "stage"
            if self._forbidden(kind, target, s["typing"]):
                return False, "typing"
            if speaking and not renewal and _autonomous(spec):
                return False, "speech"
            if speaking and source in SPOKEN and body \
                    and any(r["behavior"]["type"] in HELD for r in self.active.values()):
                return False, "posture"
            if self._contended(spec, lapsed) or self._waits_busy(spec, now):
                return False, "busy"
            return True, None

    def _contended(self, spec, lapsed=()):
        """Under the lock: whether a running behavior keeps spec off its channels (admit's busy). A higher priority owns
        one of its channels; a lapsed record owns none; a chosen perform takes no channel another owner holds; an
        expired sit owns its channels and its within until the renderer has stood her up."""
        channels = set(spec["channels"])
        if (self.active.get(spec.get("within")) or {}).get("exiting"):
            return True
        return any(c1.contends(r["behavior"], spec) and channels & set(r["behavior"]["channels"])
                   and (r.get("exiting") or r not in lapsed and (r["behavior"]["priority"] > spec["priority"]
                                                                 or spec.get("chosen") and not r["spec"].get("chosen")))
                   for r in self.active.values())

    def offer(self, spec):
        """A proposal from outside the poll (the Performer's perform), admitted and sent as Spatial's own; spec's
        behavior_id, turn_generation, expires_at_ms and payload stay. Returns admit's answer.
        It takes the Spatial lock and then registry.cv to publish: never call it holding registry.cv."""
        s = self.observe()
        with self._lock:
            self._trace_observed(s, "offer")
            return self._send(spec, s, self.clock())

    def stage_event(self, name):
        """A user_now stage.* event: entering quiet asks for one walk to the nearest free edge; any other stage ends
        the parking and leaves an edge walk in flight to finish. The quiet stage also clears the chooser's intent
        presentation."""
        with self._lock:
            if self._edge is not None and self._edge["parked"]:
                self.parked(False)
            self._edge = {"pending": True, "walk": None, "parked": False} if name == "stage.quiet" else None
            if self._return is not None and name in ("stage.quiet", "stage.offstage"):
                self.last_return["why"] = "stage"
                self._return_over()
            if self._return_wait is not None and name in ("stage.quiet", "stage.offstage"):
                self._return_wait = None
                self.last_return["why"] = "stage"
                self._log_return()
            if name == "stage.quiet":
                self._motion({"kind": "quiet"})
            self._stage_revision += 1
            self._save()
            self.publish("snapshot", {"behaviors": self.running(), "stage": self.stage_level(),
                                      "consumed": self.consumed.ids(), "turn_generation": self.generation()})
        self.wake()

    def prepare_motion(self, chooser):
        """Frame a new chooser and build its reaction table before replacing the live chooser."""
        if chooser is None:
            return None
        with self._lock:
            chooser.set_framing("bust" if self.switches.get("bust_framing") else "full")
            return _reactions(chooser, True, "stand")

    def use_motion(self, chooser, *, reactions=None):
        """The current character's MotionChooser, None for none. A new one starts on its own clock, and its reaction
        table goes out in a snapshot."""
        with self._lock:
            if chooser is not None and reactions is None:
                reactions = self.prepare_motion(chooser)
            replaced = chooser is not None or self.chooser is not None
            self.chooser, self._motion_at, self._chosen, self._base_id = chooser, None, [], None
            self._overlay = self._staged = self._return = self._return_wait = None
            self._returned = []
            self._hold_at, self._seated, self._voice, self._held = 0.0, False, False, False
            self._enter, self._within, self._variant, self._user_play = chooser is not None, None, None, False
            self._user_clip = None
            self._local_busy, self._waiting, self._refused_local = False, None, []
            self._window_climb = None
            self.window_scene.reset()
            self._busy.clear()
            self._intents.clear()
            self._clauses.clear()
            self._standing, self._body_posture = True, "stand"
            self._reactions, self._prefs = reactions, None
            self._trace_chooser(None)
            if replaced:
                self.publish("snapshot", {"behaviors": self.running(), "reactions": self._reactions or {},
                                          "stage": self.stage_level(),
                                          "consumed": self.consumed.ids(), "turn_generation": self.generation()})

    def reload_motion(self, chooser):
        """A new version of the current character's package: its chooser replaces hers without a character switch and
        takes the action switches and motion overrides hers took; behaviors the old one chose end the normal way."""
        with self._lock:
            prefs = self._prefs if chooser is not None else None
            if prefs is not None:
                chooser.set_action_switches(prefs[0])
                chooser.set_motion_overrides(prefs[1]["chains"], prefs[1]["pools"], prefs[1]["blend_in"])
            self.use_motion(chooser, reactions=self.prepare_motion(chooser))
            if prefs is not None:  # a replay's new chooser takes them after its motion.chooser
                self._trace_input("motion.prefs", {"action_switches": prefs[0], "motion_overrides": prefs[1]})
                self._prefs = prefs

    def keep(self, path):
        """main gives it its state-dir file, which carries the stage revision and the base loop over an agentd
        restart: the revision goes on from the last one, one more when the stage derived anew differs, and a loop the
        renderer still plays (its ttl_s not over) becomes the chooser's playhead, which the first base perform takes
        up with start sync."""
        try:
            saved = read_json(path)
        except FileNotFoundError:
            saved = None  # the first start
        except (OSError, ValueError):
            saved = {}
        base = saved.get("base", "") if isinstance(saved, dict) else ""
        whole = isinstance(saved, dict) and type(saved.get("revision")) is int and isinstance(saved.get("level"), str) \
            and (base is None or isinstance(base, dict) and isinstance(base.get("pack"), str)
                 and isinstance(base.get("clip"), str) and type(base.get("until_ms")) in (int, float))
        if saved is not None and not whole:
            LOG.warning("spatial state unreadable; taken as absent")
            saved = None
        with self._lock:
            self._kept = path
            if saved is not None:
                self._stage_revision = saved["revision"] + (saved["level"] != self.stage())
                base = saved["base"]
                if base is not None and self.chooser is not None and base["pack"] == self.chooser.pack.id \
                        and self.clock() * 1000 < base["until_ms"] and self.chooser.pack.loop(base["clip"]):
                    self.chooser.report_playhead(base["clip"], 0.0)
                    self._kept_base, self._enter = base, False
            self._save()

    def _save(self):
        """Under the lock: the stage revision and the base loop to the kept file, if any."""
        if self._kept is None:
            return
        try:
            atomic_write_json(self._kept, {"revision": self._stage_revision, "level": self.stage(),
                                           "base": self._kept_base})
        except OSError as e:
            LOG.warning("spatial state not saved: %s", type(e).__name__)

    def set_motion_prefs(self, switches, overrides):
        """PUT /behavior/motion_prefs (body checked by the route): the current chooser takes the user's action switches
        and motion overrides, and a reaction table they change goes out in a snapshot. Returns what was
        adjusted in the shape of C3's `action_switches` and `motion_overrides` replies; None without a chooser."""
        with self._lock:
            chooser = self.chooser
            if chooser is None:
                return None
            self._trace_input("motion.prefs", {"action_switches": dict(switches), "motion_overrides": overrides})
            self._prefs = (dict(switches), overrides)
            switched = chooser.set_action_switches(switches)
            adjusted = chooser.set_motion_overrides(overrides["chains"], overrides["pools"], overrides["blend_in"])
            self._publish_reactions()
            applied = {key: len(overrides[key]) - sum(1 for a in adjusted if a["kind"] == kind)
                       for key, kind in (("chains", "chain"), ("pools", "pool"), ("blend_in", "blend_in"))}
            return {"action_switches": {"switches": dict(chooser.switches), "adjusted": switched},
                    "motion_overrides": {"applied": applied, "adjusted": adjusted}}

    def _publish_reactions(self):
        """Under the lock: a snapshot with the chooser's reaction table when it changed."""
        reactions = _reactions(self.chooser, self._standing, None if self._seated else self._body_posture)
        if reactions != self._reactions:
            self._reactions = reactions
            self.publish("snapshot", {"behaviors": self.running(), "reactions": reactions, "stage": self.stage_level(),
                                      "consumed": self.consumed.ids(), "turn_generation": self.generation()})

    def stage_level(self):
        """C1 snapshot `stage`: user_now's stage and how many times it changed."""
        with self._lock:
            return {"level": self.stage(), "revision": self._stage_revision}

    def reactions(self):
        """The current chooser's snapshot reaction table, None without a chooser."""
        with self._lock:
            return self._reactions

    def motion_intent(self, intent, withheld):
        """registry.on_intent: the intent goes to the chooser at its time; a withheld terminal goes without its state,
        so no terminal clip is chosen. It runs under registry.cv, so it only queues and wakes the motion clock."""
        if self.chooser is None:
            return
        item = {"kind": "intent", "intent": intent["intent"], "state": intent["state"],
                "activity": intent["activity"], "mood": intent["mood"], "display_session": intent["display_session"]}
        if withheld:
            item.update(intent="idle", state=None)
        self._trace_input("motion.intent", {k: v for k, v in item.items() if k != "kind"})
        self._intents.append((self.clock(), item))
        self._motion_wake.set()

    def motion(self, item):
        """A speech input for the chooser (text_line, voice, clause, clause_end), sent now and its choices proposed in
        this call. It takes the Spatial lock and then registry.cv: never call it holding registry.cv."""
        with self._lock:
            if self.chooser is not None:
                self._trace_input("motion.input", {"item": dict(item)})
            self._motion(item)

    def _motion(self, item):
        """motion() without its motion.input, for an input derived from another: the voice poll() reads, the quiet
        stage's."""
        with self._lock:
            if self.chooser is None:
                return
            now = self.clock()
            self._advance(now)
            self._input(item, None if item["kind"] == "quiet" else "speech")
            if self._seen is not None:
                self._propose(self._seen, now)

    def motion_clause(self, key, intent):
        """A clause_intent as it goes out: the chooser's gesture for it is chosen in this call; key names the clause
        for motion_clause_end."""
        with self._lock:
            self._clauses[key] = intent
            while len(self._clauses) > KEPT:
                self._clauses.popitem(last=False)
            self.motion({"kind": "clause", "intent": intent})

    def motion_clause_end(self, key):
        """The clause key names has played out: the chooser takes back its gesture."""
        with self._lock:
            intent = self._clauses.pop(key, None)
            if intent is not None:
                self.motion({"kind": "clause_end", "intent": intent})

    def perform_return(self, decision):
        """Return's decision on a user.return, {row, away_s, ended, why}: with why None the row (RETURN_ROWS) plays, a
        face toward the user, then the welcome, then the report gesture, each a clip the chooser picks and admit lets
        run, the next once the chooser leaves the one before. Returns the record diag() shows, which the later parts
        update: the decision with played, the parts sent so far, and why the last part refused did not play."""
        with self._lock:
            self._trace_input("motion.return", {k: decision[k] for k in ("row", "away_s", "ended", "why")})
            record = self.last_return = {**decision, "played": []}
            s, now = self._seen, self.clock()  # the motion clock's first step observes
            if decision["why"] is not None or s is None:
                record["why"] = record["why"] or "no_motion"
                self._log_return()
                return record
            look, welcome, report = RETURN_ROWS[decision["row"]]
            if look:
                face = self._face(s, 0.0, "the user came back", RETURN_FACE, "user", "user_return", {})
                if face["accepted"]:
                    record["played"].append("face")
                    self._enter = False
                else:
                    record["why"] = face["reason"]
            if self.chooser is None:
                record["why"] = "no_motion"
            elif self._seated:
                record["why"] = "seated"
            elif not self.chooser.ready():
                # a session loop or a pending change holds the body: no welcome over it until the chooser is ready
                self._return_wait = (now, welcome, report)
                return record
            else:
                self._return_start(s, now, welcome, report)
                return record
            self._log_return()
            return record

    def _return_start(self, s, now, welcome, report):
        """Under the lock, the chooser ready: the return's first step goes to the chooser, or it is over with
        no_clip."""
        self._advance(now)
        self._propose(s, now)
        steps = deque(self._return_steps(welcome, report))
        self._return = {"steps": steps, "part": None, "clip": None, "intent": None, "semantic": self.chooser.semantic}
        if self._return_next():
            self._propose(s, now)
            return
        self.last_return["why"] = "no_clip"
        self._return_over()

    def _return_due(self, s, now):
        """Under the lock, at a motion step: a return that waits starts once the chooser is ready, and is over with
        not_ready RETURN_WAIT after it came."""
        at, welcome, report = self._return_wait
        if self.chooser.ready() and not self._seated:
            self._return_wait = None
            self._return_start(s, now, welcome, report)
        elif now - at >= RETURN_WAIT:
            self._return_wait = None
            self.last_return["why"] = "not_ready"
            self._log_return()

    def _return_steps(self, welcome, report):
        """(part, chooser input) of each clip the return plays, by what the pack maps: the small welcome is the
        acknowledge intent and the full one the greet intent, each standing in for the other in a pack with one; the
        report gesture is the explain intent."""
        pack = self.chooser.pack
        intent = lambda name: {"kind": "clause", "intent": name} \
            if pack.primary(name) or pack.contexts.get("intent." + name) else None  # noqa: E731
        greet, nod = intent("greet"), intent("acknowledge")
        steps = (("welcome", {"small": nod or greet, "full": greet or nod, None: None}[welcome]),
                 ("report", intent("explain") if report else None))
        return [(part, item) for part, item in steps if item is not None]

    def _return_next(self):
        """Sends the return's next step to the chooser; a step it chooses nothing for is skipped. False when none is
        left: the caller ends the return."""
        ret = self._return
        while ret["steps"]:
            ret["part"], item = ret["steps"].popleft()
            ret["clip"] = None
            choices = self.chooser.send(item)
            if item["kind"] == "clause":
                ret["intent"] = item["intent"]
            if choices:
                self._take(choices, "user", "return")
                return True
        return False

    def _return_over(self):
        """The return ends; the chooser's intent goes back to the one before it unless something has set another."""
        ret, self._return = self._return, None
        if ret["intent"] is not None and self.chooser.semantic == ret["intent"]:
            self.chooser.send({"kind": "semantic", "intent": ret["semantic"]})
        self._log_return()

    def _log_return(self):
        """One agentd log line and one motion.returned for the return performance's outcome, once it is over or did not
        start."""
        r = self.last_return
        LOG.info("return performance row=%s played=%s why=%s", r["row"], ",".join(r["played"]) or "none", r["why"])
        self.lane.write("motion.returned", self.trace_id(), None,
                        {"row": r["row"], "played": list(r["played"]), "why": r["why"]})

    def _lapsed(self):
        """The return's clips that still run once it is over: the chooser's next clip replaces them."""
        self._returned = [i for i in self._returned if i in self.active]
        return [] if self._return is not None else [self.active[i] for i in self._returned]

    def motion_state(self, body):
        """A C3 motion_state: at a cycle end or the end of a clip the chooser chose, or a chain perform's step
        (_chain_state), the chooser's playhead goes where the renderer's is. The user's own play holds the chooser's
        base clips from its start to its end; her local reaction holds its chosen performs while its busy holds, and
        the playhead goes out once it is over."""
        with self._lock:
            record = self.records.get(body["behavior_id"])
            trace_id, cause = (record["behavior"]["trace_id"], record.get("dispatched")) if record is not None \
                else (self.trace_id(), None)
            freed = body["origin"] == "local" and self._local_busy and not body["busy"]
            steps = None if record is None or body["origin"] != "agent" else self._steps(record)
            # the user's play is over at the end of its clip, a busy one too: a next clip sends its own started
            over = body["origin"] == "user" and (body["phase"] == "ended"
                                                 or body["phase"] != "started" and not body["busy"])
            if over and self._user_play \
                    or record is not None and record["spec"].get("chosen") and body["phase"] in ("cycle_end", "ended") \
                    or steps is not None and body["phase"] == "started" or freed:
                self._trace_clock()
            # her own reaction and the user's play are inputs the next decisions read
            self.lane.write("motion.state", trace_id, cause,
                            {k: body[k] for k in ("origin", "phase", "clip", "behavior_id", "resting", "busy")},
                            input=body["origin"] != "agent")
            if body["origin"] == "local":
                self._local_busy = body["busy"]
                if body["busy"]:
                    self._local_at = self.clock()
                if freed:
                    self._busy.clear()
                if freed and self.chooser is not None and self._seen is not None:
                    current = self.chooser.playhead()[0]
                    refused, self._refused_local = self._refused_local, []
                    if not self._from_start([r for r in refused if r[0]["clip"] != current]):
                        self._hold_at = 0.0  # now, not at the next retry
                        self._hold(self._seen, self.clock())
                return
            if body["origin"] == "user":
                if body["phase"] == "started":
                    self._user_play, self._user_clip = True, body["clip"]
                elif over:
                    self._busy.clear()
                    self._user_play_over()
                return
            if self.chooser is not None and steps is not None:
                # a late state of a chain that ended moves nothing
                if self.active.get(self._base_id) is record and record["ended"] is None:
                    self._chain_state(record, steps, body)
                return
            if self.chooser is None or record is None or not record["spec"].get("chosen") \
                    or body["phase"] not in ("cycle_end", "ended"):
                return
            self._busy.clear()
            clip = record["spec"]["clip"]["id"]
            current, time_s, _ = self.chooser.playhead()
            if current != clip:  # the chooser has moved on from it
                return
            length = self.chooser.pack.lengths[clip]
            self.chooser.report_playhead(clip, max(1, round(time_s / length)) * length
                                         if body["phase"] == "cycle_end" else length)

    def user_play(self, playing):
        """POST /behavior/user_play: the shell asks the renderer for the user's own play (playing) or no user play is
        asked for or plays any more. Before it, each behavior that holds her body gets `behavior_cancel` / replaced and
        none takes it until the play is over."""
        with self._lock:
            if not playing:
                self._user_play_over()
                return
            self._user_play = True
            for record in list(self.active.values()):
                if _holds_body(record["behavior"]):
                    self._end(record, "replaced")
                    self._cancel(record, "replaced", "user_play")

    def _user_play_over(self):
        """The user's play gave the body back: the chooser goes on from what the base layer plays, her rest loop, and a
        row or posture it kept from her is sent again."""
        if self._user_play:
            self._user_play, self._user_clip = False, None
            self._event_key = self._posture_key = None
            if self.chooser is not None:
                self.chooser.interrupt(*self._played())

    def motion_step(self):
        """One wake of the motion clock: the chooser's frames up to now with the registry's intents at their times,
        each choice proposed, and the chooser's loop kept on the base layer and renewed. Her local reaction holds no
        more once LOCAL_BUSY_MAX passed without a local motion_state."""
        observed = self._seen is None
        if observed:
            self._seen = self.observe()
        with self._lock:
            if observed:
                self._trace_observed(self._seen, "step")
            if self.chooser is None:
                return
            now = self.clock()
            if self._local_busy and now - self._local_at >= LOCAL_BUSY_MAX:
                # the renderer drops motion states over its rate limit and on a lost connection; the host still
                # rejects a perform busy that its reaction holds her body against
                self._local_busy = False
            self._advance(now)
            if self.chooser.holds_lifted:  # an air or boss activity stands her up
                for record in [r for r in self.active.values() if r["behavior"]["type"] in SEATED
                               and not r.get("exiting")]:
                    self._end(record, "expired")
                    self._cancel(record, "expired", "motion_step")
            sit = next((r["behavior"] for r in self.active.values() if r["behavior"]["type"] in SEATED), None)
            if (sit is not None) != self._seated:
                self._seated = sit is not None
                if sit is None:  # her sit hands back a standing body; a rejected one, the loop that played on
                    if self._within in self.active:  # it ended with the sit
                        self._end(self.active[self._within], "replaced")
                    self._within = None
                    self.chooser.interrupt(*self._played())
                self._input({"kind": "sit", "variant": sit.get("variant")} if sit else {"kind": "stand"}, None)
            elif sit is not None and sit.get("variant") != self._variant:
                self._input({"kind": "sit_variant", "variant": sit.get("variant")}, None)
            self._variant = sit and sit.get("variant")
            # her body's posture from the clip her base layer plays, which a choice the renderer refused is not; while
            # told she sits it stays, and the table takes the chooser's seat
            posture = self._body_posture if self._seated else self.chooser.pack.posture(self._user_clip or self._played()[0])
            # running only: a snapshot that lists a behavior the renderer rejected meanwhile would resume it; so a sent
            # sit decides once it runs, not the chooser that plays her seat from the start
            standing = (self._seated or posture == "stand") \
                and not any(r["phase"] == "running" and r["behavior"]["type"] in HELD for r in self.active.values())
            if (standing, posture) != (self._standing, self._body_posture):
                self._standing, self._body_posture = standing, posture
                self._publish_reactions()
            if self._enter and not self._seated and self.stage() not in BLOCKING:
                self._enter = False
                self._input({"kind": "event", "key": "character.enter"}, None)
            if self._return_wait is not None:
                self._return_due(self._seen, now)
            self._propose(self._seen, now)
            self._hold(self._seen, now)

    def _motion_loop(self, stop, skip):
        # The chooser's clock is the wall clock: each wake runs the frames since the last one, so a slow wake only
        # delays the choices it makes, never their times. Hidden, it waits for set_avatar's wake.
        wait = MOTION_WAKE
        while True:
            self._motion_wake.wait(wait)
            self._motion_wake.clear()
            if stop.is_set():
                return
            wait = MOTION_WAKE if self.avatar_visible() else None
            if wait is None or skip():
                with self._lock:
                    self._motion_at = None  # no frames run while Spatial is skipped or hidden
                continue
            try:
                self.motion_step()
            except Exception:
                LOG.exception("motion step failed")

    def _advance(self, now):
        """The chooser's frames up to now; each registry intent goes in before the first frame past its time."""
        self._motion_at = now if self._motion_at is None else max(self._motion_at, now - CATCH_UP)
        for _ in range(int((now - self._motion_at) / FRAME + 1e-6)):
            self._motion_at += FRAME
            while self._intents and self._intents[0][0] <= self._motion_at:
                self._input(self._intents.popleft()[1], None)
            self._take(self.chooser.tick(FRAME), None, "tick")
        while self._intents and self._intents[0][0] <= now:
            self._input(self._intents.popleft()[1], None)

    def _input(self, item, source):
        if item["kind"] == "voice":
            if item["on"] == self._voice:
                return
            self._voice = item["on"]
        self._take(self.chooser.send(item), source, item["kind"])

    def _take(self, choices, source, kind):
        if choices:
            clip, _, blend = self.chooser.playhead()
            # a tick of her own starts its own trace; the choices any other input made follow the newest input
            cause = (self.trace_id(), None) if kind == "tick" else self.lane.newest or (self.trace_id(), None)
            self._chosen += [(c, source, kind, blend if c["clip"] == clip else None, cause) for c in choices]

    def _propose(self, s, now):
        chosen, self._chosen = self._chosen, []
        for choice, source, kind, blend, cause in chosen:
            self._choose(choice, source, kind, blend, s, now, cause)

    def _choose(self, choice, source, kind, blend, s, now, cause):
        """One choice as a perform through admit. A clause's gesture and the speech gestures go on the overlay, and so
        does the chain after one; every other clip on the base layer. A refused one leaves the chooser's playhead on
        what the base layer plays. A chain the chooser starts on the base layer goes out as one chain perform when the
        renderer plays them (_chains): its steps go out with it, and a choice past its end waits for the renderer's.
        cause: (trace_id, causation_id) of its motion.chosen."""
        clip, why = choice["clip"], choice["why"]
        chosen = {"clip": clip, "why": why, "t_s": choice["t_s"], "cause": cause}
        if self._seated:
            self._choose_within(clip, why, source, blend, s, now, chosen)
            return
        if why.startswith(SEAT_MOVES):  # chosen before the chooser heard she stood: only a sit plays these
            self._trace_chosen(chosen, None, None)
            return
        ret = self._return
        if ret is not None and ret["clip"] is not None and clip not in self.chooser.pack.chain(ret["clip"]):
            if self._return_next():
                self._trace_chosen(chosen, None, None)
                return  # the chooser left the step's clip: the next step's clips play instead of this one
            self._return_over()
            ret = None
        elif ret is not None and ret["clip"] is None and not why.startswith(("base before ", "toward ")):
            ret["clip"] = clip
        if kind == "clause" and why.startswith("base before "):
            self._staged = why.removeprefix("base before ")  # the overlay needs no base to start from
            self._trace_chosen(chosen, None, None)
            return
        overlay = kind == "clause" or why in GESTURES or clip == self._staged \
            or self._overlay is not None and why in tuple(prefix + self._overlay for prefix in CHAINED)
        base = self.active.get(self._base_id)
        steps = self._steps(base)
        if not overlay:
            self._overlay = None
            if steps is not None and clip in steps[1:] and why.startswith(CHAINED):
                self._chain_step(base, steps, clip)
                self._trace_chosen(chosen, "base", base["behavior"]["behavior_id"])
                return  # a step the chain perform plays
            if steps is not None and base.get("ending"):
                if self._waiting is None or self._waiting[0] != base["behavior"]["behavior_id"]:
                    self._waiting = (base["behavior"]["behavior_id"], [])
                self._waiting[1].append((choice, source, kind, blend, cause))
                self._trace_chosen(chosen, None, None)
                return  # it goes out once the renderer has played the chain to its end
            if steps is None and base is not None and base["spec"]["clip"]["id"] == clip:
                self._trace_chosen(chosen, "base", base["behavior"]["behavior_id"])
                return  # back on what the base layer plays
        spec = self._chosen_spec(clip, "overlay" if overlay else "base",
                                 "user" if ret is not None else source or self._source(why), why, blend)
        chain = None if overlay or ret is not None or why.startswith(CHAINED) or not self._chains() \
            else self._chain_clip(clip)
        if chain is not None:
            self._chain_spec(spec, chain)
        restart = chain is not None and steps is not None and steps[0] == clip
        if ret is not None:
            spec["priority"] = RETURN_PRIORITY
        left = self._return_left(base) if not overlay and why.startswith("exit of ") else 0.0
        if left > 0:  # the renderer plays the return's clip out first, and the chooser's clock waits with it
            spec.update(start="after_exit", lifetime=spec["lifetime"] + left)
        if self._user_play and not overlay:
            admitted, refused = False, "user_play"
            self._trace_chosen(chosen, "base", None, spec, refused)
        elif restart:  # the same clip object would renew the one that plays: that one ends once this one may start
            self._end(base, "replaced")
            admitted, refused = self.admit(spec, s, now, self._lapsed())
            if admitted:
                self._cancel(base, "replaced", "_choose")
                admitted, refused = self._send(spec, s, now, self._lapsed(), chosen)
            else:
                self._restore(base["behavior"]["behavior_id"], now)
                self._refused[refused] = self._refused.get(refused, 0) + 1
                self._trace_chosen(chosen, "base", None, spec, refused)
        else:
            admitted, refused = self._send(spec, s, now, self._lapsed(), chosen)
        if ret is not None and admitted:
            self._returned.append(next(reversed(self.active)))
            if ret["part"] not in self.last_return["played"]:
                self.last_return["played"].append(ret["part"])
            self._enter = False
        elif ret is not None:
            self.last_return["why"] = refused
            self._return_over()
        if not admitted:
            # her local reaction plays on top, the give-way plays the rest loop: the chooser goes on as if it played
            if refused == "local" and not overlay:
                self._refused_local.append((choice, source, kind, blend, cause))
            elif refused not in ("local", "fullscreen"):
                self.chooser.interrupt(*self._played())
        elif overlay:
            self._overlay, self._staged = clip, None
        else:
            self._new_base(now)
            self._base_since = self.chooser.t_s + left
            self._held = True
            if left > 0:
                self.chooser.report_playhead(clip, -left)

    def _choose_within(self, clip, why, source, blend, s, now, chosen):
        """A seated choice: her sit plays its own enter and loop, and a loop within it that the chooser leaves for that
        loop fades out; any other clip is a base perform within the sit. Before the chooser sits on the seat's loop its
        clips are the standing ones it plays out and the enter, and after the sit ended there is nothing to play within."""
        sit = next((r for r in self.active.values() if r["behavior"]["type"] in SEATED), None)
        if self._user_play:
            self._trace_chosen(chosen, "base", None, self._chosen_spec(clip, "base", source or self._source(why), why,
                                                                       blend), "user_play")
            return
        if sit is None or not self.chooser.seated:
            self._trace_chosen(chosen, None, None)
            return
        within = self.active.get(self._within)
        if why.startswith(SEAT_MOVES):
            if why.startswith("loop ") and within is not None and within["spec"].get("loop"):
                self._end(within, "expired")
                fade = round(min(max(WITHIN_FADE, blend or 0.0), c1.FADE_S[1]), 3)
                self._cancel(within, "expired", "_choose_within", mode="fade_out", fade_s=fade)
            self._trace_chosen(chosen, "base", sit["behavior"]["behavior_id"])  # the sit plays it
            return
        spec = self._chosen_spec(clip, "base", source or self._source(why), why, blend)
        spec["within"] = sit["behavior"]["behavior_id"]
        if self._send(spec, s, now, chosen=chosen)[0]:
            self._within = next(reversed(self.active))

    def _new_base(self, now):
        """The chosen perform just sent holds the base layer; a loop is kept for the next agentd until the renderer
        would drop it unrenewed."""
        self._refused_local = []
        self._base_id = next(reversed(self.active))
        record = self.active[self._base_id]
        spec = record["spec"]
        self._kept_base = {"pack": self.chooser.pack.id, "clip": spec["clip"]["id"],
                           "until_ms": min(record["behavior"]["expires_at_ms"], int((now + spec["ttl_s"]) * 1000))} \
            if spec.get("loop") else None
        self._save()

    def _return_left(self, base):
        """Seconds the return's one-shot clip on the base layer still plays on the chooser's clock; 0 for any other."""
        if base is None or base["behavior"]["behavior_id"] not in self._returned or base["spec"].get("loop"):
            return 0.0
        played = self.chooser.t_s - self._base_since
        return max(0.0, self.chooser.pack.lengths[base["spec"]["clip"]["id"]] - played)

    def _hold(self, s, now):
        """Renews the chosen base loop, or the chain perform that holds a loop, before its ttl_s runs out, and proposes
        the chooser's loop when the base layer does not play it (at the start, after another owner or the stage took the
        body), with the playhead's blend. Nothing while her local reaction or the renderer's exit from a sit holds the
        body, and no proposal while a chain perform the chooser plays or released holds the base layer or, but for a
        rest loop, while the fullscreen give-way holds."""
        if self._user_play or self._local_busy or any(r.get("exiting") for r in self.active.values()):
            return
        base = self.active.get(self._base_id)
        steps = self._steps(base)
        if steps is not None and not base.get("ending") and self.chooser.playhead()[0] not in steps:
            steps = None  # the chooser left it while its choice could not go out: its loop takes the base layer
        # a released chain perform is not renewed: at least LOOP_RENEW of its ttl_s is left for the steps after its hold
        renewed = base is not None and (base["spec"].get("loop") or steps is not None
                                        and "hold" in base["spec"]["clip"] and not base.get("ending"))
        if renewed and base["behavior"]["expires_at_ms"] <= (now + LOOP_RENEW) * 1000:
            # a return loop the chooser still plays after the return is renewed as her own
            spec = {k: v for k, v in base["spec"].items() if k != "start"}
            if self._return is None:
                spec["priority"] = 0
            if not self._waits_busy(spec, now) and self._send(spec, s, now, self._lapsed(), renews=base)[0]:
                self._new_base(now)
                if "step" in base:  # the renewal goes on in the step the renderer plays
                    self.active[self._base_id]["step"] = base["step"]
            return
        if steps is not None:
            return
        clip, _, blend = self.chooser.playhead()
        pack = self.chooser.pack
        if self._seated or now < self._hold_at or not pack.loop(clip) \
                or base is not None and base["spec"]["clip"]["id"] == clip:
            return
        if blend is None:  # the chooser has blended into it: the renderer blends as a move to it does
            blend = pack.blend_in.get(clip, pack.crossfade)
        spec = self._chosen_spec(clip, "base", self._source("hold"), "hold", blend)
        if self._waits_busy(spec, now):  # it goes out at the first step after its wait is over
            return
        if not spec.get("rest") and s["fullscreen"]:
            return  # admit refuses it until the give-way is over, at whose first step it goes out
        r = self.chooser.requested
        if r is not None and clip != r.start and clip in pack.chain(r.start) and clip not in pack.idle_bases:
            # her body left her request's loop (a reaction, the give-way, a walk): it goes on from the request's start
            self.chooser.interrupt(*self._played(), resume=True)
            return
        self._hold_at = now + HOLD_RETRY
        if not self._held:
            spec["start"] = "sync"  # after an agentd restart the renderer still plays this loop: no restart from 0
        if self._send(spec, s, now, self._lapsed())[0]:
            self._new_base(now)
            self._base_since = self.chooser.t_s
            self._held = True

    def _source(self, why):
        """A chain's next, exit or source return clip after the chosen base perform that runs keeps that perform's
        source."""
        base = self.active.get(self._base_id)
        if base is not None and why in tuple(prefix + base["spec"]["clip"]["id"] for prefix in CHAINED):
            return base["spec"]["trigger"]["source"]
        return "session" if why.startswith("session.") else "speech" if self.chooser.speaking else "tick"

    def _chosen_spec(self, clip, layer, source, why, blend):
        """A perform of a chosen clip; a base loop is a rest loop when it is one of the pack's idle bases."""
        pack = self.chooser.pack
        loop = layer == "base" and pack.loop(clip)
        spec = _spec("perform", None, source, why, 0, c1.LAYER_CHANNELS[layer], (), 0.5,
                     LOOP_TTL if loop else pack.lengths[clip] + ONE_SHOT_WAIT)
        spec.update(clip={"id": clip}, layer=layer, chosen=True)
        if loop:
            spec.update(loop=True, ttl_s=LOOP_TTL, rest=clip in pack.idle_bases)
        if blend is not None:
            spec["blend_s"] = round(min(blend, c1.BLEND_S[1]), 3)
        return spec

    def _chain_clip(self, clip):
        """The clip object of the chain perform that plays the chain the chooser starts at clip on the base layer, None
        when its clips go out one perform each. A chain whose loop the chooser holds for an activity, a session event or
        a reaction runs up to that loop, its hold, and on through the loop's exit chain; any other chain is clip's next
        chain. Every other loop of it is a timed one before the hold (the chooser ends its request on a loop after the
        hold), and a one-shot plays to its end as in the chooser. Idle variants and posture detours of the held loop and
        source returns stay the chooser's clip by clip."""
        chooser, pack = self.chooser, self.chooser.pack
        held, steps = pack.requested_loop(clip), pack.chain(clip)
        if held is not None:
            r, e = chooser.requested, pack.entries[held]
            if r is None or r.start != clip or r.stopping or r.owner[0] not in ("activity", "session", "interaction") \
                    or e.idle_variants or pack.posture(held) != "stand":
                return None
            steps = steps[:steps.index(held) + 1] + (pack.chain(e.exit) if e.exit else [])
        if not 2 <= len(steps) <= c1.CHAIN_MAX + 1 or len(set(steps)) < len(steps):
            return None
        timed = {}
        for i, c in enumerate(steps):
            rule, e = pack.rules.get(c), pack.entries.get(c)
            if rule is None or rule.return_clip:
                return None
            if c != held and rule.loop:
                if e is None or e.hold_seconds is None or held is not None and i > steps.index(held) \
                        or not round(e.hold_seconds, 3) > 0:
                    return None
                timed[c] = round(e.hold_seconds, 3)
        # the lease left after the hold's last renewal covers one more cycle of it and the clips after it
        if held is not None and sum(pack.lengths[c] for c in steps[steps.index(held):]) > LOOP_RENEW:
            return None
        chain = {"id": clip, "chain": steps[1:]}
        if held is not None:
            chain.update(hold=held, release="now" if pack.entries[held].exits_at_once else "cycle_end")
        if timed:
            chain["hold_s"] = timed
        return chain

    def _chain_spec(self, spec, chain):
        """spec, a chosen base perform, plays chain: no loop; with a hold, a ttl_s renewed as a loop's and request_end
        among its exits, else a lifetime of its steps, a timed loop's hold_s and one more cycle."""
        pack = self.chooser.pack
        for key in ("loop", "ttl_s", "rest"):
            spec.pop(key, None)
        spec["clip"] = chain
        if "hold" in chain:
            spec.update(exit=["request_end"], ttl_s=LOOP_TTL, lifetime=LOOP_TTL)
        else:
            timed = chain.get("hold_s", {})
            spec["lifetime"] = sum(pack.lengths[c] + timed.get(c, 0.0) for c in [chain["id"]] + chain["chain"]) \
                + ONE_SHOT_WAIT

    def _steps(self, record):
        """The clips a chain perform plays, its first one first; None for any other record or none."""
        clip = record and record["spec"].get("clip") or {}
        return [clip["id"]] + clip["chain"] if "chain" in clip else None

    def _chain_step(self, record, steps, clip):
        """The chooser is on the chain perform's step clip. Past the hold its request is over: request_end releases the
        hold. From there, or from the last step of a chain without a hold, her next choices wait for the chain's end."""
        hold = record["spec"]["clip"].get("hold")
        at = steps.index(clip)
        if hold is not None and at > steps.index(hold) or hold is None and at == len(steps) - 1:
            if hold is not None and not record.get("ending"):
                self._cancel(record, "exit", "_chain_step", condition="request_end")
            record["ending"] = True

    def _chain_state(self, record, steps, body):
        """A motion_state of the chain perform's step: a step the renderer started before the chooser did moves the
        chooser's playhead there, and a cycle end or a one-shot's end of the step the chooser is on as for a chosen
        clip. Never back, and never past the hold, which the chooser leaves when its request is over."""
        if body["phase"] in ("cycle_end", "ended"):
            self._busy.clear()
        clip, (current, time_s, _) = body.get("clip"), self.chooser.playhead()
        if body["phase"] == "started" and clip in steps \
                and ("step" not in record or steps.index(clip) > steps.index(record["step"][0])):
            record["step"] = (clip, self.chooser.t_s)  # the step and its start on the chooser's clock, for _played
        if clip not in steps or current not in steps:
            return
        at, on, hold = steps.index(clip), steps.index(current), record["spec"]["clip"].get("hold")
        if at < on or hold is not None and on <= steps.index(hold) < at:
            return
        pack = self.chooser.pack
        if at > on and body["phase"] == "started":
            self.chooser.report_playhead(clip, 0.0)
            self._chain_step(record, steps, clip)
        elif at == on and body["phase"] == "cycle_end":
            length = pack.lengths[clip]
            self.chooser.report_playhead(clip, max(1, round(time_s / length)) * length)
        elif at == on and body["phase"] == "ended" and not pack.loop(clip):
            self.chooser.report_playhead(clip, pack.lengths[clip])

    def _chain_over(self, record, phase):
        """The renderer ended the chain perform on the base layer. Completed: the chooser goes on as after its last
        step, and the choices that waited for the end go out from their chain's start (_from_start). Cancelled or
        expired: the chooser goes on from what the base layer plays."""
        self._trace_clock()
        waiting, self._waiting = self._waiting, None
        if phase != "completed":
            self.chooser.interrupt(*self._played())
            return
        pack, steps = self.chooser.pack, self._steps(record)
        current = self.chooser.playhead()[0]
        # the waiting choices first: one may start the chain that just ended again
        if waiting is not None and waiting[0] == record["behavior"]["behavior_id"] and self._seen is not None \
                and self._from_start(waiting[1]):
            return
        if current in steps:
            last = steps[-1]
            self.chooser.report_playhead(last, max(pack.lengths[last], record["spec"]["clip"].get("hold_s", {})
                                                   .get(last, 0.0)))

    def _from_start(self, choices):
        """choices (_choose's arguments but s and now, first chosen first) that could not go out: the first of the
        latest ones that follow each other along one chain goes out with the chooser on it from its start, as the
        renderer starts it now, so a chain start is not skipped for the clips the chooser played on to meanwhile. False
        when that chain does not reach the chooser's clip."""
        chain, at = self.chooser.pack.chain, len(choices) - 1
        while at > 0 and choices[at][0]["clip"] in chain(choices[at - 1][0]["clip"]):
            at -= 1
        if at < 0 or self.chooser.playhead()[0] not in chain(choices[at][0]["clip"]):
            return False
        choice, source, kind, blend, cause = choices[at]
        self.chooser.report_playhead(choice["clip"], 0.0)
        self._choose(choice, source, kind, blend, self._seen, self.clock(), cause)
        return True

    def _played(self):
        """The clip the base layer plays and its time on the chooser's clock, for a chain perform the step the renderer
        last reported started; the pack's overview, the renderer's default rest loop, when no chosen perform holds it."""
        base = self.active.get(self._base_id)
        if base is not None:
            clip, since = base.get("step") or (base["spec"]["clip"]["id"], self._base_since)
            return clip, self.chooser.t_s - since
        return self.chooser.pack.overview, 0.0

    def _edge_walk(self, s, now):
        """The quiet stage's one walk to the edge once typing has been off EDGE_PAUSE. Seated, holding a window
        edge, kept in place or unsupported she does not walk and is parked at once; busy, it waits."""
        edge = self._edge
        if edge is None or not edge["pending"] or self.stage() != "quiet" \
                or self._typing_off is None or now - self._typing_off < EDGE_PAUSE \
                or self.switches.get("hold_free_walks", False):
            return
        if any(r["behavior"]["type"] in SEATED + ("hold_window_edge",) for r in self.active.values()) \
                or not self._capable("short_walk", EDGE) or self._forbidden("short_walk", EDGE, False) \
                or self._unsupported.get(_unsupported_key("short_walk", EDGE), 0) > now:
            edge.update(pending=False, parked=True)
            self.parked(True)
            return
        spec = _spec("short_walk", dict(EDGE), "decision", "stage_quiet", 0, ("full_body",), ("user_drag",), 0.5,
                     60.0)
        if self._send(spec, s, now)[0]:
            edge.update(pending=False, walk=next(reversed(self.active)))

    def _slow(self):
        return QUIET_SLOW if self.stage() == "quiet" else 1.0

    def _stabilize_session(self, s, now):
        """Coalesce hook chatter into a held pose, without delaying user speech, typing, fullscreen or stops.

        A different/finished session drops the old pose immediately. Only entering another active pose waits;
        thinking/tool/compacting/subagent are one accompany pose, not four animations.
        """
        session, state = s["session"], s["state"]
        if session is not None and session.startswith('role:'):
            # Product state is authoritative, unlike noisy external hook observations.
            self._stable_session = self._pending_session = None
            return s
        family = "accompany" if state in ACCOMPANY else "attend_session" if state in ATTEND else None
        if session is None or family is None:
            self._stable_session = self._pending_session = None
            return s
        key = (session, family)
        stable = self._stable_session
        if stable is not None and stable["key"][0] != session:
            stable = self._stable_session = None
        if stable is not None and stable["key"] == key:
            self._pending_session = None
        else:
            if self._pending_session is None or self._pending_session["key"] != key:
                self._pending_session = {"key": key, "state": state, "since": now}
            pending = self._pending_session
            if now - pending["since"] >= self.session_settle and \
                    (stable is None or now - stable["since"] >= self.session_min_hold):
                stable = self._stable_session = {"key": key, "state": pending["state"], "since": now}
                self._pending_session = None
        return {**s, "state": stable["state"] if stable is not None else "idle"}

    def _track(self, s, now):
        """How long the stabilized focus session has been at work."""
        session = s["session"] if s["state"] in ACCOMPANY else None
        if session is None:
            self._work = None
        elif self._work is None or self._work["session"] != session:
            self._work = {"session": session, "since": now}
        if self._activity_run is None or self._activity_run["activity"] != s.get("activity"):
            self._activity_run = {"activity": s.get("activity"), "since": now, "sent": None, "tries": 0}

    def _posture(self, s, now):
        """The long-work sit or the rest that holds now, or None. Both take priority 1 and the full body,
        so no random tick walks or climbs while she sits."""
        if s["fullscreen"] or self._forbidden("sit", None, s["typing"]):
            return None
        if self.routine is None and self._work is not None and now - self._work["since"] >= LONG_WORK:
            if "variant" not in self._work:  # drawn once per run of work
                self._work["variant"] = sit_variant(s.get("activity"), self.rng, "still")
            variant = self._work["variant"]
            if self._unsupported.get(_unsupported_key("sit", None, variant), 0) > now:
                variant = None
            return _spec("sit", None, "session", f"session_state:{s['state']}", 1, POSTURE,
                         ("session_state", "user_drag"), 0.2, 600.0, display_session=self._work["session"],
                         variant=variant)
        if self._resting(s, now):
            rest = self.capabilities is not None and self.capabilities.get("sit/rest") is None \
                and self._unsupported.get(_unsupported_key("sit", None, "rest"), 0) <= now
            return _spec("sit", None, "user", "rest", 1, POSTURE, REST_EXITS, 0.1, 600.0,
                         variant="rest" if rest else None)
        return None

    def _resting(self, s, now):
        """No session at work or waiting, no speech or typing, no input for QUIET, and user_now's absence AWAY_REST
        old or a NIGHT hour."""
        idle, absence = s.get("idle_s"), s.get("absence")
        if s["session"] is not None and s["state"] in ACCOMPANY + ATTEND or _speech(s) or s["typing"] \
                or idle is not None and idle < QUIET:
            return False
        if absence is not None and now - absence["since"] >= AWAY_REST:
            return True
        hour = time.localtime(now).tm_hour
        return idle is not None and (hour >= NIGHT[0] or hour < NIGHT[1])

    def _take_posture(self, posture, s, now):
        """Sends a posture once per run of it, again at the next poll after a busy refusal; a long-work sit does not
        start while the user types or speaks."""
        key = posture and _key(posture)
        if key is None:
            self._posture_key = None
        elif key != self._posture_key and not s["typing"] and not s["user_speaking"]:
            self._posture_key = key
            if not self._running(key) and self._blocked.get(_target_key("sit", None), 0) <= now \
                    and self._unsupported.get(_unsupported_key("sit", None), 0) <= now \
                    and self._send(posture, s, now)[1] == "busy":
                self._posture_key = None

    def _react(self, s, now, event, posture):
        """Her body answers the user's activity once it held USER_SETTLE: one answer per run, the first in
        USER_REACTIONS the loaded character can run; a rejected one gives way to the next. Speech, a session that
        needs the user and a posture keep priority; an unreported host gets none."""
        run = self._activity_run
        answers = USER_REACTIONS.get(run["activity"], ())
        if self.capabilities is None or not answers or now - run["since"] < USER_SETTLE \
                or run["tries"] >= len(answers) or posture is not None \
                or event is not None and (event["type"], event["trigger"]["source"]) != ("accompany", "session"):
            return
        if run["sent"] is not None and (self.records.get(run["sent"]) or {}).get("outcome") != "rejected":
            return
        for kind, variant in answers:
            target = {"kind": "window", "window_id": s["window_id"], "side": None} if kind == "observe" else None
            channels, exits, intensity, lifetime = REACTION[kind]
            spec = _spec(kind, target, "user", "activity:" + run["activity"], 1, channels, exits, intensity, lifetime,
                         variant=variant)
            # one the renderer rejected busy gives way to the next without a try
            if kind == "observe" and s["window_id"] is None or kind == "sit" and s["typing"] \
                    or self._waits_busy(spec, now) \
                    or not self._capable(kind, target, variant) or self._forbidden(kind, target, s["typing"]) \
                    or self._blocked.get(_target_key(kind, target), 0) > now \
                    or any(self._unsupported.get(key, 0) > now for key in
                           (_unsupported_key(kind, target), _unsupported_key(kind, target, variant))) \
                    or any(set(channels) & set(r["behavior"]["channels"])
                           and (r.get("exiting") or r["behavior"]["priority"] > 0
                                and not (r["behavior"]["trigger"]["event"] or "").startswith("activity:"))
                           for r in self.active.values()):
                continue
            run["tries"] += 1
            if self._send(spec, s, now)[0]:
                run["sent"] = next(reversed(self.records))
            return

    def _event(self, s):
        """The highest event row that holds now, or None."""
        if s["fullscreen"]:
            return _spec("idle", None, "session", "fullscreen", 3, ("full_body",), ("focus_change",), 0.2, 600.0)
        if s["user_speaking"]:
            return _spec("listen", {"kind": "user"}, "user", "speech_start", 2, EYES, ("speech_end",), 0.4, 120.0)
        if s['session'] is not None and s['session'].startswith('role:') and \
                s['state'] in ('awaiting_input', 'awaiting_approval'):
            # Waiting for a real answer is not "thinking", even while the old worker is unwinding.
            return _spec('listen', {'kind': 'user'}, 'agent', 'session_state:' + s['state'], 1, EYES,
                         ('session_state',), .3, 300.0, display_session=s['session'])
        if s["speaking"]:
            spec = _spec("think", None, "speech", "turn_start", 2, EYES, ("speech_start", "session_state"),
                         0.4, 120.0, turn_id=s["line_id"])
            if trace := s.get("turn_trace"):
                spec.update(zip(("trace_id", "trace_turn_id", "trace_epoch"), trace))
            return spec
        if s["typing"]:
            return _spec("accompany", None, "user", "typing", 2, EYES, ("focus_change",), 0.2, 600.0)
        session, state = s["session"], s["state"]
        if session is not None and state in ATTEND:
            target = {"kind": "session", "display_session": session,
                      "window_id": s["window_id"] if session in s["related"] else None}
            return _spec("attend_session", target, "session", f"session_state:{state}", 1, EYES, ("session_state",),
                         0.5, 300.0, display_session=session)
        if session is not None and state in ACCOMPANY:
            return _spec("accompany", None, "session", f"session_state:{state}", 1, EYES, ("session_state",), 0.2,
                         600.0, display_session=session)
        return None

    def _exit(self, s):
        """A running behavior whose exit condition agentd judges holds now gets behavior_cancel / exit,
        naming the first of its conditions that holds."""
        speech = _speech(s)
        for record in list(self.active.values()):
            if record.get("exiting"):
                continue
            record["heard"] = record["heard"] or speech
            record["quiet"] = record["quiet"] or not speech
            behavior = record["behavior"]
            holds = {"speech_start": record["quiet"] and speech, "speech_end": record["heard"] and not speech,
                     "session_state": (s["session"], s["state"]) != record["session"],
                     "focus_change": s["window_id"] != record["window_id"]
                     or behavior["trigger"]["event"] == "fullscreen" and not s["fullscreen"],
                     "user_typing": s["typing"]}
            if behavior["trigger"]["event"] == "turn_start":
                holds["session_state"] = not s["speaking"] or s["line_id"] != behavior["turn_id"]
            if behavior["type"] == "sit" and behavior["trigger"]["event"] == "rest":
                # user_typing stands for any input here, or the quiet that let her rest being over
                holds.update(session_state=s["session"] is not None and s["state"] in ACCOMPANY + ATTEND,
                             user_typing=not self._resting(s, self.clock()))
            elif behavior["type"] == "sit" and behavior["trigger"]["source"] == "session" and s["state"] not in NEEDS_USER \
                    and self.clock() - record.get("running_at", record["since"]) < SIT_MIN_HOLD:
                holds["session_state"] = False
            condition = next((c for c in behavior["exit"] if holds.get(c)), None)
            if condition is not None:
                self._end(record, "exit")
                self._cancel(record, "exit", "_exit", condition=condition)

    def _renew(self, s, now, rows):
        """rows: the event row and the posture that hold now, each may be None."""
        keys = {_key(row) for row in rows if row is not None}
        for record in list(self.active.values()):
            behavior, spec = record["behavior"], record["spec"]
            if behavior["type"] not in RENEWED or behavior["expires_at_ms"] - now * 1000 > RENEW * 1000 \
                    or record.get("exiting"):
                continue
            if spec["trigger"]["source"] == "tick":
                # a routine activity lasts its own time, which the behavior's lifetime already covers
                holds = self.routine is None and not self._forbidden(behavior["type"], behavior["target"], s["typing"]) \
                    and self._blocked.get(_target_key(behavior["type"], behavior["target"]), 0) <= now
            else:
                holds = _key(spec) in keys
            if holds and not self._waits_busy(spec, now):
                self._send(spec, s, now, renews=record)  # same channels: it replaces the old one

    def _forbidden(self, kind, target, typing):
        """A type the switches or the user's typing rule out."""
        switches, on_window = self.switches, target is not None and target["kind"] == "window"
        return kind in c1.MOVING and (switches["stay_in_place"] or typing) \
            or not switches["sit_window_top"] and (kind == "climb_window_top" or kind == "sit" and on_window) \
            or not switches["hold_window_edge"] and kind == "hold_window_edge" \
            or switches.get("bust_framing", False) and kind in c1.MOVING + c1.BUST_HELD

    def _walk_bias(self):
        """The read model's hint, "normal" when it names none of WALK_BIAS."""
        bias = self.walk_bias()
        return bias if isinstance(bias, str) and bias in WALK_BIAS else "normal"

    def _engaged(self):
        """The priority-0 behavior her state is engaged in still runs: the random tick keeps it."""
        if self.state is None:
            return False
        snapshot = self.state.snapshot()
        return snapshot["engagement"] >= ENGAGED and any(
            record["behavior"]["priority"] == 0 and record["behavior"]["type"] == snapshot["activity"]
            for record in self.active.values())

    def _free(self, s, now, kind, target):
        if not self._capable(kind, target) or self._forbidden(kind, target, s["typing"]) \
                or now < self._recovery_at and set(TICKED[kind][0]) & {"full_body", "contact"} \
                or self._blocked.get(_target_key(kind, target), 0) > now \
                or self._unsupported.get(_unsupported_key(kind, target), 0) > now \
                or kind == "short_walk" and target is None and self._wander_at is not None and now < self._wander_at \
                or kind == "short_walk" and self._walk_bias() == "stay" \
                or kind in PARKED and self._edge is not None \
                or self.switches.get("hold_free_walks", False) and _relocates(kind, target) \
                or any(key[:2] == (kind, json.dumps(target, sort_keys=True)) and until > now
                       for key, until in self._busy.items()):  # whatever its trigger, which is not known yet here
            return False
        channels = set(TICKED[kind][0])
        for record in self.active.values():
            behavior = record["behavior"]
            if behavior["type"] == kind and behavior["target"] == target:
                return False
            if (behavior["priority"] > 0 or behavior['type']=='face' or record.get("exiting")) \
                    and channels & set(behavior["channels"]):
                return False  # the renderer would answer rejected / busy
        return True

    def _pick(self, s, now, source, event, prefer=None):
        """A random tick's behavior among the types allowed now; prefer: a type to keep when it still can be.
        Switching or meeting: none this round; reading: observe the focus window when it can be."""
        if s.get("activity") in ("switching", "meeting"):
            return None
        choices = self._choices(s, now, source)
        kinds = [kind for kind in TICK_TYPES if choices[kind]]
        if not kinds:
            return None
        if prefer in kinds:
            kind = prefer
        elif s.get("activity") == "reading" and "observe" in kinds:
            kind = "observe"
        elif self.state is None:
            kind = self.rng.choice(kinds)
        else:
            kind = self._weighted(kinds)
        target = self.rng.choice(choices[kind])
        channels, exits = TICKED[kind]
        if kind == "hold_window_edge":
            channels = ("full_body", f"{target['side']}_hand", "contact")
        lifetime = 600.0 if kind == "sit" else self.rng.uniform(60.0, 180.0)
        intensity = (0.4, 0.7) if self.state is None else self.state.intensity_range()
        variant = sit_variant(s.get("activity"), self.rng) if kind == "sit" else None
        if variant is not None and self._unsupported.get(_unsupported_key(kind, target, variant), 0) > now:
            variant = None
        return _spec(kind, target, source, event, 0, channels, exits, round(self.rng.uniform(*intensity), 2), lifetime,
                     variant=variant)

    def _choices(self, s, now, source):
        """Random-tick type -> the targets it may take now."""
        window_id = s["window_id"]
        on = lambda side=None: {"kind": "window", "window_id": window_id, "side": side}  # noqa: E731
        sit = source != "tick" or not s["typing"]  # the user types: a random tick starts no sit
        targets = {"idle": [None], "observe": [], "short_walk": [None], "sit": [None] if sit else [],
                   "hold_window_edge": [], "climb_window_top": []}
        if window_id is not None:
            targets["observe"].append(on())
            if sit:
                targets["sit"].append(on())
            targets["hold_window_edge"].append(on(self.rng.choice(("left", "right"))))
            targets["climb_window_top"].append(on())
        return {kind: [t for t in found if self._free(s, now, kind, t)] for kind, found in targets.items()}

    def _follow_routine(self, s, now, paused):
        """Plays her routine: the next activity once the last ran its time or its behavior ended; paused (fullscreen
        give-way or a posture) starts none."""
        sitting = any(r["behavior"]["type"] in SEATED for r in self.active.values())
        self.routine.advance(now, sitting)
        plan = self._plan
        if plan is not None:
            live = [self.active[i] for i in plan["ids"] if i in self.active and not self.active[i].get("exiting")]
            if live and self.routine.doing(now) == plan["name"]:
                return
            for record in live:  # her time for it is up or it gave way, e.g. a guard to a user who needs her
                self._end(record, "expired")
                self._cancel(record, "expired", "_follow_routine")
            self.routine.end(now, plan["name"])
            self._plan = None
        if paused or self._next_tick is not None and now < self._next_tick or now < self._recovery_at \
                or s.get("activity") in ("switching", "meeting"):
            return
        if self.state is not None:
            self.state.advance(now)
        choices = self._choices(s, now, "tick")
        picked = self.routine.choose(now, [kind for kind in TICK_TYPES if choices[kind]],
                                     {"activity": s.get("activity"), "working": self._work is not None})
        if picked is None:
            self._next_tick = now + ROUTINE_RETRY
            return
        name, act, seconds = picked
        target = self.rng.choice(choices[act.kind])
        channels, exits = TICKED[act.kind]
        if act.kind == "hold_window_edge":
            channels = ("full_body", f"{target['side']}_hand", "contact")
        intensity = (0.4, 0.7) if self.state is None else self.state.intensity_range()
        variant = act.variant
        if variant is not None and self._unsupported.get(_unsupported_key(act.kind, target, variant), 0) > now:
            variant = None
        count = self._count
        admitted, _ = self._send(_spec(act.kind, target, "tick", f"routine:{name}", 0, channels, exits,
                                       round(self.rng.uniform(*intensity), 2), seconds, variant=variant), s, now)
        self._next_tick = None if admitted else now + ROUTINE_RETRY
        self._plan = {"name": name, "ids": [f"b-{self.epoch}-{self._count}"] if self._count > count else []}

    def _weighted(self, kinds):
        """One of kinds by the state's weights, drawn with uniform: the tests' scripted RNG has no choices()."""
        weights = self.state.weights(kinds)
        point = self.rng.uniform(0, sum(weights))
        for kind, weight in zip(kinds, weights):
            point -= weight
            if point < 0:
                return kind
        return kinds[-1]

    def _focus_walk(self, s, now):
        """A focus that moved to another window and stayed FOCUS_SETTLE draws one walk toward it, at the
        first poll where it may be sent."""
        window_id = s["window_id"]
        if self._focus is None or self._focus["window_id"] != window_id:
            self._focus = {"window_id": window_id, "since": now, "moved": None}
        run = self._focus
        if window_id is None or now - run["since"] < FOCUS_SETTLE:
            return
        if run["moved"] is None:  # the first window that stays is where she starts, not a move
            run["moved"] = self._settled is not None and window_id != self._settled
            self._settled = window_id
        target = {"kind": "window", "window_id": window_id, "side": None}
        if not run["moved"] or s["fullscreen"] or s.get("activity") in STILL \
                or self._walked_at is not None and now - self._walked_at < FOCUS_WALK_GAP \
                or not self._free(s, now, "short_walk", target):
            return
        run["moved"] = False
        if self.rng.random() < self.interaction.focus_walk_probability:
            channels, exits = TICKED["short_walk"]
            self._send(_spec("short_walk", target, "user", "focus_change", 0, channels, exits,
                             round(self.rng.uniform(0.4, 0.7), 2), self.rng.uniform(60.0, 180.0)), s, now)

    def _running(self, key):
        return any(_key(record["spec"]) == key for record in self.active.values())

    def _waits_busy(self, spec, now):
        """The renderer rejected a proposal with spec's key busy, and neither has her body come free since nor BUSY_FOR
        passed."""
        return self._busy.get(_key(spec), 0) > now

    def _send(self, spec, s, now, lapsed=(), chosen=None, renews=None):
        """Sends spec once admit lets it; a refused one is dropped, counted in diag(), logged and traced, and cancels
        nothing. chosen: the chooser's choice it performs, traced as motion.chosen before what became of it; renews:
        the record of the behavior it renews. Returns admit's answer."""
        admitted, reason = self.admit(spec, s, now, lapsed)
        if not admitted:
            self._refused[reason] = self._refused.get(reason, 0) + 1
            LOG.debug("behavior %s from %s refused: %s", spec["type"], spec["trigger"]["source"], reason)
            if chosen is not None:
                self._trace_chosen(chosen, spec["layer"], None, spec, reason)
            elif "trace_turn_id" not in spec:
                self._trace_refused(spec, reason, *self._cause(spec, renews))
            return admitted, reason
        trace_id, cause = (chosen["cause"][0], None) if chosen is not None else self._cause(spec, renews)
        trace_epoch = spec.get("trace_epoch") or self.trace_epoch()
        self._count += 1
        behavior_id = spec.get("behavior_id") or f"b-{self.epoch}-{self._count}"
        # a behavior that ends on user_typing gives way to the next one while the user types (fixture 07).
        gone = [r for r in self.active.values() if c1.contends(r["behavior"], spec) and not r.get("exiting")
                and (r["behavior"]["priority"] <= spec["priority"] or r in lapsed)
                and (set(r["behavior"]["channels"]) & set(spec["channels"])
                     or s["typing"] and "user_typing" in r["behavior"]["exit"])]
        # replaces names one: the renewed one when this is a renewal, else her sit on the same target (the renderer
        # switches its variant without standing her up), else the latest; each other one is cancelled.
        # The renderer rejects a replacement of a higher priority as busy, so a lapsed higher one is cancelled.
        lower = [r for r in gone if r["behavior"]["priority"] <= spec["priority"]]
        seat = next((r for r in lower if spec["type"] == r["behavior"]["type"] == "sit"
                     and r["behavior"]["target"] == spec["target"]), None)
        named = next((r for r in lower if _key(r["spec"]) == _key(spec)), seat or (lower[-1] if lower else None))
        renewal = spec["type"] == "sit" and named is not None and named["spec"] == spec
        # her state counts what Spatial does, not each clip the chooser plays
        state_id = None if spec.get("chosen") else named["state_id"] if renewal else behavior_id
        if renewal:
            named["state_id"] = None  # replacement receipts must not end the renewed sit's state
        intensity = min(spec["intensity"], c1.TYPING_MAX) if s["typing"] else spec["intensity"]
        behavior = {"behavior_id": behavior_id, "type": spec["type"], "target": spec["target"],
                    "trigger": dict(spec["trigger"]), "display_session": spec["display_session"],
                    "turn_id": spec["turn_id"], "turn_generation": self.generation(), "priority": spec["priority"],
                    "expires_at_ms": spec["expires_at_ms"] if "expires_at_ms" in spec
                    else int((now + spec["lifetime"]) * 1000), "intensity": intensity,
                    "channels": list(spec["channels"]), "exit": list(spec["exit"]),
                    "replaces": named and named["behavior"]["behavior_id"], "trace_id": trace_id}
        if "variant" in spec:  # a renewal sends its spec again, so the variant stays
            behavior["variant"] = spec["variant"]
        if 'facing_yaw' in spec:
            behavior.update(facing_yaw=spec['facing_yaw'],decision_reason=spec['decision_reason'])
        behavior.update({key: spec[key] for key in c1.PAYLOADS + c1.PLAY_FIELDS if key in spec})
        for record in gone:
            if record is not named:
                self._cancel(record, "replaced", "_send")
            self._end(record, "replaced")
        seq = self.publish("behavior", behavior)
        if self.state is not None and not spec.get("chosen"):
            if renewal:
                self.state.advance(now)
            else:
                self.state.on_event("behavior_sent", behavior_id=behavior_id, type=spec["type"], priority=spec["priority"])
        if spec["type"] == "short_walk":  # never renewed, so each one sent is a new walk
            scale = WALK_BIAS[self._walk_bias()] if spec["target"] is None else 1.0
            if self.state is not None:
                scale *= self.state.walk_scale()  # on the gap walk_bias set
            self._wander_at = now + self.rng.uniform(*WANDER) * scale * self.interaction.wander_scale * self._slow()
            self._walked_at = now
        # what _exit compares with: speech seen on or off since it started, its own session and state, the focus window
        record = {"behavior": {"seq": seq, **behavior}, "spec": spec, "since": now, "phase": None, "outcome": None,
                  "ended": None, "state_id": state_id, "heard": _speech(s), "quiet": not _speech(s),
                  "character": self.capability_character, "trace_epoch": trace_epoch,
                  "window_id": s["window_id"],
                  "session": (spec["display_session"], (spec["trigger"]["event"] or "").removeprefix("session_state:"))}
        if renewal and "running_at" in named:  # a renewed sit is still the same sit down
            record["running_at"] = named["running_at"]
        self.active[behavior_id] = self.records[behavior_id] = record
        while len(self.records) > KEPT + len(self.active):  # the one that ended first goes
            del self.records[next(i for i in self.records if i not in self.active)]
        if chosen is not None:
            cause = self._trace_chosen(chosen, spec["layer"], behavior_id)
        if "trace_turn_id" not in spec:  # a turn's own trace takes only the turn's steps and its receipts
            renewed = renews if renews is not None else named if renewal else None
            record["dispatched"] = self.lane.write("behavior.dispatched", trace_id, cause, {
                "behavior_id": behavior_id, "behavior_type": spec["type"],
                **({"renews": renewed["behavior"]["behavior_id"]} if renewed is not None else {})})
        return True, None

    def _cancel(self, record, reason, source, **fields):
        """behavior_cancel of record's behavior, traced as behavior.cancelled; source: the method that cancels it."""
        behavior = record["behavior"]
        self.publish("behavior_cancel", {"behavior_id": behavior["behavior_id"], "reason": reason, **fields,
                                         "turn_generation": self.generation()})
        if "trace_turn_id" not in record["spec"]:
            self.lane.write("behavior.cancelled", behavior["trace_id"], record.get("dispatched"), {
                "behavior_id": behavior["behavior_id"], "behavior_type": behavior["type"], "reason": reason,
                **({"condition": fields["condition"]} if "condition" in fields else {}), "source": source})

    def _cause(self, spec, renews=None):
        """(trace_id, causation_id) of a proposal's events: a renewal goes on in the trace of what it renews and a
        proposal with a trace in that one; one of her own schedule starts its own; any other follows the newest
        input."""
        if renews is not None:
            return renews["behavior"]["trace_id"], renews.get("dispatched")
        if spec.get("trace_id"):
            return spec["trace_id"], None
        if _autonomous(spec):
            return self.trace_id(), None
        return self.lane.newest or (self.trace_id(), None)

    def _trace_chosen(self, chosen, layer, behavior_id, spec=None, refused=None):
        """motion.chosen of one of the chooser's choices: layer None when it proposed no perform, behavior_id the
        behavior that plays it or None; a perform refused for it then writes behavior.refused. Its event_id."""
        trace_id, cause = chosen["cause"]
        event_id = self.lane.write("motion.chosen", trace_id, cause, {
            "clip": chosen["clip"], "why": chosen["why"], "layer": layer, "behavior_id": behavior_id,
            "t_s": chosen["t_s"]})
        if refused is not None:
            self._trace_refused(spec, refused, trace_id, event_id)
        return event_id

    def _trace_input(self, kind, attrs):
        """One of the motion lane's inputs a replay rebuilds Spatial from, in a trace of its own; none before begin(),
        whose spatial.began carries what holds then."""
        if self._began:
            self.lane.write(kind, self.trace_id(), None, attrs)

    def _trace_chooser(self, kept):
        """Under the lock: motion.chooser of the current chooser; kept: the base loop keep() made its playhead."""
        chooser = self.chooser
        self._trace_input("motion.chooser", {
            "pack": chooser and chooser.pack.id, "seeds": chooser and dict(chooser.seeds),
            "kept": kept and {"clip": kept["clip"], "until_ms": kept["until_ms"]}})

    def _trace_clock(self):
        """Under the lock, before an input reads the chooser's playhead outside a motion step: motion.clock with the
        frames the motion clock has run, which depend on when its thread woke."""
        if self.chooser is not None:
            self._trace_input("motion.clock", {"frames": round(self.chooser.t_s / FRAME)})

    def _trace_observed(self, s, by):
        """Under the lock: situation.observed when what observe() says changed; by names the call that read it. No
        text: idle_s only as active or quiet (QUIET), the turn's trace only as whether there is one."""
        if not self._began:
            return
        idle, absence = s.get("idle_s"), s.get("absence")
        observed = {"fullscreen": bool(s["fullscreen"]), "user_speaking": bool(s["user_speaking"]),
                    "speaking": bool(s["speaking"]), "voicing": bool(s["voicing"]), "typing": bool(s["typing"]),
                    "line_id": s["line_id"], "absence_since": absence and absence["since"], "session": s["session"],
                    "state": s["state"], "related": list(s["related"]), "window_id": s["window_id"],
                    "activity": s.get("activity"),
                    "idle": None if idle is None else "quiet" if idle >= QUIET else "active",
                    "turn_traced": bool(s.get("turn_trace"))}
        if observed != self._observed:
            self._observed = observed
            self._trace_input("situation.observed", {"by": by, **observed})

    def _trace_refused(self, spec, reason, trace_id, cause):
        self.lane.write("behavior.refused", trace_id, cause, {
            "behavior_type": spec["type"], "trigger_source": spec["trigger"]["source"],
            "trigger_event": spec["trigger"]["event"], "priority": spec["priority"],
            "channels": list(spec["channels"]), "reason": reason})

    def _end(self, record, why):
        """agentd stops counting it as running: expired, replaced, switch_off, exit, fullscreen, covered or
        character_switch."""
        record["ended"] = why
        self.active.pop(record["behavior"]["behavior_id"], None)
        self.records.move_to_end(record["behavior"]["behavior_id"])
        self._rows.discard(record["behavior"]["behavior_id"])
