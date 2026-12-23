"""Spatial behaviors: the sustained activities the Director (character/director.py) and the motion chooser propose, sent
as `event: behavior` once admit lets them under the behavior switches; the avatar host's receipts end them."""
from collections import OrderedDict, deque
import json
import logging
import math
import random
import threading
import time

import c1
from fsutil import atomic_write_json, read_json
from character.director import ONE_SHOT_WAIT, SEATED, Director, _asked, _key, _needs_user, _spec, _speech
from character.interactions import PRESETS
from character.routine import QUIET
from infra import plugins
from infra.loop_failures import LoopFailures
from traces.motion_lane import MotionLane
from traces.trace_store import new_trace_id
from motion.chooser import CHAINED_STEPS, REGION_KEYS
from observation.body_state import BodyState
from observation.session_focus import ACCOMPANY, ATTEND
from observation.window_scene import WindowScene

LOG = logging.getLogger(__name__)
POLL = 1.0  # seconds between checks for an event
# refusals that would refuse the same clip again later: the chooser moves on past a choice refused so (interrupt)
# rather than undoing it, which would draw it again
LASTING = ("unsupported", "switch_off")
EXIT_WAIT = 10.0  # seconds an expired floor sit holds her body without the renderer's terminal receipt
LOCAL_BUSY_MAX = 15.0  # seconds the user's play asked for holds her body with nothing of the renderer's behind it
RETURN_WAIT = 5.0  # seconds a return waits for the chooser to be ready before it is over with not_ready
RETURN_PARTS = ("face", "welcome", "report")  # a return's parts in the order it sends them, which played keeps
# seconds at most, without a body_state, a proposal refused busy waits for a sign her body came free and her local
# reaction holds the chosen performs after its last busy motion_state
BUSY_FOR = 10.0
# seconds no window may cover her before her give-way to a covering window ends, as a cover she walked away from tends
# to come back within seconds; two give-ways then start at least GIVE_WAY_CLEAR + POLL, ten seconds, apart
GIVE_WAY_CLEAR = 9.0
TAKEN = ("drag", "user", "local", "pose")  # body_state holders that keep every body behavior of agentd's off her body
# body_state holders of a seat; with no seated behavior of agentd's running, the renderer seated her itself (a drop)
SEATS = ("seat", "window_seat")
KEPT = 64  # behaviors that ended, latest last, whose state a receipt can still find, besides every one that runs
CLIPS_OPEN = 32  # started clips clip_played waits on the end of
ASKED_WAIT_MAX = 60  # seconds an asked offer waits, past its own lifetime, for a walk or a clip over her seat to end
STAY_WITHIN = 0.5  # metres to each side a motion may take her while stay_in_place holds
DEFAULT_SWITCHES = {"stay_in_place": False, "sit_window_top": True, "hold_window_edge": True}
# receipt phase -> what agentd records once a behavior ends with it
OUTCOMES = {"completed": "done", "cancelled": "interrupted", "rejected": "rejected", "blocked": "blocked",
            "expired": "expired"}
SEAT_COVERED = "covered"  # behavior_cancel reason of a window seat or a walk a window covers
BODY = ("full_body", "contact")  # what the quiet stage and a held posture keep from task and speech behaviors
TASK = ("session", "agent", "decision")  # trigger sources of task behaviors
SPOKEN = ("speech", "agent")  # trigger sources of behaviors her speech drives
HELD = SEATED + ("hold_window_edge", "short_walk")  # postures her speech does not break
IN_PLACE = ("face", "idle", "think", "listen", "accompany")  # body types the renderer plays without holding her body
DANCE_CLIP = "imported_vmd_"  # clip name prefix of an imported MMD dance (characters/agentic_complex_build/import_vmd.py)
# stages on which nothing of hers shows what arrives: a terminal is consumed, a return plays nothing, her entrance waits
BLOCKING = ("offstage",)
# stages that consume a terminal arriving on them: on quiet she shows it as it arrives only as far as admit lets task
# behaviors on her (her head), and never later
CONSUMING = BLOCKING + ("quiet",)
# admit reasons that hold the chooser's clips back before they are proposed: no refusal, the chooser undoes the pick;
# its tick draws none of her own while they hold (_gate)
GATED = ("stage", "speech")
FRAME = 1 / 60  # seconds per frame of the motion chooser
MOTION_WAKE = 0.1  # seconds between the motion clock's wakes; the frames since the last wake run as one batch
CATCH_UP = 2.0  # seconds of frames a late wake still runs; the chooser skips the rest of a longer stall
LOOP_TTL = 30.0  # ttl_s of a chosen base loop
REST_TTL = 120.0  # ttl_s of a chosen base rest loop, C1's longest
LOOP_RENEW = 10.0  # seconds before its ttl_s a chosen base loop that still holds is renewed
HOLD_RETRY = 1.0  # seconds before the chooser's loop that does not run is proposed again
# C1 snapshot `reactions` trigger -> the pack event whose pool the renderer draws from
REACTION_EVENTS = {"click": "click.single", "pat": "pat.head", "pinch": "pinch.cheek", "drag_lift": "drag.lift",
                   "attention_left": "look.left", "attention_right": "look.right", "present": "present.snap",
                   "hover": "user.hover", "click_repeat": "click.repeat", "pinch_annoyed": "pinch.annoyed",
                   "drop": "drag.land"}
REGION_TRIGGERS = {"click_head": "head_top", "click_cheek": "cheek_l", "click_hand": "hand_l"}  # -> chooser region
BASE_REACTIONS = ("drag_lift", "drop")  # reactions on the base layer while she sits, walks or holds an edge too
# the least fade_s of a loop within a sit that the chooser leaves for the sit's own loop: HostSeat's offLoopReturnBlend
WITHIN_FADE = 0.8
RETURN_PRIORITY = 1  # the return performance's clips: above the chooser's own, so an idle tier does not cut them


def _chained(choice, after=None):
    """A chooser choice its chain plays after another clip, the clip `after` when given."""
    return choice["kind"] == "chain" and choice["step"] in CHAINED_STEPS and after in (None, choice["after"])


def _waits(spec):
    """A proposal that can start after the exit of what it replaces: the chooser's own perform of one clip, its successor
    at the modelled end of a one-shot. Neither renderer honours start on a motion perform; a chain perform starts now."""
    return spec["type"] == "perform" and bool(spec.get("chosen")) and "clip" in spec and "chain" not in spec["clip"] \
        and spec.get("start", "now") in ("now", "after_exit")


def _asked_walk(spec):
    """avatar_move's walk on a turn the user began."""
    return spec["type"] == "short_walk" and bool(spec.get("asked"))


def _autonomous(spec):
    """Her own schedule: a routine activity, a blocked one's retarget or a focus walk."""
    return spec["trigger"]["source"] in ("tick", "receipt") or spec["trigger"]["event"] == "focus_change"


def _own_side(screen_right, facing_yaw):
    """Her own side a screen side is on, as the renderers' hc_touch_own_side: facing_yaw in degrees, 0 facing the camera,
    +90 facing screen right."""
    return "left" if (math.cos(math.radians(facing_yaw)) >= 0) == screen_right else "right"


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


def _reactions(chooser, standing, posture):
    """C1 snapshot `reactions`: each trigger the chooser's pack has a pool for -> its clips, weights and layer; a clip
    that starts a pack chain plays it, a clip in it for its pack hold_seconds, and on a trigger with an end its first
    loop is held instead. A region trigger draws from the first of its region's pools the pack has; with the pack's
    lift roles the pick-up is their chain and the drop plays nothing more; with land_start too, the pick-up stops at its
    held loop and the drop plays land_start's chain, which the renderer starts in place of the pick-up's list.
    Hover's pool is standing, so it plays only while she stands. Standing, every row is on the base layer: the game's
    clips are whole-body, and on the overlay their spine keeps the lean that offsets their own pelvis; the renderer still
    plays a click's or a head pat's row over her upper body while the base clip plays on under it. posture: her body's,
    which closes the standing clips when it is not stand, except the lift's and the drop's."""
    pack, pools = chooser.pack, {}
    pool = lambda event: chooser.pool(event, posture)  # noqa: E731
    for trigger, event in REACTION_EVENTS.items():
        # A drag lifts her out of any posture at once, so the lift and the drop are drawn as she stood.
        pools[trigger] = chooser.pool(event, "stand") if trigger in BASE_REACTIONS else \
            pool(event) if standing or trigger != "hover" else []
    for trigger, region in REGION_TRIGGERS.items():
        pools[trigger] = next((rows for rows in map(pool, REGION_KEYS[region]) if rows), [])
    ends, land = {}, None
    if pack.lift is not None:
        pools["drag_lift"] = [(pack.lift[0], 1)] if chooser.open(pack.lift[0], "stand") else []
        pools["drop"], ends["drag_lift"] = [], pack.lift[1]
        if pack.land is not None and chooser.open(pack.land, "stand"):
            pools["drop"], land = [(pack.land, 1)], pack.land
    table = {}
    for trigger, pool in pools.items():
        layer = "base" if standing or trigger in BASE_REACTIONS else "overlay"
        for clip, weight in pool:
            entry = {"clip": clip, "weight": weight, "layer": layer}
            chain, hold, timed = pack.reaction_chain(clip, trigger in c1.HOLD_TRIGGERS, ends.get(trigger))
            if trigger == "drag_lift" and land is not None and hold is not None:
                chain = chain[:chain.index(hold) + 1] if hold in chain else []
                timed = {c: t for c, t in timed.items() if c in chain}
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
    """The terminal occurrences a stage in CONSUMING kept from being shown (C1 snapshot `consumed`), the newest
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
            if self.stage() not in CONSUMING:
                return False
            self._ids.append(occurrence_id)
            return True

    def ids(self):
        with self._lock:
            return list(self._ids)


class Spatial:
    def __init__(self, observe, publish, generation, epoch, clock=time.time, rng=None, trace_id=new_trace_id,
                 state=None, interaction=PRESETS["balanced"], trace_epoch=lambda: None, routine=None,
                 stage=lambda: "normal", lane=None, monotonic=time.monotonic):
        """observe() -> {fullscreen, user_speaking, speaking, voicing, line_id, typing, absence, session, state,
        needs_user, related, window_id, activity, idle_s, face_user}: the gate flags, whether the mouth generates or
        speaks (and its line), whether the relay has audio in flight, user_now's typing and absence ({id, since} or None;
        may be absent), the session her body follows, the state it shows and whether it needs the user (the registry's
        session_focus), the ActivityContext related_session_ids, the focus window id (or None, also when blacklisted),
        the ActivityContext activity (may be absent), the seconds since the last key or mouse input (absent or None when
        unknown) and FacingDecisions' face toward the user that is due (absent or None for none), which the Director
        sends at the levels it lets a face go out.
        publish(event, data) -> seq; generation() -> the current turn_generation; epoch names the behavior ids.
        routine: her Routine, which picks the random tick's behavior and how long it lasts; None gives her one that
        draws from rng.
        state: her CharacterState, told what she does and weighing the random tick; None leaves it out.
        stage() -> user_now's stage: offstage, quiet, normal or engaged.
        lane: the MotionLane her proposals, the chooser's choices and the renderer's motion_state go to.
        monotonic: the clock of window_scene's timers.
        The Director makes her body decisions from rng, routine, state and interaction, an InteractionPreset."""
        self.observe, self.publish, self.generation, self.epoch = observe, publish, generation, epoch
        self.lane = lane or MotionLane()
        self.stage = stage
        self._refused = {}  # admit reason -> how many proposals it refused
        self._stage_revision = 0  # C1 snapshot stage.revision: stage.* events seen, over restarts once kept
        self._kept = None  # the state-dir file keep() names; None keeps nothing over a restart
        self._kept_base = None  # {pack, clip, until_ms}: the base loop the renderer plays until until_ms, or None
        self._unsaved = False  # the last write of the kept file failed: the next base rewrites it, changed or not
        self.clock, self.trace_id = clock, trace_id
        self.director = Director(self, rng or random.Random(), routine, state, interaction)
        self.trace_epoch = trace_epoch
        self.switches = dict(DEFAULT_SWITCHES)
        self.active = OrderedDict()  # behavior_id -> record of a behavior that still runs, oldest first
        self.records = OrderedDict()  # behavior_id -> {behavior, spec, since, phase, outcome, ended}
        self.capabilities = None  # loaded host report; None before the first one: every behavior counts as capable
        self.capability_character = None
        self.last_receipt = None
        self._count = 0
        # _unsupported_key the renderer does not run for the character loaded now -> clock time it answered so
        self._unsupported = {}
        # _key of a proposal refused busy -> what it waits for (_busy_wait); busy_on reads it
        self._busy = {}
        # signs that her body came free: a terminal receipt, the end of the user's play or of her local reaction, a
        # chosen clip's cycle end or end
        self._frees = 0
        self.body_state = BodyState()  # the renderer's latest body_state
        self.consumed = Consumed(lambda: self.stage())
        self.chooser = None  # the current character's MotionChooser; None chooses no clips
        self._motion_at = None  # clock time the chooser's frames have reached; None starts them at the next step
        # (clock time, chooser input) of the registry's intents, the quiet stage's and the Director's activity, in order
        self._intents = deque()
        # the newest registry intent that came while she was hidden, until _advance queues it in place of older ones
        self._hidden_intent = deque(maxlen=1)
        self._chosen = []  # (choice, source, input kind, blend_s) the chooser made and Spatial has not proposed
        self._base_id = None  # behavior id of the chosen perform on the base layer
        self._base_since = 0.0  # the chooser's t_s when that perform started
        self._overlay = None  # clip of the chosen overlay perform, while the chooser still plays it
        self._staged = None  # a clause's gesture the chooser staged behind its start family's base
        self._hold_at = 0.0  # clock time the chooser's loop that does not run may be proposed again
        self._held = False  # whether the current chooser has had a base loop sent
        self._user_play = False  # the user's own play or pose scene holds the base layer: no base clip goes out
        self._user_play_since = None  # clock time user_play(True) was asked for; bounds release_stale_hold
        self._user_clip = None  # the clip the user's play last started, which her body's posture follows; None for none
        # the action ids of the card table's own performs while its seat holds her body (table); None while it does not
        self._table = None
        self._local_busy = False  # the renderer's local reaction chain holds her body: no chosen perform goes out
        self._local_at = 0.0  # clock time of her local reaction's last busy motion_state
        self._covered_at = -math.inf  # clock time of the last poll a window covered her at (_covered)
        # a chain perform got rejected / unsupported: one perform per clip until a report, a lost renderer or cancel_all
        self._chains_off = False
        # (behavior id of the chain perform, [_choose's arguments but s and now]) of the choices that wait for that chain
        # to end, first chosen first
        self._waiting = None
        self._refused_local = []  # _choose's arguments but s and now of the base choices her local reaction refused
        self.asked_acting = lambda: False  # Performer.acting: an act the user asked for is being made
        self._deferred = []  # offers that wait, in the order they go out: (spec, since, the seat she leaves first, until ms)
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
        self._return_played = None  # perform_return's played, which the receipts of the last return's parts call
        self._began = False  # begin() has run: from then on the lane gets Spatial's inputs
        self._observed = None  # the observe() fields the last situation.observed wrote
        self._clips = {}  # (origin, behavior_id, clip) -> clock time of its started motion_state, until it ends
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
        """run() polls now instead of at the end of its POLL wait, and the motion clock steps now; safe to call under
        any lock."""
        self._wake.set()
        self._motion_wake.set()

    def begin(self):
        """spatial.began and the inputs that hold now."""
        with self._lock:
            self._began, self._observed = True, None
            self._trace_input("spatial.began", {
                "epoch": self.epoch, "preset": self.director.interaction.name,
                "stage": self.stage()})
            self._trace_chooser(None if self._held else self._kept_base)
            self._trace_input("behavior.switches", {"switches": dict(self.switches)})
            if self.capabilities is not None:
                self._trace_input("behavior.capabilities", {"character": self.capability_character,
                                                            "capabilities": dict(self.capabilities)})

    def window_climb(self, target):
        """WindowScene's climb hint for the Director."""
        with self._lock:
            self.director.window_climb(target, self.clock())

    def window_context(self):
        """What window_scene's decisions read: user_now's typing as the last observe() saw it, and the switches."""
        with self._lock:
            seen, switches = self._seen or {}, self.switches
            return {"typing": bool(seen.get("typing")), "stay": switches["stay_in_place"],
                    "bust": switches.get("bust_framing", False), "reduce_motion": switches.get("reduce_motion", False), "push": switches.get("window_push", False)}

    def trace_window(self, attrs):
        """window.decided: what window_scene decided, at each change of its why but her peek's repeated turns."""
        with self._lock:
            if self._began:
                self.lane.write("window.decided", self.trace_id(), None, attrs)

    def end_window_seat(self):
        """A window covers her where she sits on or climbs a window: that behavior gets behavior_cancel."""
        self._end_covered(lambda b: b["type"] in SEATED and (b["target"] or {}).get("kind") == "window",
                          "end_window_seat")

    def end_walk_for_cover(self):
        """A window she walked behind covers too much of her, or all of her: her short_walk gets behavior_cancel, as the
        renderer starts no give-way while she walks."""
        self._end_covered(lambda b: b["type"] == "short_walk", "end_walk_for_cover")

    def _end_covered(self, covered, source):
        """Each running behavior covered(behavior) names, but one exiting, gets behavior_cancel / SEAT_COVERED."""
        with self._lock:
            for record in list(self.active.values()):
                if covered(record["behavior"]) and not record.get("exiting"):
                    self.cancel(record, SEAT_COVERED, source)

    def poll(self):
        s = self._seen = self.observe()
        facts = self.director.facts and self.director.facts()  # outside the lock: it reads the registry and stores
        with self._lock:
            self._trace_observed(s, "poll")
            now = self.clock()
            if self.chooser is not None and s["voicing"] != self._voice:
                # the relay's estimate ends a voice without any receipt, so its end is also read here
                self._motion({"kind": "voice", "on": s["voicing"]})
            for record in list(self.active.values()):
                expired = record["behavior"]["expires_at_ms"] <= now * 1000
                # a one-shot played out at its length from the start the renderer reported, and a poll passed for its
                # completed receipt
                played = record["length"] is not None \
                    and now >= record.get("running_at", math.inf) + record["length"] + POLL
                if (expired or played) and not record.get("exiting"):
                    if _waits_for_exit(record["behavior"]) and record["phase"] is not None:
                        # it holds her body until the renderer's terminal receipt, or EXIT_WAIT without one
                        record["exiting"], record["exiting_at"] = True, now
                    else:
                        if not expired:  # its completed receipt did not come
                            self._cancel(record, "expired", "poll")
                        self._end(record, "expired")
                        # its receipt comes after it ended here, so the chooser hears its end now
                        if record["behavior"]["behavior_id"] == self._base_id and self.chooser is not None \
                                and self._steps(record) is not None:
                            self._chain_over(record, "expired")
                elif record.get("exiting") and now - record["exiting_at"] >= EXIT_WAIT:
                    self._end(record, "expired")
            self._flush_deferred(s, now)
            if self._covered():
                self._covered_at = now
            self.director.poll(s, now, facts)
            self._exit(s)

    def _flush_deferred(self, s, now):
        """Under the lock: the offers deferred go out in their order, each once no committed record holds it off and she
        stands from the seat she leaves for it, its lifetime counted from now; one that waited too long or whose turn is
        over is rejected (_reject_deferred) as soon as that comes, one whose fits() says its path leaves the stage from
        where she stands now or that is refused once it may go out then."""
        while self._deferred:
            deferred, since, seat, until = self._deferred[0]
            expired = now * 1000 >= until
            stale = "turn_generation" in deferred and deferred["turn_generation"] != self.generation()
            if seat is not None and not (stale or expired or seat.get("leaving")):
                # her sit may have been renewed or have ended since
                seat = self.director.leavable(later=True)
                self._deferred[0] = (deferred, since, seat, until)
                if seat is not None:
                    self._leave(seat)
                    return
            if not stale and not expired:
                if seat is not None and (seat["phase"] not in c1.ENDED or self.posture() != "stand") or self._held_off(deferred):
                    return
            del self._deferred[0]
            if stale or expired:
                self._reject_deferred(deferred, "expired" if expired else "stale")
                continue
            if "fits" in deferred and not deferred["fits"]():  # a walk it waited for may have moved her
                self._reject_deferred(deferred, "stage")
                continue
            deferred["expires_at_ms"] += round((now - since) * 1000)
            admitted, reason, _ = self._send(deferred, s, now)
            if not admitted:
                self._reject_deferred(deferred, reason)

    def _defer(self, spec, now, seat=None):
        """Under the lock: spec waits, for her to leave seat when there is one. A walk takes the place of all that waits, a
        perform of the performs that do: it goes out after a walk of the same turn. Its lifetime does not count that walk,
        nor what plays over her seat first."""
        walk = spec["type"] != "perform"
        dropped = [d for d in self._deferred if walk or d[0]["type"] == "perform"]
        self._deferred = [d for d in self._deferred if d not in dropped]
        longer = bool(self._deferred) or seat is not None and not seat.get("leaving") \
            or any(_asked_walk(r["spec"]) for r in self.active.values())
        self._deferred.append((spec, now, None if self._deferred else seat,
                               spec["expires_at_ms"] + ASKED_WAIT_MAX * 1000 * longer))
        for deferred in dropped:
            self._reject_deferred(deferred[0], "replaced")

    def _drop_deferred(self, reason):
        """Under the lock: nothing waits any more; each that did is rejected."""
        dropped, self._deferred = self._deferred, []
        for deferred in dropped:
            self._reject_deferred(deferred[0], reason)

    def _rising(self):
        """Under the lock: whether she stands up from a seat for a deferred offer."""
        return bool(self._deferred) and (self._deferred[0][2] or {}).get("leaving", False)

    def _leave(self, seat):
        """Under the lock: she stands up from seat for the offer that waits, once what plays over it is over."""
        if self.director.leavable() is seat:
            self.cancel(seat, "expired", "offer")
            seat["leaving"] = True

    def _reject_deferred(self, spec, reason):
        """Under the lock: the deferred perform's offer was answered admitted, so its receipt hears it rejected; without
        one, motion.fallback says why no motion played."""
        if "receipt" in spec:
            spec["receipt"]("rejected", reason)
        else:
            self.lane.write("motion.fallback", spec["trace_id"], None, {"reason": reason})

    def _covered(self):
        """Whether a window covers her: window_scene asks the renderer to give way to it, or the body_state's holder
        says the renderer gives way."""
        return self.window_scene.covering() or self.body_state.holder == "give_way"

    def _blocked(self, block):
        """Whether the latest body_state has block (c1.BODY_BLOCKS) on: the renderer refuses what it blocks."""
        state = self.body_state.read()[0]
        return state is not None and block in state["blocks"]

    def gives_way(self, s):
        """Whether she gives way now: over a fullscreen app, or to a covering window until the polls have seen none
        cover her for GIVE_WAY_CLEAR."""
        return bool(s["fullscreen"]) or self._covered() or self.clock() - self._covered_at < GIVE_WAY_CLEAR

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

    def request_facing(self, yaw, reason, hold_seconds=60, valid=lambda:True, *,
                       trace_id=None, trace_turn_id=None, trace_epoch=None):
        """An explicit model/tool decision, never derived here from focus duration; facing_decisions.validate checks it."""
        s = self.observe()
        with self._lock:
            self._trace_observed(s, "facing")
            if not valid():return {'accepted':False,'reason':'decision_stale'}
            trace = dict(trace_id=trace_id, trace_turn_id=trace_turn_id, trace_epoch=trace_epoch) if trace_id else {}
            return self._face(s, float(yaw), reason, hold_seconds, 'agent', 'facing_decision', trace)

    def face_user(self, s, face):
        """FacingDecisions' face toward the user that is due (observe()'s face_user), sent only when admit lets it run
        now; only a face that went out starts FacingDecisions' next interval."""
        if face["valid"]() and self._face(s, face["yaw"], face["reason"], face["hold_seconds"], "decision",
                                          "facing_decision", {}, probe=True)["accepted"]:
            face["taken"]()

    def _face(self, s, yaw, reason, hold_seconds, source, event, trace, probe=False):
        """A face toward yaw (0 faces the user) through admit: request_facing's answer. probe: one admit refuses is not
        proposed, so it counts as no refusal."""
        if not self.facing_available() or self.forbidden('face', None, False):
            return {'accepted':False,'reason':'facing_unavailable'}
        if self.gives_way(s):
            return {'accepted':False,'reason':'give_way'}
        if self.body_taken() or any(_holds_body(r['behavior']) for r in self.active.values()):
            return {'accepted':False,'reason':'body_busy'}
        exits = ('user_drag','focus_change') if source=='decision' else ('user_drag',)
        spec = _spec('face',None,source,event,0,('full_body',),exits,.2,hold_seconds)
        spec.update(facing_yaw=yaw,decision_reason=reason,**trace)
        if probe:
            admitted, refused = self.admit(spec, s, self.clock())
            if not admitted:
                return {'accepted':False,'reason':refused}
        admitted, refused, behavior_id = self._send(spec,s,self.clock())
        if not admitted:return {'accepted':False,'reason':refused}
        return {'accepted':True,'behavior_id':behavior_id,
                'facing_yaw':yaw,'phase':'requested'}

    def set_capabilities(self, character, capabilities):
        """The actual loaded character's supported behaviors; values are null or an unavailable reason."""
        with self._lock:
            # a report, also the same one again, comes from a renderer that may have lost what it told before
            same = self.capability_character == character and self.capabilities == capabilities
            self.body_state.lost()  # what it held is unknown until its next body_state
            self._trace_input("behavior.capabilities", {"character": character, "capabilities": dict(capabilities)})
            # what no renderer answered went to one that is gone, or to none: it never runs
            unheard = [r for r in self.active.values() if r["phase"] is None]
            for record in unheard:
                self.cancel(record, "expired", "set_capabilities")
            if self.chooser is not None and any(r["behavior"]["behavior_id"] == self._base_id
                                                and self._steps(r) is not None for r in unheard):
                self.chooser.interrupt(*self._played())
            self._chains_off = self._local_busy = False
            # the user's play goes on: the renderer that plays it reports again when its display mode changes, and the
            # shell ends the play of one that is gone (user_play false at the lost link)
            self._unsupported.clear()
            self.director.forget()  # her routine plans again from what this renderer answers
            if same:
                return dict(self.capabilities)
            self.capability_character = character
            self.capabilities = dict(capabilities)
            # a renderer that no longer plays chain performs would renew none: the chooser goes on clip by clip
            chains = not self._chains()
            ended = [r for r in self.active.values()
                     if not self.capable(r["behavior"]["type"], r["behavior"]["target"])
                     or chains and self._steps(r) is not None]
            for record in ended:
                self.cancel(record, "switch_off", "set_capabilities")
            if self.chooser is not None and any(r["behavior"]["behavior_id"] == self._base_id
                                                and self._steps(r) is not None for r in ended):
                self.chooser.interrupt(*self._played())
            return dict(self.capabilities)

    def capable(self, kind, target, variant=None):
        if self.capabilities is None:
            return target is None or target["kind"] != "stage"
        if target is not None and target["kind"] == "stage":  # a renderer that does not report it does not know the target
            return self.capabilities.get(_unsupported_key(kind, target), "unreported") is None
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

    def set_interaction(self, interaction):
        """POST /settings/changed: the preset of the random tick, wandering and focus walks from now on."""
        with self._lock:
            if self.director.set_interaction(interaction):
                self._trace_input("interaction.preset", {"preset": interaction.name})

    def set_switches(self, switches):
        """PUT /behavior/switches (body checked by the route's schema): a running behavior they now forbid gets
        `behavior_cancel` / `switch_off`, but an expired sit the renderer stands her up from; `hold_free_walks` only
        stops new ones (Director._free). Returns the stored values."""
        with self._lock:
            self.switches = dict(switches)
            self._trace_input("behavior.switches", {"switches": dict(switches)})
            for record in list(self.active.values()):
                behavior = record["behavior"]
                if not record.get("exiting") and self.forbidden(behavior["type"], behavior["target"], False):
                    self.cancel(record, "switch_off", "set_switches")
            return dict(self.switches)

    def cancel_all(self, reason):
        """Every running behavior gets `behavior_cancel` / reason (character switch prepare: character_switch)."""
        with self._lock:
            self._trace_input("behavior.cancel_all", {"reason": reason})
            for record in list(self.active.values()):
                self.cancel(record, reason, "cancel_all")
            self.director.forget()  # a row that still holds is sent again at the next poll
            self._unsupported.clear()  # the next character may run other types
            self._came_free()
            self._waiting, self._refused_local = None, []
            self._chains_off = self._local_busy = False
            self._drop_deferred("expired")
            if reason == "character_switch":
                self.capabilities = None
                self.capability_character = None
                self.body_state.lost()  # the next character's renderer reports its own

    def receipt(self, body):
        """POST /behavior/receipts (body checked by c1): (applied, why); why is None, unknown_behavior,
        after_terminal or stale."""
        # a terminal receipt may free what the deferred perform waits for
        s = self.observe() if body["phase"] == "blocked" or body["phase"] in c1.ENDED and self._deferred \
            else None
        with self._lock:
            if s is not None:
                self._trace_observed(s, "receipt")
            if body.get("reason") == "connection_lost":  # of any behavior, also one agentd no longer knows
                self.body_state.lost(body["at_ms"])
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
            if "receipt" in record["spec"]:
                record["spec"]["receipt"](phase, body.get("reason"))
            if "return" in record:
                self._return_receipt(record["return"], phase, body.get("reason"))
            self.last_receipt = {"behavior_id": body["behavior_id"], "phase": phase, "reason": body.get("reason"),
                                 "detail": body.get("detail"), "at": now}
            if phase in c1.ENDED:
                # only `completed` makes an arrival or a release a fact; a lost Avatar is neither done nor cut.
                record["outcome"] = "lost" if body.get("reason") == "connection_lost" else OUTCOMES[phase]
                self.active.pop(body["behavior_id"], None)
                self.records.move_to_end(body["behavior_id"])
            if phase == "rejected" and record["ended"] is None:
                replaced = record["behavior"]["replaces"]
                self._restore(replaced, now)
                if replaced in self.active:  # what played within a rejected renewal plays on within the one it renewed
                    for kept in self.active.values():
                        if kept["spec"].get("within") == body["behavior_id"]:
                            kept["spec"]["within"] = kept["behavior"]["within"] = replaced
                if body["behavior_id"] == self._base_id and not record["spec"].get("loop"):
                    self._unchoose(record, phase, body.get("reason"))
                elif self.chooser is not None and (record["spec"].get("layer") == "overlay" or "within" in record["spec"]) \
                        and record["spec"].get("chosen") and body.get("reason") not in LASTING:
                    # an overlay or a clip within her sit that never played: the chooser undoes its plan
                    self.chooser.refused(record.get("plan"), body.get("reason") or phase)
                    if record["spec"]["layer"] == "overlay" and record["spec"]["clip"]["id"] == self._overlay:
                        self._overlay = None
                if self._within == body["behavior_id"]:
                    self._within = None
            # what another character's renderer could not run says nothing of the one loaded now
            if phase == "rejected" and body.get("reason") == "unsupported" \
                    and record["character"] == self.capability_character:
                behavior = record["behavior"]
                if self._steps(record) is not None:  # the renderer may still play one clip per perform
                    self._chains_off = True
                else:
                    self._unsupported[_unsupported_key(behavior["type"], behavior["target"], behavior.get("variant"),
                                                       _asked(record["spec"]))] = now
            spec = record["spec"]
            # the Performer's asked-for motion or action is not proposed again
            if phase == "rejected" and body.get("reason") == "busy" \
                    and not (spec["type"] == "perform" and "clip" not in spec):
                self._wait_busy(spec, now, body.get("detail"))
            elif phase in c1.ENDED and (phase != "rejected"
                                        or record["ended"] is None and body.get("reason") != "busy"):
                # before the choice that waited for this end goes out; one rejected but busy frees what it kept off here
                self._came_free()
            if phase in c1.ENDED:  # what it restored and what now waits are in place
                self.director.on_ended(record, body.get("reason"), now)
            if phase in ("completed", "cancelled", "expired") and record["ended"] is None \
                    and body["behavior_id"] == self._base_id and self._steps(record) is not None:
                self._chain_over(record, phase)
            # a sitting loop the renderer refused or left on its own: the chooser goes on from what the base layer plays
            if phase in ("cancelled", "rejected", "expired") and record["ended"] is None \
                    and body["behavior_id"] == self._base_id and record["spec"].get("loop") \
                    and self.chooser.pack.posture(record["spec"]["clip"]["id"]) != "stand":
                self._unchoose(record, phase, body.get("reason"))
            if phase == "cancelled" and body.get("reason") == "user_play":
                if not self._user_play:
                    self._user_play_since = self.clock()
                self._user_play = True  # its started may come after this receipt
            if body.get("reason") == "connection_lost":
                self._unsupported.clear()  # the next Avatar may run other types
                self._local_busy = self._chains_off = False
                self._user_play_over()
            if phase in c1.ENDED and s is not None:
                self._flush_deferred(s, now)
            if phase == "blocked":
                self.director.on_blocked(record, body["reason"], s, now)
            return True, None

    def unit_state(self, body):
        """POST /behavior/unit_states (body checked by the route): where a dispatch_unit's unit stands, which the
        Director hears, traced as behavior.unit_state. (applied, why); why is None, unknown_behavior or after_terminal."""
        with self._lock:
            record = self.records.get(body["behavior_id"])
            if record is None or record["behavior"]["type"] != "dispatch_unit":
                applied, why = False, "unknown_behavior"
            elif record["phase"] in c1.ENDED:
                applied, why = False, "after_terminal"
            else:
                self.director.on_unit(record, body["phase"])
                applied, why = True, None
            trace_id, cause = (self.trace_id(), None) if why == "unknown_behavior" \
                else (record["behavior"]["trace_id"], record.get("dispatched"))
            self.lane.write("behavior.unit_state", trace_id, cause, {
                "behavior_id": body["behavior_id"], "phase": body["phase"], "applied": applied, "why": why})
            return applied, why

    def end_units(self):
        with self._lock:
            for record in list(self.active.values()):
                if record["behavior"]["type"] == "dispatch_unit" and not record.get("exiting"):
                    self.cancel(record, "expired", "end_units")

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

    def _unchoose(self, record, phase, reason):
        """The renderer rejected the chosen one-shot on the base layer, or ended a sitting loop: the chooser goes on from
        what that layer plays, so a chain whose start it was is drawn again from its start rather than followed to its
        next clip; a rejected one's plan is undone unless the chooser committed a later one or the reason lasts. A
        rejected standing loop stays the chooser's, which _hold proposes again."""
        replaced = self.active.get(record["behavior"]["replaces"])
        if replaced is not None and replaced["spec"].get("chosen") and replaced["spec"]["layer"] == "base":
            self._base_id = replaced["behavior"]["behavior_id"]
        if phase == "rejected" and reason not in LASTING:
            self.chooser.refused(record.get("plan"), reason or phase, *self._played())
        else:
            self.chooser.interrupt(*self._played())

    def trace_link(self, behavior_id, epoch):
        """(trace_id, its dispatched event, trace turn id, type) of a behavior traced in epoch, else None."""
        with self._lock:
            record = self.records.get(behavior_id)
            if record is None or record["trace_epoch"] != epoch:
                return None
            return (record["behavior"]["trace_id"], record.get("dispatched"), record["spec"].get("trace_turn_id"),
                    record["behavior"]["type"])

    def diag(self):
        """/diag/state `behavior`; times are clock seconds."""
        with self._lock:
            running = [{"behavior_id": record["behavior"]["behavior_id"], "type": record["behavior"]["type"],
                        "target": record["behavior"]["target"], "since": record["since"]}
                       for record in self.active.values()]
            unsupported = dict(self._unsupported)  # when it was answered
            return {"running": running, "switches": dict(self.switches),
                    "last_receipt": self.last_receipt and dict(self.last_receipt), "unsupported": unsupported,
                    "capability_character": self.capability_character, "capabilities": self.capabilities,
                    "refused": dict(self._refused), "consumed": len(self.consumed.ids()), **self.director.diag(),
                    "return": self.last_return and {**self.last_return, "played": list(self.last_return["played"])},
                    "motion_package": self.chooser and self.chooser.package_key}

    def admit(self, spec, s, now, lapsed=()):
        """Whether a proposal may run now: (True, None), or (False, the first check that fails): stale (its
        turn_generation is not the current one; a character switch moves it too), unsupported, switch_off, user_play
        (one that holds her body while the user's own
        play is asked for or plays, and any while it plays a dance), table (any but the card table's own performs while its seat holds her body), local
        (a chosen perform, or any new one that takes her body, while a holder that takes it (TAKEN) or, without a
        body_state, the renderer's local reaction holds her body),
        give_way (one that needs her body while the body_state's blocks say her give-way locks it, and a chosen base perform
        but the rest loop while she gives way, gives_way), stage, typing,
        speech (also a chosen one-shot while asked_acting() or an asked offer waits), posture, busy (a higher priority owns one of its channels; a lapsed record owns none; a
        chosen perform takes no channel another owner holds; an expired sit owns its channels and its within until the
        renderer has stood her up; or the renderer rejected its key busy and her body has not come free since).
        Changes nothing."""
        with self._lock:
            kind, target, source = spec["type"], spec["target"], spec["trigger"]["source"]
            renewal = self.running_key(_key(spec))
            body = bool(set(spec["channels"]) & set(BODY))
            speaking = self.speaking(s)
            if "turn_generation" in spec and spec["turn_generation"] != self.generation():
                return False, "stale"
            if self.unsupported(kind, target, spec.get("variant"), _asked(spec)):
                return False, "unsupported"
            if self.forbidden(kind, target, False):
                return False, "switch_off"
            if self._user_play and (_holds_body(spec) or self._dancing()):
                return False, "user_play"
            if self._table is not None and not self._table_own(spec):
                return False, "table"
            if (spec.get("chosen") or body and kind not in IN_PLACE and not renewal) and self._taken_from_chooser():
                return False, "local"
            if body and kind not in IN_PLACE and self._blocked("body_locked:give_way") \
                    or spec.get("chosen") and spec["layer"] == "base" and not spec.get("rest") and "within" not in spec \
                    and self.gives_way(s):
                return False, "give_way"
            stage = self.stage()
            edge = target is not None and target["kind"] == "edge"
            # offstage keeps base rest only; quiet keeps task behaviors off the body but its own walk to the edge
            if not renewal and (stage == "offstage" and (kind != "idle" or _autonomous(spec)) and not spec.get("rest")
                                or stage == "quiet" and source in TASK and kind != "idle" and body and not edge):
                return False, "stage"
            if self.forbidden(kind, target, s["typing"]):
                return False, "typing"
            if speaking and not renewal and _autonomous(spec):
                return False, "speech"
            # an asked act on its way would wait for it to play out
            if spec.get("chosen") and spec["layer"] == "base" and not spec.get("loop") \
                    and (self.asked_acting() or any(d[0].get("asked") for d in self._deferred)):
                return False, "speech"
            if speaking and source in SPOKEN and body and self.holds_posture():
                return False, "posture"
            if self._contended(spec, lapsed) or self.busy_on(kind, target, now, _key(spec)):
                return False, "busy"
            return True, None

    def holds_posture(self, asked=False):
        """Her body holds a posture her speech does not break (admit's posture): the renderer seats her, or a HELD
        behavior runs; no [motion:] of her reply plays meanwhile. asked: a walk does not count, which an act the user asked
        for waits for (offer)."""
        with self._lock:
            return self.body_state.holder in SEATS or any(
                r["behavior"]["type"] in HELD and not (asked and r["behavior"]["type"] == "short_walk") for r in self.active.values())

    def _contended(self, spec, lapsed=()):
        """Under the lock: whether a running behavior keeps spec off its channels (admit's busy). A higher priority owns
        one of its channels; a lapsed record owns none; a chosen perform takes no channel another owner holds; a
        committed one (_committed) keeps off all of priority 1 or less but a perform that can start after its exit,
        which a walk has not; an expired sit owns its channels and its within until the renderer has stood her up."""
        channels = set(spec["channels"])
        if (self.active.get(spec.get("within")) or {}).get("exiting"):
            return True
        return any(c1.contends(r["behavior"], spec) and channels & set(r["behavior"]["channels"])
                   and (r.get("exiting") or r not in lapsed and (r["behavior"]["priority"] > spec["priority"]
                                                                 or spec.get("chosen") and not r["spec"].get("chosen")
                                                                 or spec["priority"] <= 1 and self._committed(r)
                                                                 and not (_waits(spec)
                                                                          and r["spec"]["type"] == "perform")))
                   for r in self.active.values())

    def _committed(self, record):
        """Under the lock: whether record now plays what no proposal of priority 1 or less cuts: a walk under way, which
        the renderer cuts without its stop step (one the user asked for from when it is sent), a chosen one-shot clip, or a chain perform before its first loop (the
        guide above, a drag, the user's play, her local reaction, the card table and the give-way end it as before)."""
        spec = record["spec"]
        if spec["type"] == "short_walk":
            return record["phase"] == "running" or _asked_walk(spec)
        if spec.get("start") == "after_exit" and "running_at" not in record:
            return True  # the committed clip it follows plays on until it starts
        if not spec.get("chosen") or spec.get("loop") or self.chooser is None:
            return False
        steps = self._steps(record)
        if steps is None:
            return True
        # the step the renderer reported, else the chooser's
        on = record["step"][0] if "step" in record else self.chooser.playhead()[0]
        on = steps.index(on) if on in steps else 0
        return not any(self.chooser.pack.loop(c) for c in steps[:on + 1])

    def offer(self, spec):
        """A proposal from outside the poll (the Performer's perform, avatar_move's walk), admitted and sent as Spatial's own; spec's
        behavior_id, turn_generation, expires_at_ms and payload stay; spec's receipt(phase, reason), when it has one, hears
        each receipt of it under the lock; spec's fits(), when it has one, whether its path keeps to the stage from where
        she stands, asked again before a deferred one goes out. Returns admit's answer; a perform, or a walk the user asked for (`asked`),
        refused busy while a committed record (_committed) holds it off is taken: it waits for that record (poll) and goes
        out then, once. What the user asked for that only her seat keeps back is taken too when she can leave it: she
        stands up first. Of what waits, _defer says what a newer one replaces.
        It takes the Spatial lock and then registry.cv to publish: never call it holding registry.cv."""
        s = self.observe()
        with self._lock:
            self._trace_observed(s, "offer")
            now = self.clock()
            refused = self.admit(spec, s, now)[1]
            if spec.get("asked") and (refused in (None, "posture") or refused == "busy" and self._held_off(spec)):
                seat = self._deferred[0][2] if self._rising() else self.director.leavable(later=True)
                if seat is not None:
                    if not seat.get("leaving"):
                        self._leave(seat)
                    self._defer(spec, now, seat)
                    return True, None
            self._flush_deferred(s, now)  # an older deferred offer goes out before this one
            refused = self.admit(spec, s, now)[1]
            if (refused == "busy" and (spec.get("asked") or spec["type"] == "perform" and not self._deferred)
                    or refused == "posture" and spec.get("asked")) and self._held_off(spec):
                self._defer(spec, now)
                return True, None
            return self._send(spec, s, now)[:2]

    def can_rise(self):
        """Whether she sits on the ground in a seat she can leave, as what the user asked for makes her (offer)."""
        with self._lock:
            return self.director.leavable(later=True) is not None

    def motion_stage(self):
        """motion.stage's stage from the latest body_state, None without one; within STAY_WITHIN of her while
        stay_in_place holds."""
        stage = (self.body_state.places or {}).get("stage")
        if stage is None:
            return None
        stage = {k: stage[f"{k}_m"] for k in ("x", "depth", "near", "far", "width", "z0", "least")}
        if self.switches["stay_in_place"]:
            stage["within"] = STAY_WITHIN
        return stage

    def _held_off(self, spec):
        """Under the lock: whether a committed record (_committed) keeps spec, of priority 1 or less, off its
        channels."""
        return spec["priority"] <= 1 and any(self._committed(r) and c1.contends(r["behavior"], spec)
                                             and set(spec["channels"]) & set(r["behavior"]["channels"])
                                             for r in self.active.values())

    def stage_event(self, name):
        """A user_now stage.* event: entering quiet asks for one walk to the nearest free edge; any other stage ends
        the parking and leaves an edge walk in flight to finish. The quiet stage also clears the chooser's intent
        presentation once her return is over; offstage ends her return, which the quiet stage leaves to play."""
        with self._lock:
            self.director.stage_event(name)
            if self._return is not None and name == "stage.offstage":
                self.last_return["why"] = "stage"
                self._return_over()
            if self._return_wait is not None and name == "stage.offstage":
                self._return_wait = None
                self.last_return["why"] = "stage"
                self._log_return()
            if name == "stage.quiet":
                self._motion({"kind": "quiet"})
            self._stage_revision += 1
            self._save()
            self.publish("snapshot", self._snapshot())
        self.wake()

    def panel(self, kind, opened, side):
        """POST /context/panel: the shell's panel `kind` opened, or closed, on screen side `side` of her. An opened one
        asks the chooser for one look of her own side (_own_side on her body_state's facing_yaw), which admit lets run or
        refuses as any of the chooser's picks; a closed one lets her next look react again. motion.panel records the
        fact, the look and why none was asked for: closed, no_facing (the renderer reports no facing_yaw), no_motion,
        seated, not_ready (a session loop or a pending change holds her body), speech, or not_chosen (the chooser draws
        none now)."""
        s = self.observe()
        with self._lock:
            self._trace_observed(s, "panel")
            yaw = self.body_state.facing_yaw
            look = None if yaw is None or not opened else "look." + _own_side(side == "right", yaw)
            chooser, now, choices = self.chooser, self.clock(), []
            if not opened and chooser is not None:
                chooser.look_away()
            if look is not None and chooser is not None:
                self._advance(now)  # a queued intent goes in before ready() is read
                self._propose(s, now)
            why = "closed" if not opened else "no_facing" if look is None else "no_motion" if chooser is None \
                else "seated" if self._seated else "not_ready" if not chooser.ready() \
                else "speech" if self.speaking(s) or chooser.speaking else None
            if why is None:
                choices = chooser.send({"kind": "event", "key": look})
                if not choices:
                    chooser.drop_event(look)  # a look that would wait does not start later
                    why = "not_chosen"
            self.lane.write("motion.panel", self.trace_id(), None, {
                "panel": kind, "open": opened, "side": side, "facing_yaw": yaw, "look": look, "why": why}, input=True)
            if choices:
                self._take(choices, "user", "event")
                self._propose(s, now)

    def user_typing(self):
        """A user_now user.typing: the Director's glance at the window the user types in; none while she is hidden."""
        if not self.avatar_visible():
            return
        s = self.observe()
        with self._lock:
            self._trace_observed(s, "typing")
            self._trace_input("user.typing", {})
            self.director.typing(s, self.clock())

    def computer_use(self, app, window_id):
        """A computer-use call of the user's own session acts on app, whose front window the latest heartbeat saw is
        window_id (None: app is not in front): the Director's glance at it when the last window scene lists it on her
        display; none while she is hidden or 屏幕识读 is off."""
        if window_id is None or not self.avatar_visible() or not plugins.on("screen_reading"):
            return
        s = self.observe()
        with self._lock:
            scene = self.window_scene.last
            if scene is None or not any(w["window_id"] == window_id and w["display_id"] == scene["display_id"]
                                        for w in scene["windows"]):
                return
            self.director.computer_use(s, self.clock(), app, window_id)

    def prepare_motion(self, chooser):
        """Frame a new chooser and build its reaction table before replacing the live chooser."""
        if chooser is None:
            return None
        with self._lock:
            chooser.set_framing(self._framing())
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
            self.director.reset()
            self.window_scene.reset()
            self._came_free()
            self._intents.clear()
            self._hidden_intent.clear()
            self._clauses.clear()
            self._standing, self._body_posture = True, "stand"
            self._reactions, self._prefs = reactions, None
            self._trace_chooser(None)
            if replaced:
                self.publish("snapshot", self._snapshot(self._reactions or {}))

    def reload_motion(self, chooser):
        """A new version of the current character's package: its chooser replaces hers without a character switch and
        takes the action switches and motion overrides hers took. Her body is not touched: what runs runs on and ends
        the normal way, the user's play, her local reaction, her return and the window play hold on, her entrance does
        not play again, and the new chooser takes up the clip her base layer plays and hears of her sit at the next
        step. What the renderer refused of the old package as unsupported may go out again."""
        with self._lock:
            prefs = self._prefs if chooser is not None else None
            if prefs is not None:
                chooser.set_action_switches(prefs[0])
                chooser.set_motion_overrides(prefs[1]["chains"], prefs[1]["pools"], prefs[1]["blend_in"])
            if chooser is None or self.chooser is None:
                self.use_motion(chooser)
            else:
                chooser.set_framing(self._framing())
                clip, time_s = self._played()
                shift = chooser.t_s - self.chooser.t_s  # times on the old chooser's clock onto the new one's
                self._base_since += shift
                for record in self.active.values():
                    if "step" in record:
                        record["step"] = (record["step"][0], record["step"][1] + shift)
                    if "plan" in record:  # the old chooser's plan ids: a late refusal must not undo the new one's
                        record["plan"] = None
                base = self.active.get(self._base_id)
                if base is not None and any(c not in chooser.pack.lengths
                                            for c in self._steps(base) or [base["spec"]["clip"]["id"]]):
                    self._base_id = None  # it plays on until the new chooser's next base perform replaces it
                self.chooser, self._motion_at, self._chosen = chooser, None, []
                self._overlay = self._staged = self._waiting = None
                self._refused_local = []
                self._unsupported.clear()
                self._chains_off = False
                self.director.reset()
                self.director.forget()
                if clip in chooser.pack.lengths:
                    chooser.report_playhead(clip, time_s)
                self._trace_chooser(None)
                self._reactions = None
                self._publish_reactions()
                self._seated = self._voice = False  # the next motion step and poll tell the new chooser
            if prefs is not None:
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
            self._unsaved = False
        except OSError as e:
            self._unsaved = True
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
            self.publish("snapshot", self._snapshot(reactions))

    def _snapshot(self, reactions=None):
        """Under the lock: the C1 snapshot, with the reaction table when one is given."""
        return {"behaviors": self.running(), **({} if reactions is None else {"reactions": reactions}),
                "stage": self.stage_level(), "consumed": self.consumed.ids(), "turn_generation": self.generation()}

    def snapshot(self, registry):
        """A fresh /events subscriber's first message: registry's current intent and its seq with the C1 snapshot and the
        reaction table, read at one moment. Takes the lock, then registry.cv, the order she publishes in."""
        with self._lock, registry.cv:
            snapshot = self._snapshot(self._reactions)
            registry.tick()
            return {**registry.current_intent, "seq": registry.intent_seq, **snapshot}

    def _framing(self):
        """The chooser's framing as the renderer's body_state fixes it; full without one."""
        return "bust" if self._blocked("framing_fixed") else "full"

    def stage_level(self):
        """C1 snapshot `stage`: user_now's stage and how many times it changed."""
        with self._lock:
            return {"level": self.stage(), "revision": self._stage_revision}

    def motion_intent(self, intent, withheld):
        """registry.on_intent, which carries the session her body follows (session_focus): the intent goes to the
        chooser at its time, without the activity it names for her face (the Director gives the chooser hers); a
        withheld terminal goes without its state, so no terminal clip is chosen. It runs under registry.cv, so it only
        queues and wakes the motion clock."""
        if self.chooser is None:
            return
        item = {"kind": "intent", "intent": intent["intent"], "state": intent["state"],
                "display_session": intent["display_session"]}
        if withheld:
            item.update(intent="idle", state=None)
        if not self.avatar_visible():  # hidden: only the newest waits for her show, untraced and without a wake
            self._hidden_intent.append((self.clock(), item))  # the motion thread pops _intents under a lock this lacks
            return
        self._trace_input("motion.intent", {k: v for k, v in item.items() if k != "kind"})
        self._intents.append((self.clock(), item))
        self._motion_wake.set()

    def motion(self, item):
        """A speech input for the chooser (text_line, voice, clause, clause_end), sent now, or the Director's activity,
        sent once a transition clip that plays has handed over (_motion); the choices are proposed in this call. It takes the Spatial lock and then registry.cv: never call it holding
        registry.cv."""
        with self._lock:
            if self.chooser is not None:
                self._trace_input("motion.input", {"item": dict(item)})
            self._motion(item)

    def _motion(self, item):
        """motion() without its motion.input, for an input derived from another: the voice poll() reads, the quiet
        stage's. The quiet stage's and the Director's activity wait as a registry intent does (_advance)."""
        with self._lock:
            if self.chooser is None:
                return
            now = self.clock()
            if item["kind"] in ("quiet", "activity"):
                self._intents.append((now, item))
                self._advance(now)
            else:
                self._advance(now)
                self._input(item, "speech")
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

    def gesture(self, intent):
        """The Director's gesture: the chooser's clip for intent goes on the overlay as a clause's does (_choose) while
        her base loop plays on, and the chooser's intent stays the one before it, so she returns to that loop. Nothing
        unless she stands on an idle base the chooser plays without a blend, a move, a request or an overlay, and the
        pack maps a clip to intent."""
        with self._lock:
            chooser, s, now = self.chooser, self._seen, self.clock()
            if chooser is None or s is None or self.posture() != "stand" or self._overlay is not None:
                return
            self._advance(now)
            if not chooser.gesture_ready(intent):
                return
            semantic = chooser.semantic
            self._take(chooser.send({"kind": "clause", "intent": intent}), "user", "clause")
            self._propose(s, now)
            chooser.send({"kind": "semantic", "intent": semantic})

    def motion_clause_end(self, key):
        """The clause key names has played out: the chooser takes back its gesture."""
        with self._lock:
            intent = self._clauses.pop(key, None)
            if intent is not None:
                self.motion({"kind": "clause_end", "intent": intent})

    def perform_return(self, decision, played):
        """Return's decision on a user.return, {row, away_s, ended, why}: with why None the row (RETURN_ROWS) plays, a
        face toward the user, then the welcome, then the report gesture, each a clip the chooser picks and admit lets
        run, the next once the chooser leaves the one before; none of it while she points the user to a place (why
        guide), and no next part once she does (_choose). Returns the record diag() shows, which the later parts
        and their receipts update: the decision with played, the parts the renderer runs, and why the last part refused
        or rejected did not play. played(part) is called under the lock once a part runs."""
        with self._lock:
            self._trace_input("motion.return", {k: decision[k] for k in ("row", "away_s", "ended", "why")})
            if self.returning():  # the last return is over in its own record before this one takes its place
                self.last_return["why"] = self.last_return["why"] or "replaced"
                if self._return is not None:
                    self._return_over()
                else:
                    self._return_wait = None
                    self._log_return()
            record = self.last_return = {**decision, "played": []}
            self._return_played = played
            s, now = self._seen, self.clock()  # the motion clock's first step observes
            if decision["why"] is None and self.director.pointing():
                record["why"] = "guide"
            if record["why"] is not None or s is None:
                record["why"] = record["why"] or "no_motion"
                self._log_return()
                return record
            look, welcome, report = self.director.return_activity(decision["row"])
            if look is not None:
                face = self._face(s, *look, "user", "user_return", {})
                if face["accepted"]:
                    self._return_part(face["behavior_id"], "face")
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
        not_ready RETURN_WAIT after it came, or with guide once she points the user to a place."""
        at, welcome, report = self._return_wait
        if self.director.pointing():
            self._return_wait = None
            self.last_return["why"] = "guide"
            self._log_return()
        elif self.chooser.ready() and not self._seated:
            self._return_wait = None
            self._return_start(s, now, welcome, report)
        elif now - at >= RETURN_WAIT:
            self._return_wait = None
            self.last_return["why"] = "not_ready"
            self._log_return()

    def _return_steps(self, welcome, report):
        """(part, chooser inputs, the first that the chooser plays now) of each clip the return plays, by what the pack
        maps: the small welcome is the acknowledge intent and the full one the user.greet pool, else the greet intent,
        the two intents standing in for each other in a pack with one; the report gesture is the explain intent."""
        pack = self.chooser.pack
        intent = lambda name: {"kind": "clause", "intent": name} \
            if pack.primary(name) or pack.contexts.get("intent." + name) else None  # noqa: E731
        greet, nod = intent("greet"), intent("acknowledge")
        pool = {"kind": "event", "key": "user.greet"} if self.chooser.pool("user.greet") else None
        steps = (("welcome", {"small": [nod or greet], "full": [pool, greet or nod], None: []}[welcome]),
                 ("report", [intent("explain") if report else None]))
        return [(part, [item for item in items if item is not None]) for part, items in steps if any(items)]

    def _return_next(self):
        """Sends the return's next step to the chooser; a step it chooses nothing for is skipped, and an event of it
        that would wait does not start later. False when none is left: the caller ends the return."""
        ret = self._return
        while ret["steps"]:
            ret["part"], items = ret["steps"].popleft()
            ret["clip"] = None
            for item in items:
                choices = self.chooser.send(item)
                if item["kind"] == "clause":
                    ret["intent"] = item["intent"]
                elif not choices:
                    self.chooser.drop_event(item["key"])
                self._take(choices, "user", "return")
                if choices:
                    return True
        return False

    def _return_over(self):
        """The return ends; the chooser's intent goes back to the one before it unless something has set another."""
        ret, self._return = self._return, None
        if ret["intent"] is not None and self.chooser.semantic == ret["intent"]:
            self.chooser.send({"kind": "semantic", "intent": ret["semantic"]})
        self._log_return()

    def _return_part(self, behavior_id, part):
        """Under the lock: the last return's part that the behavior sent for it plays, which its receipts account for."""
        self.records[behavior_id]["return"] = (self.last_return, part, self._return_played)

    @staticmethod
    def _return_receipt(returned, phase, reason):
        """A receipt of a behavior a return sent: its part played once one of its behaviors runs; a rejected one leaves
        why it did not."""
        record, part, played = returned
        if phase == "running" and part not in record["played"]:
            record["played"].append(part)
            record["played"].sort(key=RETURN_PARTS.index)  # the receipts of parts sent together come in any order
            played(part)
        elif phase == "rejected":
            record["why"] = reason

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
            # her own reaction and the user's play are inputs the next decisions read
            self.lane.write("motion.state", trace_id, cause,
                            {k: body[k] for k in ("origin", "phase", "clip", "behavior_id", "resting", "busy")},
                            input=body["origin"] != "agent")
            if body["origin"] == "local":
                self._local_busy = body["busy"]
                if body["busy"]:
                    self._local_at = self.clock()
                if freed:
                    self._came_free()
                    self._local_over()
                return
            if body["origin"] == "user":
                if body["phase"] == "started":
                    self._user_play, self._user_clip = True, body["clip"]
                    if self._dancing():
                        for running in list(self.active.values()):
                            if not running.get("exiting"):
                                self.cancel(running, "replaced", "user_play")
                elif over:
                    self._came_free()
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
            self._came_free()
            clip = record["spec"]["clip"]["id"]
            current, time_s, _ = self.chooser.playhead()
            if current != clip:  # the chooser has moved on from it
                return
            if body["phase"] == "cycle_end":
                self._report_cycle_end(clip, time_s)
            else:
                self.chooser.report_playhead(clip, self.chooser.pack.lengths[clip])

    def body_report(self, state, traced=True):
        """POST /behavior/body_state, checked: the latest body_state, one that says something new a motion-lane input
        when traced. The user's play the renderer held her body for is over once another holder or none has it; a drag
        over it ends nothing, and once dropped she goes back to it or, when it ended under the drag, to that holder."""
        with self._lock:
            before, taken = self.body_state.holder, self._taken_from_chooser()
            if not self.body_state.update(state):
                return
            if traced:
                self.lane.write("body.state", self.trace_id(), None, dict(state), input=True)
            if self.chooser is not None:
                self.chooser.set_framing(self._framing())
                self._publish_reactions()
            if before in ("user", "drag") and state["holder"] not in ("user", "drag") and self._user_play:
                self._came_free()
                self._user_play_over()
            if before in TAKEN and state["holder"] not in TAKEN:
                self._local_busy = False  # the renderer's word, also when her reaction's last motion_state got lost
            if before == "drag" and state["holder"] != "drag":
                self.director.dropped(self.clock())
            if taken and not self._taken_from_chooser():
                self._local_over()
            if state["holder"] == "drag" and self._rising():
                self._drop_deferred("user_drag")

    def user_play(self, playing):
        """POST /behavior/user_play: the shell asks the renderer for the user's own play (playing) or no user play is
        asked for or plays any more. Before it, each behavior that holds her body gets `behavior_cancel` / replaced and
        none takes it until the play is over."""
        with self._lock:
            if not playing:
                self._user_play_over()
                return
            self._user_play = True
            self._user_play_since = self.clock()
            for record in list(self.active.values()):
                if _holds_body(record["behavior"]):
                    self.cancel(record, "replaced", "user_play")

    def dancing(self):
        """Whether the user's play plays an imported MMD dance: from its clip's start to its end nothing of hers goes on
        her body, and she starts no line of her own."""
        with self._lock:
            return self._dancing()

    def _dancing(self):
        return self._user_play and (self._user_clip or "").startswith(DANCE_CLIP)

    def table(self, actions):
        """The card table's seat holds her body from its opening until it closes (play/seat.py): actions, the action ids
        of the table's own performs, or None once it closes. As it opens each behavior that runs but the table's own gets
        `behavior_cancel` / replaced; until it closes admit refuses all others (table), the chooser draws nothing of her
        own and its picks are undone. Once it closes the chooser goes on from what the base layer plays, its loop goes out
        at the next step and a row kept from her is sent again."""
        with self._lock:
            held, self._table = self._table is not None, None if actions is None else frozenset(actions)
            if self._table is not None and not held:
                for record in list(self.active.values()):
                    if not record.get("exiting") and not self._table_own(record["spec"]):
                        self.cancel(record, "replaced", "table")
            elif self._table is None and held:
                self.director.forget()
                self._hold_at = 0.0
                if self.chooser is not None:
                    self.chooser.interrupt(*self._played())

    def _table_own(self, spec):
        """Under the lock: spec is a perform of one of the card table's own action rows."""
        return spec["type"] == "perform" and (spec.get("action") or {}).get("id") in self._table

    def _local_over(self):
        """Under the lock: once nothing keeps the chooser's performs off her body, the base choices refused meanwhile go
        out from their chain's start, else the chooser's loop goes out now."""
        if self._taken_from_chooser() or self.chooser is None or self._seen is None:
            return
        refused, self._refused_local = self._refused_local, []
        if self._sit() is not None and not self._seated:  # she sits before the chooser's next step tells it so
            return
        if not self._from_start(refused):
            self._hold_at = 0.0  # now, not at the next retry
            self._hold(self._seen, self.clock())

    def _user_play_over(self):
        """The user's play gave the body back: the chooser goes on from what the base layer plays, her rest loop, and a
        row or posture it kept from her is sent again."""
        if self._user_play:
            self._user_play, self._user_clip, self._user_play_since = False, None, None
            self.director.forget()
            if self.chooser is not None:
                self.chooser.interrupt(*self._played())

    def motion_step(self):
        """One wake of the motion clock: the chooser's frames up to now with the registry's intents at their times,
        each choice proposed, and the chooser's loop kept on the base layer and renewed; her routine's activity ends at
        the loop boundary it waits for, and her next starts ahead of those choices (Director.on_loop). Without a
        body_state her local reaction holds no more once BUSY_FOR passed without a local motion_state."""
        observed = self._seen is None
        if observed:
            self._seen = self.observe()
        with self._lock:
            if observed:
                self._trace_observed(self._seen, "step")
            if self.chooser is None:
                return
            now = self.clock()
            if self._local_busy and not self.body_state.known and now - self._local_at >= BUSY_FOR:
                # the renderer drops motion states over its rate limit and on a lost connection; the host still
                # rejects a perform busy that its reaction holds her body against
                self._local_busy = False
                self._local_over()
            self._advance(now)
            self.director.on_loop(now, self._seen)
            sit = self._sit()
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
            standing = (self._seated or posture == "stand") and self.body_state.holder not in SEATS \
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
        failures = LoopFailures(LOG)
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
            with failures("spatial.motion_step"):
                self.motion_step()

    def _advance(self, now):
        """The chooser's frames up to now; each queued input goes in before the first frame past its time, or once
        the bridge clip the chooser plays has handed over and the clip it handed over to has blended in, as cutting it
        would leave a blend in its place; the quiet stage's, which would clear her welcome, once her return is over. A
        frame draws nothing admit would hold back (_gate)."""
        if self._hidden_intent:  # motion_intent, without the lock, only appends: the places read here hold
            at, item = self._hidden_intent.popleft()
            for queued in [q for q in list(self._intents) if q[1]["kind"] == "intent" and q[0] <= at]:
                self._intents.remove(queued)
            self._intents.insert(sum(q[0] <= at for q in list(self._intents)), (at, item))
        if self._blocked("body_locked:give_way") or self._seen is not None and not self._seated and self.gives_way(self._seen):
            # As while she hides, only the newest of each kind waits out her give-way (_due); removed in place, as
            # motion_intent appends without the lock.
            queued = list(self._intents)
            newest = {q[1]["kind"]: q for q in queued}
            for old in [q for q in queued if newest[q[1]["kind"]] is not q]:
                self._intents.remove(old)
        # A new chooser's or a shown one's frames start here, as after the wall clock stepped back.
        if self._motion_at is None or now < self._motion_at:
            self._motion_at = now
        self._motion_at = max(self._motion_at, now - CATCH_UP)
        gate = self._gate()
        if gate == "stage":  # admit would let none of its frames' choices out: its clocks wait, as while hidden
            self._motion_at = now
        s = self._seen
        attending = bool(s and (_speech(s) or self.speaking(s) or _needs_user(s)))
        if self._seated or self._return is not None or any(r["behavior"]["type"] in HELD for r in self.active.values()):
            attending = None
        for _ in range(int((now - self._motion_at) / FRAME + 1e-6)):
            self._motion_at += FRAME
            while self._due(self._motion_at):
                self._input(self._intents.popleft()[1], None)
            self._take(self.chooser.tick(FRAME, gate, attending=attending), None, "tick")
        while self._due(now):
            self._input(self._intents.popleft()[1], None)

    def _due(self, at):
        """Whether the first queued input goes in at clock time at (_advance): none while a committed perform plays on
        her base layer (performing), she gives way standing or her give-way locks her body, as admit would refuse what it draws; the return
        performance takes one within its start clip and plays its end clip after it (_return_left)."""
        if not self._intents or self._intents[0][0] > at or self.chooser.moving \
                or self._return is None and self.performing() \
                or self._blocked("body_locked:give_way") \
                or self._seen is not None and not self._seated and self.gives_way(self._seen):
            return False
        return self._intents[0][1]["kind"] != "quiet" or not self.returning()

    def _gate(self):
        """The chooser's tick gate (GATED): stage while admit would refuse whatever it chooses, so it runs no frame:
        offstage, where admit lets only her rest loop run, the card table, the user's play, her local reaction, and
        the give-way while she stands or it locks her body; speech while her reply is
        generated or her voice plays before the chooser hears of it, where admit holds her own picks back."""
        s = self._seen
        if self.stage() == "offstage" or self._table is not None or self._user_play or self._taken_from_chooser() \
                or self._blocked("body_locked:give_way") or s is not None and not self._seated and self.gives_way(s):
            return "stage"
        if s is not None and self.speaking(s) and not self.chooser.speaking:
            return "speech"
        return None

    def _input(self, item, source):
        if item["kind"] == "voice":
            if item["on"] == self._voice:
                return
            self._voice = item["on"]
        self._take(self.chooser.send(item), source, item["kind"])

    def _take(self, choices, source, kind):
        """The chooser's choices of one input or tick, to propose, and its moves without a path as motion.blend."""
        blends = self.chooser.blends
        if not (choices or blends):
            return
        # a tick of her own starts its own trace; the choices any other input made follow the newest input
        cause = (self.trace_id(), None) if kind == "tick" else self.lane.newest or (self.trace_id(), None)
        for attrs in blends:
            self.lane.write("motion.blend", *cause, attrs)
        blends.clear()
        if choices:
            clip, _, blend = self.chooser.playhead()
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
        cause: (trace_id, causation_id) of its motion.chosen. The chooser commits the choice's plan once it is sent or
        played, and undoes it when admit refuses it (but for her local reaction)."""
        clip, why = choice["clip"], choice["why"]
        chosen = {"clip": clip, "why": why, "t_s": choice["t_s"], "cause": cause, "plan": choice["plan"]}
        if self._table is not None:  # the card table holds her body: the pick is undone, as a GATED one is
            self._trace_chosen(chosen, None, None)
            self.chooser.refused(choice["plan"], "table", *self._played())
            return
        if self._seated:
            self._choose_within(choice, source, blend, s, now, chosen)
            return
        if choice["kind"] == "seat":  # chosen before the chooser heard she stood: only a sit plays these
            self._trace_chosen(chosen, None, None)
            self.chooser.refused(choice["plan"], "stand")
            return
        ret = self._return
        if ret is not None and ret["clip"] is not None and clip not in self.chooser.pack.chain(ret["clip"]):
            pointing = self.director.pointing()
            if not pointing and self._return_next():
                self._trace_chosen(chosen, None, None)
                return  # the chooser left the step's clip: the next step's clips play instead of this one
            if pointing and ret["steps"]:
                self.last_return["why"] = "guide"
            self._return_over()
            ret = None
            if pointing:  # the guide level holds from the next poll, which runs now
                self.wake()
        elif ret is not None and ret["clip"] is None and not (choice.get("stage") or choice.get("toward")):
            ret["clip"] = clip
        if kind == "clause" and choice.get("stage"):
            self._staged = choice["stage"]  # the overlay needs no base to start from
            self._trace_chosen(chosen, None, None)
            return
        overlay = kind == "clause" or choice["kind"] == "gesture" or clip == self._staged \
            or self._overlay is not None and _chained(choice, self._overlay)
        base = self.active.get(self._base_id)
        steps = self._steps(base)
        if not overlay:
            self._overlay = None
            if steps is not None and clip in steps[1:] and _chained(choice):
                self._chain_step(base, steps, clip)
                self.chooser.commit(choice["plan"])
                self._trace_chosen(chosen, "base", base["behavior"]["behavior_id"])
                return  # a step the chain perform plays
            if steps is not None and base.get("ending"):
                if self._waiting is None or self._waiting[0] != base["behavior"]["behavior_id"]:
                    self._waiting = (base["behavior"]["behavior_id"], [])
                self._waiting[1].append((choice, source, kind, blend, cause))
                self._trace_chosen(chosen, None, None)
                return  # it goes out once the renderer has played the chain to its end
            if steps is None and base is not None and base["spec"]["clip"]["id"] == clip:
                self.chooser.commit(choice["plan"])
                self._trace_chosen(chosen, "base", base["behavior"]["behavior_id"])
                return  # back on what the base layer plays
        spec = self._chosen_spec(clip, "overlay" if overlay else "base",
                                 "user" if ret is not None else source or self._source(choice), why, blend)
        # A posture bridge hands over to the chosen base, even if the source clip also
        # opens a different performance when played on its own.
        single = overlay or ret is not None or choice["kind"] == "bridge" or _chained(choice)
        chain = None if single or not self._chains() else self._chain_clip(clip)
        if chain is not None:
            self._chain_spec(spec, chain)
        restart = chain is not None and steps is not None and steps[0] == clip
        if ret is not None:
            spec["priority"] = RETURN_PRIORITY
        left = self._return_left(base) if not overlay and _chained(choice) and choice["step"] == "exit" else 0.0
        if left > 0:  # the renderer plays the return's clip out first, and the chooser's clock waits with it
            spec.update(start="after_exit", lifetime=spec["lifetime"] + left)
        if self._user_play and not overlay:
            admitted, refused = False, "user_play"
            self._trace_chosen(chosen, "base", None, spec, refused)
        elif self.busy_on(spec["type"], spec["target"], now, _key(spec)):
            admitted, refused = False, "busy"  # refused busy before and still waiting for her body: not proposed again
        elif restart:  # the same clip object would renew the one that plays: that one ends once this one may start
            self._end(base, "replaced")
            admitted, refused = self.admit(spec, s, now, self._lapsed())
            if admitted:
                self._cancel(base, "replaced", "_choose")
                admitted, refused, behavior_id = self._send(spec, s, now, self._lapsed(), chosen)
            else:
                self._restore(base["behavior"]["behavior_id"], now)
                if refused == "busy":
                    self._latch_busy(spec, now)
                if refused in GATED:
                    self._trace_chosen(chosen, None, None)
                else:
                    self._refused[refused] = self._refused.get(refused, 0) + 1
                    self._trace_chosen(chosen, "base", None, spec, refused)
        else:
            admitted, refused, behavior_id = self._send(spec, s, now, self._lapsed(), chosen)
        if ret is not None and admitted:
            self._returned.append(behavior_id)
            if not (choice.get("stage") or choice.get("toward")):  # a clip on the way to the part is not the part
                self._return_part(behavior_id, ret["part"])
            self._enter = False
        elif ret is not None:
            self.last_return["why"] = refused
            self._return_over()
        if not admitted:
            # her local reaction plays on top: its base choice goes out from its chain's start once it is over
            if refused == "local" and not overlay:
                self._refused_local.append((choice, source, kind, blend, cause))
            elif refused in LASTING:
                self.chooser.interrupt(*self._played())
            elif refused != "local":
                self.chooser.refused(choice["plan"], refused, *self._played())
        elif overlay:
            self._overlay, self._staged = clip, None
        else:
            self._new_base(now, behavior_id)
            self._base_since = self.chooser.t_s + left
            self._held = True
            if left > 0:
                self.chooser.report_playhead(clip, -left)

    def _choose_within(self, choice, source, blend, s, now, chosen):
        """A seated choice: her sit plays its own enter and loop, and a loop within it that the chooser leaves for that
        loop fades out; any other clip is a base perform within the sit. Before the chooser sits on the seat's loop its
        clips are the standing ones it plays out and the enter, and after the sit ended there is nothing to play within.
        A refused one is undone in the chooser, whose seat plays on."""
        clip, why = choice["clip"], choice["why"]
        sit = next((r for r in self.active.values() if r["behavior"]["type"] in SEATED), None)
        if self._user_play:
            self._trace_chosen(chosen, "base", None, self._chosen_spec(clip, "base", source or self._source(choice), why,
                                                                       blend), "user_play")
            self.chooser.refused(choice["plan"], "user_play")
            return
        if sit is None or not self.chooser.seated:
            self._trace_chosen(chosen, None, None)
            return
        within = self.active.get(self._within)
        if choice["kind"] == "seat":
            if choice["move"] == "loop" and within is not None and within["spec"].get("loop"):
                self._end(within, "expired")
                fade = round(min(max(WITHIN_FADE, blend or 0.0), c1.FADE_S[1]), 3)
                self._cancel(within, "expired", "_choose_within", mode="fade_out", fade_s=fade)
            self.chooser.commit(choice["plan"])
            self._trace_chosen(chosen, "base", sit["behavior"]["behavior_id"])  # the sit plays it
            return
        spec = self._chosen_spec(clip, "base", source or self._source(choice), why, blend)
        spec["within"] = sit["behavior"]["behavior_id"]
        if self.busy_on(spec["type"], spec["target"], now, _key(spec)):  # still waits since its busy refusal
            self.chooser.refused(choice["plan"], "busy")
            return
        admitted, refused, behavior_id = self._send(spec, s, now, chosen=chosen)
        if admitted:
            self._within = behavior_id
        elif refused not in LASTING:
            self.chooser.refused(choice["plan"], refused)

    def _new_base(self, now, behavior_id):
        """The chosen perform just sent as behavior_id holds the base layer; a loop is kept for the next agentd until
        the renderer would drop it unrenewed."""
        self._refused_local = []
        self._base_id = behavior_id
        record = self.active[self._base_id]
        spec = record["spec"]
        kept = {"pack": self.chooser.pack.id, "clip": spec["clip"]["id"],
                "until_ms": min(record["behavior"]["expires_at_ms"], int((now + spec["ttl_s"]) * 1000))} \
            if spec.get("loop") else None
        if kept != self._kept_base or self._unsaved:
            self._kept_base = kept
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
        body), with the playhead's blend. Nothing while her local reaction, the card table, her give-way or the
        renderer's exit from a sit holds the body, and no proposal while a chain perform the chooser plays or released
        holds the base layer or, but for a rest loop, while she gives way."""
        if self._user_play or self._table is not None or self._taken_from_chooser() \
                or self._blocked("body_locked:give_way") or any(r.get("exiting") for r in self.active.values()):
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
            if self.busy_on(spec["type"], spec["target"], now, _key(spec)):
                return
            admitted, _, behavior_id = self._send(spec, s, now, self._lapsed(), renews=base)
            if admitted:
                self._new_base(now, behavior_id)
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
        spec = self._chosen_spec(clip, "base", self._source(), "hold", blend)
        if self.busy_on(spec["type"], spec["target"], now, _key(spec)):  # it goes out at the first step after its wait
            return
        if not spec.get("rest") and self.gives_way(s):
            return  # admit refuses it until the give-way is over, at whose first step it goes out
        r = self.chooser.requested
        if r is not None and clip != r.start and clip in pack.chain(r.start) and clip not in pack.idle_bases:
            # her body left her request's loop (a reaction, the give-way, a walk): it goes on from the request's start
            self.chooser.interrupt(*self._played(), resume=True)
            return
        self._hold_at = now + HOLD_RETRY
        if not self._held:
            spec["start"] = "sync"  # after an agentd restart the renderer still plays this loop: no restart from 0
        admitted, _, behavior_id = self._send(spec, s, now, self._lapsed())
        if admitted:
            self._new_base(now, behavior_id)
            self._base_since = self.chooser.t_s
            self._held = True

    def _source(self, choice=None):
        """A chain's next, exit or source return clip after the chosen base perform that runs keeps that perform's
        source; a pick from a session event's pool is the session's. choice: None for the chooser's loop held again."""
        base = self.active.get(self._base_id)
        # A reply can be in preparation before the first audio callback. Only the base
        # and its bridge belong to that reply. Autonomous draws stay gated.
        if self._gate() == "speech":
            bases = self.chooser.pack.idle_bases
            if choice is None or choice.get("toward") in bases or choice["clip"] in bases:
                return "speech"
        if choice is not None and base is not None and _chained(choice, base["spec"]["clip"]["id"]):
            return base["spec"]["trigger"]["source"]
        if choice is not None and (choice.get("pool") or "").startswith("session."):
            return "session"
        return "speech" if self.chooser.speaking else "tick"

    def _chosen_spec(self, clip, layer, source, why, blend):
        """A perform of a chosen clip; a base loop is a rest loop when it is one of the pack's idle bases."""
        pack = self.chooser.pack
        loop = layer == "base" and pack.loop(clip)
        rest = loop and clip in pack.idle_bases
        ttl = REST_TTL if rest else LOOP_TTL
        spec = _spec("perform", None, source, why, 0, c1.LAYER_CHANNELS[layer], (), 0.5,
                     ttl if loop else pack.lengths[clip] + ONE_SHOT_WAIT)
        spec.update(clip={"id": clip}, layer=layer, chosen=True)
        if loop:
            spec.update(loop=True, ttl_s=ttl, rest=rest)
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
        # A directed move has its own handoff blend, timed by the chooser.
        # A pre-scheduled chain would use the destination's general blend instead.
        if clip in pack.landings:
            return None
        held, steps = pack.requested_loop(clip), pack.held_chain(clip)
        if held is not None:
            r, e = chooser.requested, pack.entries[held]
            if r is None or r.start != clip or r.stopping or r.owner[0] not in ("activity", "session") \
                    or e.idle_variants or pack.posture(held) != "stand":
                return None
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

    def _length(self, spec):
        """Seconds a one-shot perform plays from its start: its motion's or action's, else its clips' and their timed
        holds'; None for a loop, a chain that holds one, clips without a chooser, or any other behavior."""
        if spec["type"] != "perform" or spec.get("loop"):
            return None
        payload = spec.get("motion") or spec.get("action")
        if payload is not None:
            return payload["length_s"]
        clip = spec["clip"]
        if "hold" in clip or self.chooser is None:
            return None
        timed = clip.get("hold_s", {})
        return sum(self.chooser.pack.lengths[c] + timed.get(c, 0.0) for c in [clip["id"]] + clip.get("chain", []))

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

    def _report_cycle_end(self, clip, time_s):
        """The chooser's playhead onto the end of the cycle of clip it is at time_s into."""
        length = self.chooser.pack.lengths[clip]
        self.chooser.report_playhead(clip, max(1, round(time_s / length)) * length)

    def _chain_state(self, record, steps, body):
        """A motion_state of the chain perform's step: a step the renderer started before the chooser did moves the
        chooser's playhead there, and a cycle end or a one-shot's end of the step the chooser is on as for a chosen
        clip. Never back, and never past the hold, which the chooser leaves when its request is over."""
        if body["phase"] in ("cycle_end", "ended"):
            self._came_free()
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
            self._report_cycle_end(clip, time_s)
        elif at == on and body["phase"] == "ended" and not pack.loop(clip):
            self.chooser.report_playhead(clip, pack.lengths[clip])

    def _chain_over(self, record, phase):
        """The renderer ended the chain perform on the base layer. Completed: the chooser goes on as after its last
        step, and the choices that waited for the end go out from their chain's start (_from_start). Cancelled or
        expired: the chooser goes on from what the base layer plays."""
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
                # her think lasts until the renderer plays the turn's voice, not while it is only synthesized
                holds["speech_start"] = bool(s.get("voice_started"))
                holds["session_state"] = not s["speaking"] or s["line_id"] != behavior["turn_id"]
            if behavior["type"] == "sit" and behavior["trigger"]["event"] == "rest":
                # user_typing stands for any input here, or the quiet that let her rest being over
                holds.update(session_state=s["session"] is not None and s["state"] in ACCOMPANY + ATTEND,
                             user_typing=not self.director.resting(s, self.clock()))
            condition = next((c for c in behavior["exit"] if holds.get(c)), None)
            if condition is not None:
                self.cancel(record, "exit", "_exit", condition=condition)

    def forbidden(self, kind, target, typing):
        """A type the switches or the user's typing rule out."""
        switches, on_window = self.switches, target is not None and target["kind"] == "window"
        return kind in c1.MOVING and (switches["stay_in_place"] or typing) \
            or not switches["sit_window_top"] and (kind == "climb_window_top" or kind == "sit" and on_window) \
            or not switches["hold_window_edge"] and kind == "hold_window_edge" \
            or switches.get("bust_framing", False) and (kind in c1.MOVING or kind == "sit")

    def running_key(self, key):
        return any(_key(record["spec"]) == key for record in self.active.values())

    def busy_on(self, kind, target, now, key=None):
        """The one answer to whether her body is busy for a proposal of kind on target, of _key key or of any trigger
        when None: one was refused busy and what it waits for (_busy_wait) has not come."""
        on = (kind, json.dumps(target, sort_keys=True))
        return any(k[:2] == on and key in (None, k) and self._waits(wait, now) for k, wait in self._busy.items())

    def _busy_wait(self, now, detail=None):
        """What a proposal refused busy now waits for: while the body_state reports the block that refused it (detail)
        or a holder that takes her body, that report's end; else a sign that her body came free or another holder or
        block in the body_state, and without a body_state BUSY_FOR at most."""
        return {"until": now + BUSY_FOR, "frees": self._frees, "changes": self.body_state.read()[1],
                "block": detail if detail in c1.BODY_BLOCKS else None}

    def _waits(self, wait, now):
        state, changes = self.body_state.read()
        if state is not None and (wait["block"] in state["blocks"] or state["holder"] in TAKEN):
            return True
        if wait["frees"] != self._frees or wait["changes"] != changes:
            return False
        return state is not None or now < wait["until"]

    def _wait_busy(self, spec, now, detail=None):
        """spec was refused busy, for the body_state block detail when the renderer names one: it waits from now; what
        no longer waits is dropped."""
        self._busy = {key: wait for key, wait in self._busy.items() if self._waits(wait, now)}
        self._busy[_key(spec)] = self._busy_wait(now, detail)

    def unsupported(self, kind, target, variant=None, asked=None):
        """The one answer to whether admit refuses kind on target (as variant; asked: a perform's _asked) unsupported:
        the host's report does not let it run, or the renderer answered it unsupported for the character loaded now,
        until a capability report comes, a character or package changes or the renderer is lost."""
        return not self.capable(kind, target) or _unsupported_key(kind, target, variant, asked) in self._unsupported

    def speaking(self, s):
        """The one answer to whether her line holds: her reply is generated or spoken, or her voice is in flight."""
        return bool(s["speaking"] or s["voicing"])

    def window_state(self, window_id):
        """What a hold on window_id is keyed to (WindowScene.state)."""
        return self.window_scene.state(window_id)

    def body_taken(self):
        """The user's drag, own play or locked pose, her local reaction or the card table holds her body: with a
        body_state its holder, the user's play asked for or the table; else the user's play, the table or her local
        reaction as receipts and motion states tell."""
        state = self.body_state.read()[0]
        if state is not None:
            return state["holder"] in TAKEN or self._user_play or self._table is not None
        return self._user_play or self._table is not None or self._local_busy

    def release_stale_hold(self, held_s):
        """Ends the user's play asked for once it has held her body held_s >= LOCAL_BUSY_MAX with nothing of the
        renderer's behind it: no body_state holder that takes her body, nor without a body_state a started motion_state.
        Whether it did."""
        # the renderer starts a play within frames, and LOCAL_BUSY_MAX is how long a hold goes on without its word
        user_held_s = held_s if self._user_play_since is None else min(held_s, self.clock() - self._user_play_since)
        if user_held_s < LOCAL_BUSY_MAX or not self._user_play or self.body_state.holder in TAKEN \
                or not self.body_state.known and self._user_clip is not None:
            return False
        self._came_free()
        self._user_play_over()
        return True

    def trace_level(self, previous, level, reason):
        self.lane.write("director.level", self.trace_id(), None, {"from": previous, "to": level, "reason": reason})

    def _taken_from_chooser(self):
        """What keeps the chooser's performs off her body: with a body_state a holder that takes her body; else her
        local reaction as its motion states tell."""
        state = self.body_state.read()[0]
        if state is not None:
            return state["holder"] in TAKEN
        return self._local_busy

    def returning(self):
        """The return performance plays or waits for the chooser."""
        return self._return is not None or self._return_wait is not None

    def performing(self):
        """She walks, stands up for an asked perform (offer), or a committed perform of the chooser (_committed: her
        entrance, a greeting, a chain before its loop) plays on her base layer: no proposal of priority 1 or less cuts
        it."""
        return self._rising() or any(self._committed(r) and r["spec"].get("layer") != "overlay"
                                     for r in self.active.values())

    def _came_free(self):
        """A sign that her body came free: what was refused busy may be proposed again, but while the body_state's
        holder takes her body or the block that refused it holds."""
        self._frees += 1

    def posture(self):
        """Her body's posture: sit while she sits (_sit), else the chooser's; stand without a chooser."""
        if self._sit() is not None:
            return "sit"
        return self.chooser.posture if self.chooser is not None else "stand"

    def stance(self):
        """What her body does, for the daily brief: walk, sit_window (on a window), sit or stand."""
        with self._lock:
            holder = self.body_state.holder
            # a climb onto a window top is her seat there once the renderer seats her
            if holder not in SEATS and (holder == "walk" or any(
                    r["behavior"]["type"] in c1.MOVING and "running_at" in r for r in self.active.values())):
                return "walk"
            sit = self._sit()
            if holder == "window_seat" or sit is not None and (sit.get("target") or {}).get("kind") == "window":
                return "sit_window"
            return "sit" if self.posture() == "sit" else "stand"

    def clip_played(self, body):
        """Seconds the clip a motion_state ends played since the started one this saw; None for any other phase."""
        key = (body["origin"], body["behavior_id"], body["clip"])
        with self._lock:
            if body["phase"] == "started":
                self._clips[key] = self.clock()
                while len(self._clips) > CLIPS_OPEN:  # clips whose end never came
                    del self._clips[next(iter(self._clips))]
                return None
            began = self._clips.pop(key, None) if body["phase"] in ("ended", "expired", "rejected") else None
            return None if began is None or body["phase"] != "ended" else max(0.0, self.clock() - began)

    def _sit(self):
        """The seated behavior the renderer runs; else, while the renderer seats her itself, a plain sit without a
        behavior, within which nothing of the chooser's plays; else None."""
        sit = next((r["behavior"] for r in self.active.values() if r["behavior"]["type"] in SEATED and "running_at" in r),
                   None)
        if sit is None and self.body_state.holder in SEATS:
            return {"variant": None}
        return sit

    def offers(self, name):
        """Whether the current character plays activity `name` in an air or boss posture of its own."""
        return self.chooser is not None and self.chooser.offers(name)

    def loop_left(self):
        """Seconds until the loop her body plays next comes to a boundary (MotionChooser.loop_left); None unknown."""
        return self.chooser.loop_left() if self.chooser is not None else None

    def set_activity(self, name, mood):
        """The Director's body activity, the one whose pools the chooser draws her activity clips from; it goes in once a
        transition clip that plays has handed over (_motion)."""
        self.motion({"kind": "activity", "activity": name, "mood": mood})

    def fidget(self, mood):
        """The Director's fidget as a detour from the loop her held activity plays (MotionChooser.fidget); whether the
        chooser takes it so."""
        with self._lock:
            return self.chooser is not None and self.chooser.fidget(mood)

    def acting(self, name):
        """Whether the one-shot activity `name` waits to go in to the chooser or plays the chain the chooser drew for
        it."""
        return self.chooser is not None and (
            any(item["kind"] == "activity" and item["activity"] == name for _, item in tuple(self._intents))
            or self.chooser.acting(name))

    def submit(self, spec, s, now, lapsed=(), renews=None):
        """The Director's proposal, sent as _send sends it; one refused busy waits as one the renderer rejected busy."""
        admitted, reason, behavior_id = self._send(spec, s, now, lapsed, renews=renews)
        if reason == "busy" and renews is None:
            self._latch_busy(spec, now)
        return admitted, reason, behavior_id

    def _latch_busy(self, spec, now):
        """spec was refused busy here: it waits as one the renderer rejected busy, unless it already waits."""
        if not self.busy_on(spec["type"], spec["target"], now, _key(spec)):
            self._wait_busy(spec, now)

    def trace_refused(self, spec, reason):
        """behavior.refused of a proposal the Director held back for reason without sending it."""
        self._trace_refused(spec, reason, *self._cause(spec))

    def request_end(self, record, source):
        """The Director's chain perform record plays its clips after its hold: behavior_cancel / exit with request_end.
        It stays running here until the renderer's terminal receipt, so those clips keep her base layer."""
        self._cancel(record, "exit", source, condition="request_end")

    def cancel(self, record, reason, source, **fields):
        """record's behavior ends and gets behavior_cancel / reason with fields; source names the method in the
        trace."""
        self._end(record, reason)
        self._cancel(record, reason, source, **fields)

    def _send(self, spec, s, now, lapsed=(), chosen=None, renews=None):
        """Sends spec once admit lets it; a refused one is dropped, counted in diag(), logged and traced, and cancels
        nothing. chosen: the chooser's choice it performs, traced as motion.chosen before what became of it, whose plan
        the chooser commits once it is sent; renews: the record of the behavior it renews. A chosen perform refused busy
        waits as one the renderer rejected busy. Returns admit's answer and the behavior id it went out as, None when
        refused."""
        admitted, reason = self.admit(spec, s, now, lapsed)
        if not admitted and spec.get("chosen") and reason in GATED:
            if chosen is not None:
                self._trace_chosen(chosen, None, None)
            return admitted, reason, None
        if not admitted:
            if reason == "busy" and spec.get("chosen") and renews is None:
                self._latch_busy(spec, now)
            self._refused[reason] = self._refused.get(reason, 0) + 1
            LOG.debug("behavior %s from %s refused: %s", spec["type"], spec["trigger"]["source"], reason)
            if chosen is not None:
                self._trace_chosen(chosen, spec["layer"], None, spec, reason)
            elif "trace_turn_id" not in spec:
                self._trace_refused(spec, reason, *self._cause(spec, renews))
            return admitted, reason, None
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
        # what plays within the behavior this one renews plays on within this one
        kept = [r for r in gone if (renewal or renews is not None) and named is not None
                and r["spec"].get("within") == named["behavior"]["behavior_id"]]
        gone = [r for r in gone if r not in kept]
        if spec["priority"] <= 1 and _waits(spec) and any(self._committed(r) for r in gone):
            spec["start"] = "after_exit"  # the renderer plays the committed clip out first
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
        behavior.update({key: spec[key] for key in c1.PAYLOADS + c1.PLAY_FIELDS + c1.UNIT_FIELDS if key in spec})
        for record in gone:
            if record is not named:
                self._cancel(record, "replaced", "_send")
            self._end(record, "replaced")
        for record in kept:
            record["spec"]["within"] = record["behavior"]["within"] = behavior_id
        seq = self.publish("behavior", behavior)
        self.director.on_sent(behavior_id, spec, renewal, now)
        # what _exit compares with: speech seen on or off since it started, its own session and state, the focus window
        record = {"behavior": {"seq": seq, **behavior}, "spec": spec, "since": now, "phase": None, "outcome": None,
                  "ended": None, "state_id": state_id, "heard": _speech(s), "quiet": not _speech(s),
                  "character": self.capability_character, "trace_epoch": trace_epoch,
                  "window_id": s["window_id"], "length": self._length(spec),
                  "session": (spec["display_session"], (spec["trigger"]["event"] or "").removeprefix("session_state:"))}
        if renewal and "running_at" in named:  # a renewed sit is still the same sit down
            record["running_at"] = named["running_at"]
        if chosen is not None:
            record["plan"] = chosen["plan"]
            self.chooser.commit(chosen["plan"])
        self.active[behavior_id] = self.records[behavior_id] = record
        while len(self.records) > KEPT + len(self.active):  # the one that ended first goes
            del self.records[next(i for i in self.records if i not in self.active)]
        if chosen is not None:
            cause = self._trace_chosen(chosen, spec["layer"], behavior_id)
        if "trace_turn_id" not in spec:  # a turn's own trace takes only the turn's steps and its receipts
            renewed = renews if renews is not None else named if renewal else None
            target = spec["target"] or {}
            record["dispatched"] = self.lane.write("behavior.dispatched", trace_id, cause, {
                "behavior_id": behavior_id, "behavior_type": spec["type"], "target_kind": target.get("kind"),
                "variant": spec.get("variant"), "window_id": target.get("window_id"),
                **({"renews": renewed["behavior"]["behavior_id"]} if renewed is not None else {})})
        return True, None, behavior_id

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
        """One of the motion lane's inputs Spatial decides from, in a trace of its own; none before begin(), whose
        spatial.began carries what holds then."""
        if self._began:
            self.lane.write(kind, self.trace_id(), None, attrs)

    def _trace_chooser(self, kept):
        """Under the lock: motion.chooser of the current chooser; kept: the base loop keep() made its playhead."""
        chooser = self.chooser
        self._trace_input("motion.chooser", {
            "pack": chooser and chooser.pack.id, "seeds": chooser and dict(chooser.seeds),
            "kept": kept and {"clip": kept["clip"], "until_ms": kept["until_ms"]}})

    def _trace_observed(self, s, by):
        """Under the lock: situation.observed when what observe() says changed; by names the call that read it. No
        text: idle_s only as active or quiet (QUIET), the turn's trace only as whether there is one."""
        if not self._began:
            return
        idle, absence = s.get("idle_s"), s.get("absence")
        observed = {"fullscreen": bool(s["fullscreen"]), "user_speaking": bool(s["user_speaking"]),
                    "speaking": bool(s["speaking"]), "voicing": bool(s["voicing"]),
                    "voice_started": bool(s.get("voice_started")), "typing": bool(s["typing"]),
                    "line_id": s["line_id"], "absence_since": absence and absence["since"], "session": s["session"],
                    "state": s["state"], "needs_user": bool(s["needs_user"]), "related": list(s["related"]),
                    "window_id": s["window_id"],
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
        if why != "replaced":  # a replaced one hands her body to what replaces it
            self._came_free()
        self.director.on_dropped(record, why, self.clock())
