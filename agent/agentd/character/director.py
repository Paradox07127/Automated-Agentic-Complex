"""The Director: what her body does of her own accord. At each of Spatial's polls it finds the first level of LEVELS that
holds and acts on that level alone: the execution layer holds her body; the fullscreen give-way; the offstage stage,
where she rests as she is; the return greeting; a place she points the user to (Guide); speech; a session that needs
the user; the quiet stage's one walk to the
edge; the hard schedule, whose sleep is her rest; her routine with its answers to the user's activity, focus walks,
climbs and a nod now and then while the user types on; else idle. What it sends goes through its BodyPort, which Spatial
implements, and an intent that runs or was refused is not sent again while what decided it holds (_offer); her routine,
when it could start nothing, waits for what it saw to change (_moment). No timer paces her: her routine's needs say how
often she does what. It is the one source of her body activity: the hard schedule's, a one-shot's or her routine's,
which it gives the chooser and publishes for her face and bubble. Spatial calls every entry under its lock."""
import json
import logging
import math
from typing import Protocol

import c1
from character.behavior import POINTS
from character.character_state import INTENSITY
from character.routine import ACTS, Routine
from observation.body_state import BodyState, settled
from observation.facing_decisions import GLANCE_FACES, GLANCE_LEASE
from observation.session_focus import ACCOMPANY, ATTEND, NEEDS_USER

LOG = logging.getLogger(__name__)
SEATED = ("sit", "climb_window_top")  # types she sits in
# the window_id of the Dock or taskbar seat the shell lists (protocol/ids.json surfaces.dock_window_id)
DOCK_WINDOW_ID = 2147483647
# the priority table, highest first: each poll acts on the first level that holds (routine and idle share one row)
LEVELS = ("held", "give_way", "offstage", "returned", "guide", "speech", "attend", "quiet", "hard", "routine", "idle")
MOVES = ("attend", "quiet", "hard", "routine", "idle")  # levels at which her body may take up another activity
SHOTS = ("quiet", "routine", "idle")  # levels at which a one-shot may show over her activity
FACING = ("speech", "attend", "hard", "routine")  # levels at which a face toward the user that is due goes out
GLANCE_LEVELS = FACING + ("idle",)  # levels at which a glance at the screen goes out
HOLDING = ("wait", "guard", "fly", "sleep")  # hard activities that hold her routine back; think only names her pool
RENEW = 30.0  # accompany and sit are renewed this many seconds before they expire
LOOP_WAIT = 60.0  # seconds a routine activity's behavior outlives its most: room to end on its loop's boundary
RENEWED = ("accompany", "sit", "listen", "attend_session")
# reasons that hold a target back while its window stays as it was and the user does not move her (_place)
TARGET_GONE = c1.PHASE_REASONS["blocked"] + ("covered",)
FOCUS_SETTLE = 10.0  # seconds the focus stays on another window before a walk toward it may be drawn
AFTER_DROP_STAND = 30.0  # seconds after the user's drag of her ends in which no seated behavior starts
STILL = ("typing", "gaming", "switching")  # ActivityContext activities with no focus walk
TICK_TYPES = ("idle", "observe", "short_walk", "sit", "hold_window_edge", "climb_window_top")
EYES = ("eyes", "head")
# random tick type -> (channels, exit); hold_window_edge also takes the hand of its side
TICKED = {"idle": (("full_body",), ("speech_start",)),
          "observe": (EYES, ("focus_change", "target_gone")),
          "short_walk": (("full_body",), ("user_typing", "user_drag", "speech_start")),
          "sit": (("full_body", "contact"), ("target_gone", "user_drag")),
          "hold_window_edge": (("full_body", "contact"), ("target_gone", "user_drag")),
          "climb_window_top": (("full_body", "contact"), ("user_typing", "target_gone", "user_drag"))}
# ActivityContext activity -> the sit variant it weighs up; under any activity a sit may take any of SIT_WEIGHTS
SIT_VARIANTS = {"reading": "read", "watching_video": "tea", "editing_code": "still", "comparing_sources": "still",
                "build_failed": "still", "waiting_approval": "still"}
SIT_WEIGHTS = {"tea": 1.0, "read": 1.0, "still": 1.0, None: 1.0}  # None: the plain sit
SIT_MATCH = 4.0  # factor on the weight of the variant the activity weighs up
CLIMB_SETTLE = 1.5  # keep the nearby rim stable for at least this long
CLIMB_LEASE = 6.0  # the Companion only renews while the edge remains usable
POSTURE = ("full_body", "contact")
REST_EXITS = ("speech_start", "session_state", "user_typing", "user_drag")
TYPING_GLANCE = 3.0  # seconds her eyes and head go to the window the user starts typing in
COMPUTER_USE_GLANCE = 3.0  # seconds her eyes and head go to the window a computer-use call of the user's acts on
EDGE = {"kind": "edge", "side": "nearest"}  # where entering the quiet stage walks her
STRIDES = (0.5, 3.3)  # strides of a short walk's step; the renderer cuts them to the room on its side
RETURN_EVERY = 3  # every this many short walks, she walks back to where she began, on the stage to its front line
STAGE_SHARE = 0.25  # share of her other short walks that go to a spot of the stage: with the returns, half of them all
SPOT_ACROSS = 0.8  # how far to either side a drawn spot lies, in shares of half the ground's width at its depth
SPOT_DEPTH = 2.5  # metres behind the front line a drawn spot lies at most
SPOT_NEAR = 0.5  # metres on the ground from her within which a drawn spot is drawn once more
EDGE_PAUSE = 1.5  # seconds typing stays off before the edge walk starts
PARKED = c1.MOVING + ("hold_window_edge",)  # what her own schedule does not start from quiet entry until it ends
RETURN_FACE = 10.0  # seconds she faces the user on a return
SEATED_POSTURES = ("sit", "floor", "lie")
THINK_SPELL = (60.0, 120.0)  # seconds she thinks while a session works before a relax spell, uniform
REST_SPELL = (90.0, 180.0)  # seconds she relaxes between two think spells of a working session, uniform
# return row -> (she faces the user, the welcome: "small", "full" or None, the report gesture)
RETURN_ROWS = {"look_welcome": (True, "small", False), "look_report": (True, None, True),
               "welcome": (False, "full", False), "welcome_report": (False, "full", True)}
GUIDE = ("user", "guide")  # trigger of the guide level's behaviors: not a task's, so the quiet stage lets them on her body
GUIDE_PRIORITY = 2  # above her routine, the typing glance and any event row that ran before the guide level took over
GUIDE_EXITS = ("target_gone", "user_drag")  # her speech, the user's typing and a focus change end none of them
GUIDE_LOOK = 600.0  # seconds a look at the pointed place lasts; one that ran out goes again while the place holds
GUIDE_WALK = 60.0  # seconds a walk to the pointed window's side lasts at most
# seconds a new place's window may stay out of her window scene, or in it where it was before it moved (_moved), before
# she points from where she is: the shell adds it (its `pointed`) and reads it again only once the annotation reached it
GUIDE_SCENE = 1.0
# Her walk to the pointed place's window, in her body widths and in shares of the width she walks on her screen (the
# body_state's walk ends): none to a place nearer than NEAR, nor to one FAR or farther, nor, within one pointing, to a
# place nearer than STAY to where she stands; none either to where she would stand when that is within NEAR of her.
NEAR = 1.0
REACH = 0.5  # body heights above the top of her body box she still points to herself on a live pointing
FAR = 0.5
STAY = 0.25
# points between her body and the side of the pointed place's window she stands by: none of her is over the window, whose
# controls the shell asks her to keep clear of
GUIDE_GAP = 16
# seconds past its length a one-shot perform counts as running until the renderer's running receipt times it from its
# start: covers the host's wait for a generated motion's files and a start after the exit of what it replaces
ONE_SHOT_WAIT = 6.0
# seconds after a pointing she stood up for ends in which no seated behavior starts: the next place of the same task, a
# model's step later, finds her standing
GUIDE_STAND = 30.0
# her pack's floating unit, sent to a pointed place she cannot get to herself (_guide_walk's beyond)
UNIT_CHANNELS = ("companion",)
UNIT_EXITS = ("target_gone",)
UNIT_TTL = 30.0  # seconds a unit is out for one place at most, its ttl_s and lifetime: c1.UNIT_TTL_S's most
UNIT_RENEW = 5.0  # seconds before its time a unit at a place that still holds is renewed
INK_TTL = 30.0  # ttl_s and lifetime of her ink chain; renewed while it has under its clips after the hold plus UNIT_RENEW
UNIT_POINT_HOLD = 1.0  # seconds of a unit's point once it arrived, after which it stays until called back or its time
UNIT_PRESS_HOLD = 0.3  # seconds of a press's hold: c1.UNIT_HOLD_S's least


def _spec(kind, target, source, event, priority, channels, exits, intensity, lifetime, display_session=None,
          turn_id=None, variant=None):
    spec = {"type": kind, "target": target, "trigger": {"source": source, "event": event},
            "display_session": display_session, "turn_id": turn_id, "priority": priority, "channels": list(channels),
            "exit": list(exits), "intensity": intensity, "lifetime": lifetime}
    if kind == "sit" and variant is not None:
        spec["variant"] = variant
    return spec


def _key(spec):
    """Behaviors with the same key are one: a repeat is not sent again."""
    return (spec["type"], json.dumps(spec["target"], sort_keys=True), spec["trigger"]["source"],
            spec["trigger"]["event"], spec["display_session"], spec["turn_id"], spec.get('facing_yaw'),
            spec.get("layer"), json.dumps(spec.get("clip"), sort_keys=True), spec.get("act"))


def _asked(spec):
    """What a perform asks the renderer to play, as payload:id (`clip:wave`, `action:...`, `motion:gm-...`); None for
    any other behavior."""
    if spec["type"] != "perform":
        return None
    return next(f"{key}:{spec[key]['id']}" for key in c1.PAYLOADS if key in spec)


def _speech(s):
    """The user speaks or the character's voice is in flight (exit speech_start / speech_end)."""
    return s["user_speaking"] or s["voicing"]


def sit_variant(activity, rng):
    """A sit's variant drawn by SIT_WEIGHTS, the one the activity names weighed up; drawn with uniform."""
    matched = SIT_VARIANTS.get(activity)
    order = sorted(SIT_WEIGHTS, key=lambda v: v != matched)
    weights = [SIT_WEIGHTS[v] * (SIT_MATCH if v == matched else 1.0) for v in order]
    point = rng.uniform(0, sum(weights))
    for variant, weight in zip(order, weights):
        point -= weight
        if point < 0:
            return variant
    return order[-1]


def _target_key(kind, target):
    """A blocked target's scope: the type on that target, a window's side included, and any spot of the stage as one."""
    if target is not None and target["kind"] == "stage":
        return kind, "stage"
    return kind if target is None else (kind, json.dumps(target, sort_keys=True))


def _needs_user(s):
    """Whether the focus session needs the user: SessionFocus's needs_user, which follows its state at once."""
    return s["session"] is not None and s["needs_user"]


def _apart(stage, spot):
    """Metres on the ground from where she stands to spot, a stage target; stage: the body_state's."""
    half = stage["width_m"] / 2 * (stage["z0_m"] + spot["depth"]) / stage["z0_m"]
    return math.hypot(spot["across"] * half - stage["x_m"], spot["depth"] - stage["depth_m"])


def _window_of(target):
    """The window target is on, None for none."""
    return target.get("window_id") if target is not None else None


def _identity(spec):
    """An intent's identity: its type, the activity or event that asks for it, its target and its variant."""
    return spec["type"], spec["trigger"]["event"], _target_key(spec["type"], spec["target"]), spec.get("variant")


def _relocates(kind, target):
    """A behavior that takes her somewhere else: a walk, a climb, a window edge hold, a sit on a window."""
    return kind in PARKED or kind == "sit" and target is not None


def _guided(record):
    """Whether record's behavior is one the guide level sent."""
    trigger = record["spec"]["trigger"]
    return (trigger["source"], trigger["event"]) == GUIDE


def _spot(scene, place):
    """Where a pointed place is: (its middle {x, y, display_id} in the scene's global points, its window in the scene),
    or None when the scene does not list its window, near her or pointed. The place's rect is window-local from the
    window's top left."""
    listed = [*(scene or {}).get("windows", ()), *(scene or {}).get("pointed", ())]
    window = next((w for w in listed if w["window_id"] == place["window_id"]), None)
    if window is None:
        return None
    frame, rect = window["frame"], place["rect"]
    down = rect["y"] + rect["height"] / 2
    return {"x": round(frame["x"] + rect["x"] + rect["width"] / 2, 1),
            "y": round(frame["y"] + (down if scene["y_down"] else frame["h"] - down), 1),
            "display_id": window["display_id"]}, window


def _moved(scene, window, place):
    """Whether the scene has window where it no longer is: its frame does not hold the place's middle by the window
    bounds the place's observation gave, if it gave any. Those run y down from the main display's top, so a scene whose y
    runs up is checked on x alone."""
    bounds = place["target"].get("bounds")
    if bounds is None:
        return False
    frame, rect = window["frame"], place["rect"]
    x, y = bounds["x"] + rect["x"] + rect["width"] / 2, bounds["y"] + rect["y"] + rect["height"] / 2
    return not frame["x"] <= x <= frame["x"] + frame["w"] \
        or scene["y_down"] and not frame["y"] <= y <= frame["y"] + frame["h"]


def _spot_rect(scene, window, rect):
    """A pointed place's window-local rect as a C1 rect target in the scene's global points, converted as _spot converts
    its middle: x, y the corner nearest the origin, the top left where y runs down and the bottom left where it runs up."""
    frame = window["frame"]
    near = rect["y"] if scene["y_down"] else frame["h"] - rect["y"] - rect["height"]
    return {"kind": "rect", "x": round(frame["x"] + rect["x"], 1), "y": round(frame["y"] + near, 1),
            "w": rect["width"], "h": rect["height"], "display_id": window["display_id"]}


def _same_place(a, b):
    """Whether two pointed places are one, whatever Guide says of an act on it."""
    return {k: v for k, v in a.items() if k != "act"} == {k: v for k, v in b.items() if k != "act"}


class BodyPort(Protocol):
    """What the Director reads of the behaviors that run and how it sends and ends them; Spatial implements it."""
    active: dict  # behavior_id -> record of a behavior that still runs, oldest first; read only
    records: dict  # behavior_id -> record, of the ones that run and the latest that ended; read only
    capabilities: dict | None  # the host's report; None before the first one
    switches: dict  # the behavior switches
    body_state: BodyState  # the renderer's latest body_state, whose places her routine's targets are drawn among
    window_scene: "WindowScene"  # its last scene: her body and the windows near her; read only
    chooser: "MotionChooser | None"  # the current character's, whose pack her point is read from; read only

    def stage(self):
        """user_now's stage: offstage, quiet, normal or engaged."""

    def submit(self, spec, s, now, lapsed=(), renews=None):
        """Sends spec once admit lets it: (admitted, admit's reason, the behavior id it went out as or None)."""

    def cancel(self, record, reason, source):
        """record's behavior ends and gets behavior_cancel / reason; source names the method in the trace."""

    def request_end(self, record, source):
        """record's chain perform plays its clips after its hold; it runs on until the renderer's terminal receipt."""

    def wake(self):
        """Ask for a poll outside the caller's locks, without waiting for the next routine tick."""

    def end_units(self):
        """Each dispatch_unit that runs ends with behavior_cancel / expired now; from any thread, under its own lock."""

    def capable(self, kind, target, variant=None):
        """Whether the host's report lets kind on target (as variant) run."""

    def forbidden(self, kind, target, typing):
        """Whether the switches or the user's typing rule kind on target out."""

    def unsupported(self, kind, target, variant=None, asked=None):
        """Whether admit refuses kind on target (as variant; asked: a perform's _asked) unsupported: the host's report
        rules it out, or the renderer answered it unsupported for the character loaded now."""

    def speaking(self, s):
        """Whether her line holds on observe()'s s: her reply is generated or spoken, or her voice is in flight."""

    def gives_way(self, s):
        """Whether she gives way now on observe()'s s: over a fullscreen app, or to a window that covers or just
        covered her."""

    def window_state(self, window_id):
        """What a hold on window_id (None: on no window) is keyed to: the window's revision, which a move, a close or
        its focus again changes, and the user's moves of her."""

    def busy_on(self, kind, target, now, key=None):
        """Whether a proposal of kind on target, of _key key or of any trigger when None, was refused busy and still
        waits for her body to come free."""

    def trace_refused(self, spec, reason):
        """Writes behavior.refused for spec, which the Director held back for reason without proposing it."""

    def running_key(self, key):
        """Whether a behavior with that _key runs."""

    def body_taken(self):
        """Whether the user's drag or own play or her local reaction holds her body."""

    def returning(self):
        """Whether her return greeting plays or waits to."""

    def performing(self):
        """Whether a one-shot perform of the chooser, such as her entrance, or a chain perform before its loop plays on
        her base layer, or she stands up for an asked perform: no walk, sit or other proposal of priority 1 or less
        replaces it."""

    def posture(self):
        """Her body's posture: sit while a seated behavior runs, else the chooser's."""

    def offers(self, name):
        """Whether the current character plays activity `name` in an air or boss posture of its own."""

    def loop_left(self):
        """Seconds until the loop her body plays next comes to a boundary; None when no loop is known."""

    def set_activity(self, name, mood):
        """Gives the chooser her body activity."""

    def fidget(self, mood):
        """Asks the chooser for a fidget as a detour from the loop her held activity plays and back to it; whether it
        takes it so."""

    def acting(self, name):
        """Whether the one-shot activity `name` waits to go in to the chooser or plays the chain it drew for it."""

    def gesture(self, intent):
        """The chooser's clip for intent over her upper body while her base loop plays on; nothing when she is not
        standing on an idle loop the chooser is free to leave, or the pack maps no clip to intent."""

    def face_user(self, s, face):
        """Sends observe()'s face toward the user that is due once admit lets it run now."""

    def release_stale_hold(self, held_s):
        """Ends a hold on her body that nothing of the renderer's has backed for held_s seconds; whether it did."""

    def trace_level(self, previous, level, reason):
        """Writes director.level: the level of LEVELS a poll acts on changed from previous (None: the first) for
        reason."""


class Director:
    def __init__(self, port, rng, routine, state, interaction):
        """port: the BodyPort her behaviors go out through. rng: what her own draws come from, in Spatial's order.
        routine: her Routine, which picks the random tick's behavior and how long it lasts; None gives her one that
        draws from rng. state: her CharacterState, told what she does and weighing the random tick; None leaves it
        out."""
        self.port, self.rng = port, rng
        self.routine = routine if routine is not None else Routine(rng=self.rng)
        self.interaction = interaction
        self.state = state
        self.parked = lambda on: None  # told True when she becomes parked at an edge, False when that ends
        # told once per pointed place (guided's) when she stands looking at it, and with on_way as she sets out for it or
        # her unit goes there; with unit once her unit stands there, or with why too once it will not get there
        self.arrived = lambda place, on_way=False, unit=False, why=None: None
        self._rows = set()  # behavior ids the event rows sent and that still run
        # {name, ids, end}: the routine activity she plays, the behaviors it sent for it and, once its time is up, the
        # clock time of the loop boundary it ends at
        self._plan = None
        self._loop_end = None  # that end, while the last poll waits for it (on_loop)
        self._facts = None  # the last poll's facts, which her routine reads on the motion clock (on_loop)
        # (the _moment her routine could start nothing in, the draw refused busy or None); it tries again once that
        # moment changes or her body is free for that draw
        self._waiting = None
        # scope -> (key, why, context): an intent in scope is held back while its _key is key (any when None) and what
        # held when it was latched for why still holds (_lasts). Scopes: ("sent", slot) of the row or rest sent for its
        # inputs, ("intent", _identity) and ("target", _target_key) of a blocked target
        self._latched = {}
        self.level = None  # the level of LEVELS the last poll acted on
        self._level_since = None  # clock time of the poll that came to it
        self._window_climb = None  # ((id, generation), first seen, last seen)
        self._focus = None  # {window_id, since, moved}: the focus run; moved None until it stays FOCUS_SETTLE
        self._settled = None  # window id of the last focus run that stayed FOCUS_SETTLE
        self._edge = None  # from quiet entry until it ends: {pending, walk: the edge walk's id or None, parked}
        self._typing_off = -math.inf  # clock time typing was last seen off after being on
        self._dropped_at = -math.inf  # clock time the user's last drag of her ended
        self._steps = 0  # short walk steps that ran
        # the next short walk's step or stage target, kept until one runs: a target that changed at each poll would never
        # match the one refused busy or blocked
        self._step = None
        # facts() -> the behavior snapshot (the server's situation()) her body activity is decided on; behavior: her
        # Behavior, which publishes it with her mood. Without facts she has no body activity.
        self.facts, self.behavior = None, None
        # motion.ambient's Ambient: ticked at each poll with facts, asked for a library motion at a restless fidget
        self.ambient = None
        self.activity = None  # the body activity she shows
        self._given = self._shown = None  # (activity, mood) last given to the chooser, last published
        self._one_shot = None  # {name, mood, cause, detour: BodyPort.fidget took it} while a one-shot shows
        self._fidget_owed = False  # the renderer rejected the library motion of her last fidget: the next trigger is the pack's
        self._spell = None  # {name: think or relax, until} while a session works
        self._asleep = False  # the last poll's hard schedule was sleep
        self._meeting = False  # the last poll's facts had the user in a meeting or sharing their screen
        self._asked = None  # the place Guide last said she points the user to, or None
        # while she points: {place, since: clock time it came, first: no place came before it in this pointing, walked,
        # pointed: her walk and her point went out for it, beyond: she cannot get there herself, unit: None until her
        # unit is tried for it, then the behavior id of the one that went, or False for none}
        self._guiding = None
        self._no_unit = False  # the renderer answered no_unit since the chooser came: no unit goes
        # {sit: the record of the seat the guide level ended, stood: she stands since} while places are pointed to
        self._rose = None
        self._ink = None  # the behavior id of her ink chain while it holds its loop
        self._stand_until = -math.inf  # clock time until which no seated behavior starts (GUIDE_STAND)
        self._computer_use = {}  # app, casefolded -> the window of her last glance for a computer-use call on it
        self._glance = None  # the behavior id of her glance's observe, or None

    def guided(self, place):
        """Guide.on_change, from its thread: the place she points the user to, {window_id, rect (window-local),
        target} and act True for an act's, or None once there is none; the next poll acts on it. None calls her unit
        back at once, as no poll runs while she is hidden."""
        previous, self._asked = self._asked, place
        if place is None:
            self.port.end_units()
        if previous != place and any(p and p.get("gesture") for p in (previous, place)):
            # Only schedule the normal poll. Never do a synchronous poll under Guide's callback lock.
            self.port.wake()

    def guide_scene(self, previous, scene):
        """The shell can bring a distant marked window into the scene after the mark was published."""
        place = self._asked
        if not place or not place.get("gesture") or scene is None:
            return
        found = _spot(scene, place)
        if found and not _moved(scene, found[1], place):
            old = _spot(previous, place)
            if not old or _moved(previous, old[1], place):
                self.port.wake()

    def pointing(self):
        """Whether Guide has a place she points the user to, taken up by a poll or still waiting for one."""
        return self._asked is not None

    def set_interaction(self, interaction):
        """The preset of the random tick, wandering and focus walks from now on; False when it is already the one."""
        if interaction is self.interaction:
            return False
        self.interaction = interaction
        return True

    def window_climb(self, target, now):
        """A geometry-only hint from the current desktop, with a short lease and no persistent state."""
        if target is None:
            self._window_climb = None
            return
        key = (target["window_id"], target["generation"])
        previous = self._window_climb
        first = previous[1] if previous and previous[0] == key and now - previous[2] <= CLIMB_LEASE else now
        self._window_climb = (key, first, now)

    def dropped(self, now):
        """The user let go of her: for AFTER_DROP_STAND no seated behavior starts (_held, _free)."""
        self._dropped_at = now

    def reset(self):
        """A new chooser: the window climb hint of the last one is gone, the one-shot it played is over, it and her
        state get her activity at the next poll, and its unit may go."""
        self._window_climb = None
        self._given = self._shown = self._one_shot = None
        self._no_unit = False

    def forget(self):
        """What she proposed starts over: a row or rest that still holds is sent again at the next poll, and every
        refusal but a blocked target's and her routine may be tried again."""
        self._latched = {scope: latch for scope, latch in self._latched.items() if scope[0] == "target"}
        self._waiting = None

    def stage_event(self, name):
        """A user_now stage.* event: entering quiet asks for one walk to the nearest free edge; any other stage ends
        the parking and leaves an edge walk in flight to finish. A target on no window blocked on the last stage may be
        tried again."""
        if self._edge is not None and self._edge["parked"]:
            self.parked(False)
        self._latched = {scope: latch for scope, latch in self._latched.items()
                         if scope[0] != "target" or _window_of(latch[2][0]) is not None}
        self._edge = {"pending": True, "walk": None, "parked": False} if name == "stage.quiet" else None

    def return_activity(self, row):
        """What a return row (RETURN_ROWS) plays: the face toward the user as (yaw, reason, hold seconds), None for
        none; the welcome; whether the report gesture follows."""
        look, welcome, report = RETURN_ROWS[row]
        return (0.0, "the user came back", RETURN_FACE) if look else None, welcome, report

    def diag(self):
        """/diag/state `behavior`'s parking at the edge."""
        return {"parked": bool(self._edge and self._edge["parked"]),
                "edge_pending": bool(self._edge and self._edge["pending"])}

    def on_sent(self, behavior_id, spec, renewal, now):
        """spec went out as behavior_id; renewal: it renews her sit on the same target. Her state counts what she does,
        not each clip the chooser plays."""
        if self.state is not None and not spec.get("chosen"):
            if renewal:
                self.state.advance(now)
            else:
                self.state.on_event("behavior_sent", behavior_id=behavior_id, type=spec["type"], priority=spec["priority"])

    def on_dropped(self, record, why, now):
        """agentd stopped counting record's behavior as running, for why (Spatial._end): a walk, sit or climb a window
        covered keeps its target from being chosen again while that window stays as it was (_place), as a blocked one;
        a row or rest that ran out unrenewed is sent again while it holds. A replaced row stays hers until the renderer
        ends it, as a rejected replacement leaves it running (Spatial._restore)."""
        if why != "replaced":
            self._rows.discard(record["behavior"]["behavior_id"])
        if why == "covered" and record["behavior"]["target"] is not None:
            self._latch(record["spec"], why)
        if why == "expired":
            self._unsend(record)

    def on_ended(self, record, reason, now):
        """The renderer ended record's behavior for its receipt's reason, told once Spatial has taken that receipt: her
        state hears it ended, a rejected renewal hands her plan and rows back to the behavior it renews, which runs on
        (Spatial._restore), a row or rest the renderer rejected, blocked, lost or let run out is sent again while it
        holds, her routine's activity whose behavior was rejected or blocked never ran (Routine.withdraw), a seat on a
        window that a window covered keeps that target back as a covered walk does, a library motion rejected in a
        restless fidget's place leaves that fidget to the pack (_trigger), and the edge walk's
        end parks her unless it was lost or rejected busy, which sends it again."""
        behavior_id, outcome = record["behavior"]["behavior_id"], record["outcome"]
        target = record["behavior"]["target"]
        if target is not None and target == self._step and target["kind"] == "stage" and outcome == "blocked":
            self._step = None
        elif target is not None and target["kind"] == "step" and outcome == "blocked" and self._step \
                and self._step["kind"] == "step":
            self._step = {**self._step, "side": "left" if target["side"] == "right" else "right"}  # no room on that side
        elif target is not None and (target["kind"] == "step" or target == self._step) and outcome != "rejected":
            self._steps += 1
            self._step = None
        if self.state is not None and record["state_id"] is not None:
            self.state.on_event("behavior_ended", behavior_id=record["state_id"],
                                type=record["behavior"]["type"], outcome=outcome)
        row = behavior_id in self._rows
        self._rows.discard(behavior_id)
        renewed = self.port.records.get(record["behavior"]["replaces"])
        if outcome == "rejected" and renewed is not None and _key(renewed["spec"]) == _key(record["spec"]):
            old = renewed["behavior"]["behavior_id"]
            if row:
                self._rows.add(old)
            if self._plan is not None and behavior_id in self._plan["ids"]:
                self._plan["ids"] = [old if i == behavior_id else i for i in self._plan["ids"]]
        if outcome in ("rejected", "blocked", "lost", "expired"):
            self._unsend(record)
        if outcome in ("rejected", "blocked") and self._plan is not None and behavior_id in self._plan["ids"]:
            self.routine.withdraw(self._plan["name"])
        if outcome == "rejected" and record["spec"]["trigger"]["source"] == "tick" and "motion" in record["spec"]:
            self._fidget_owed = True
        target = record["behavior"]["target"]
        if outcome == "interrupted" and reason == "covered" and record["behavior"]["type"] in SEATED \
                and target is not None:
            self._latch(record["spec"], "covered")  # a window covered her seat on it
        edge = self._edge
        if edge is not None and edge["walk"] == behavior_id:
            edge["walk"] = None
            if outcome == "lost" or outcome == "rejected" and reason == "busy":
                edge["pending"] = True  # it never walked: it goes once her body is free
            else:
                edge["parked"] = True
                self.parked(True)
        if record["behavior"]["type"] == "dispatch_unit":
            self._unit_ended(record, reason)

    def _unit_ended(self, record, reason):
        """The renderer ended record's dispatch_unit: no_unit keeps every unit back until the next chooser; the one out
        for the pointed place that ended, or its renewal the renderer rejected, which leaves it out, leaves the place to
        her as without a unit; but done, an act waiting there goes."""
        outcome, guiding = record["outcome"], self._guiding
        if outcome == "blocked" and reason == "no_unit":
            self._no_unit = True
        if guiding is None or guiding["unit"] != record["behavior"]["behavior_id"]:
            return
        renewed = record["behavior"]["replaces"]
        if outcome == "rejected" and renewed in self.port.active:
            guiding["unit"] = renewed
            return
        guiding["unit"] = False
        if outcome != "done":
            self.arrived(guiding["place"], unit=True, why=reason or outcome)
        elif guiding["place"].get("act"):  # its press was her part of the act: she adds no walk or point while the box lingers
            guiding["walked"] = guiding["pointed"] = True

    def on_unit(self, record, phase):
        """The renderer's unit_state of record's dispatch_unit: once the one out for the pointed place arrived there, an
        act waiting there goes."""
        guiding = self._guiding
        if phase == "arrived" and guiding is not None and guiding["unit"] == record["behavior"]["behavior_id"]:
            self.arrived(guiding["place"], unit=True)

    def _unsend(self, record):
        """record's behavior, a row or rest sent for its inputs, no longer runs: it may be sent again."""
        for slot in ("row", "rest"):
            latch = self._latched.get(("sent", slot))
            if latch is not None and latch[0] == _key(record["spec"]):
                del self._latched[("sent", slot)]

    def on_blocked(self, record, reason, s, now):
        """The renderer answered record's behavior blocked / reason: its target is not chosen again while its window
        stays as it was (_place), and while her routine has her body one still running gets a random tick's behavior in
        its place, of its type when it can be."""
        self._latch(record["spec"], reason)
        if self.level in ("routine", "idle") and self._level(s) == "routine" \
                and record.get("ended") is None and not self.port.performing():
            spec = self._pick(s, now, "receipt", f"blocked:{reason}", record["behavior"]["type"])
            if spec is not None:
                self._offer(spec, s, now)

    def poll(self, s, now, facts=None):
        """One poll's body decisions on observe()'s s, once Spatial has ended what ran out; facts: what facts() read
        for this poll, None without it. Only the first level of LEVELS that
        holds acts; seated, a level above her routine or a hard think keeps her sit. Her routine's needs take the time
        since the last poll as she spent it."""
        self._loop_end = None
        self._follow_guide(now)
        sitting = any(r["behavior"]["type"] in SEATED for r in self.port.active.values())
        self.routine.advance(now, sitting, away=facts is not None and facts["presence"] == "afk",
                             rate=self.interaction.need_rate, typing=s["typing"])
        if s["typing"]:
            self._typing_off = None
        elif self._typing_off is None:
            self._typing_off = now
        seated = self.port.posture() in SEATED_POSTURES
        if facts is not None:  # the need of the user and fullscreen as this poll's levels read them
            facts = {**facts, "needs_user": _needs_user(s), "fullscreen": s["fullscreen"]}
        self._facts = facts
        previous, stale = self.level, None
        above = self._level(s)
        if above == previous == "held" and self.port.release_stale_hold(now - self._level_since):
            above, stale = self._level(s), "stale_hold"
        # a level above the hard schedule starts no guard or fly; one that holds goes on
        hard = None if facts is None else self._spell_of(
            self.routine.hard(now, facts, seated, self.port.offers, start=above == "routine"), now)
        self._asleep = hard is not None and hard[0] == "sleep"
        self._meeting = facts is not None and facts["meeting"]
        rest = self._posture(s, now)
        event = self._event(s, seated)
        if event is None:
            self._latched.pop(("sent", "row"), None)
        if rest is None:
            self._latched.pop(("sent", "rest"), None)
        self.level = level = "hard" if above == "routine" and hard is not None and hard[0] in HOLDING else above
        if level in FACING and s.get("face_user") is not None:
            self.port.face_user(s, s["face_user"])
        if level == "give_way" and self.port.stage() != "offstage":
            aside = self._guiding is not None and self._guiding["place"].get("gesture") == "live"
            if aside:
                self._guide_aside(s, now)
            if not aside or event is None or not set(event["channels"]) & set(EYES):
                self._row(event, s, now)
        elif level in ("give_way", "offstage"):  # her seat holds, and nothing else is sent or renewed
            self._renew(s, now, (rest,), seated)
        elif level == "guide":
            self._renew(s, now, (rest,), seated)
            self._guide(s, now)
        elif level == "speech":
            self._renew(s, now, (event, rest), seated)
            self._row(event, s, now)
        elif level in ("attend", "quiet", "hard"):
            self._renew(s, now, (event, rest), seated)
            self._row(event, s, now)
            if level == "quiet":
                self._edge_walk(s, now)
            edge = self._edge
            # on the quiet stage she rests once the walk to the edge is over, and once a one-shot of hers played out
            if rest is not None and not self.port.performing() \
                    and (level != "quiet" or edge is None
                         or not edge["pending"] and edge["walk"] not in self.port.active):
                self._offer(rest, s, now, "rest")
            if not seated:  # her routine starts nothing, but what it plays ends at its time
                self._follow_routine(s, now, True, facts, seated)
        elif level == "routine":
            thinking = hard is not None and seated  # a hard think: she thinks in her seat
            self._renew(s, now, (event,), thinking)
            self._row(event, s, now)
            self._focus_walk(s, now)
            if not self._climb_from_cover(s, now):
                self._follow_routine(s, now, False, facts, seated, thinking)
            self._typing_nod(s, now)
            # a climb onto the window she stands behind is her own as well
            if self._plan is None and not any(r["spec"]["trigger"]["source"] == "tick"
                                              for r in self.port.active.values()):
                self.level = "idle"
        if self.level != previous:
            self._level_since = now
            self.port.trace_level(previous, self.level, stale or self._why(s, hard))
        if facts is not None:
            self._show(s, now, facts, hard)
            if self.ambient is not None:
                self.ambient.tick(s, facts, self.level)

    def _spell_of(self, hard, now):
        """The hard activity in spells: a working session's think is THINK_SPELL of think, then REST_SPELL of relax, in
        turn, think first; any other hard activity ends the run of spells."""
        if hard != ("think", "session_busy"):
            self._spell = None
            return hard
        spell = self._spell
        if spell is None or now >= spell["until"]:
            name = "relax" if spell is not None and spell["name"] == "think" else "think"
            seconds = self.rng.uniform(*(REST_SPELL if name == "relax" else THINK_SPELL))
            spell = self._spell = {"name": name, "until": now + seconds}
        return ("relax", "session_rest") if spell["name"] == "relax" else hard

    def _level(self, s):
        """The first level of LEVELS above the hard schedule that holds now, else routine."""
        stage = self.port.stage()
        if self.port.body_taken():
            return "held"
        if self.port.gives_way(s):
            return "give_way"
        if stage == "offstage":
            return "offstage"
        if self.port.returning():
            return "returned"
        if self._guiding is not None:
            return "guide"
        if _speech(s) or self.port.speaking(s):
            return "speech"
        if _needs_user(s):
            return "attend"
        if stage == "quiet":
            return "quiet"
        return "routine"

    def _why(self, s, hard):
        """What makes self.level hold, as director.level names it."""
        level = self.level
        if level == "give_way":
            return "fullscreen" if s["fullscreen"] else "give_way"
        if level == "speech":
            return next(key for key in ("user_speaking", "voicing", "speaking") if s[key])
        if level == "hard":
            return f"{hard[0]}:{hard[1]}"
        if level == "routine":
            return "routine" if self._plan is None else "routine:" + self._plan["name"]
        return {"held": "body_taken", "offstage": "stage", "quiet": "stage", "returned": "return", "guide": "pointing",
                "attend": "needs_user", "idle": "nothing_runs"}[level]

    def _row(self, event, s, now):
        """Sends the event row that holds now, once per run of it; a row that no longer holds owns nothing: the row
        that follows it ends it, whatever its priority."""
        if event is None:
            return
        lapsed = [r for r in self.port.active.values() if r["behavior"]["behavior_id"] in self._rows]
        admitted, _, behavior_id = self._offer(event, s, now, "row", lapsed)
        if admitted:
            self._rows.add(behavior_id)

    def _offer(self, spec, s, now, slot=None, lapsed=()):
        """Sends spec through the port unless a behavior with its key runs, the renderer does not run it or a latch
        holds it back; slot names the row or the rest, sent once per run of it. A refusal latches spec by its reason
        (_latch). submit's answer, or (False, why it was held back, None)."""
        why = self._held(spec, s, now, slot)
        if why is not None:
            if why == "running" and slot is not None:
                self._latched[("sent", slot)] = (_key(spec), "sent", None)
            return False, why, None
        admitted, reason, behavior_id = self.port.submit(spec, s, now, lapsed)
        if admitted and slot is not None:
            self._latched[("sent", slot)] = (_key(spec), "sent", None)
        elif not admitted:
            self._latch(spec, reason)
        return admitted, reason, behavior_id

    def _held(self, spec, s, now, slot=None):
        """Why spec may not be sent now, or None."""
        kind, target, variant = spec["type"], spec["target"], spec.get("variant")
        if self.port.running_key(_key(spec)):
            return "running"
        if self.port.unsupported(kind, target, variant, _asked(spec)):
            return "unsupported"
        if self.port.busy_on(kind, target, now, _key(spec)):
            return "busy"
        if kind in SEATED and now - self._dropped_at < AFTER_DROP_STAND:
            return "dropped"
        if kind in SEATED and now < self._stand_until:
            return "stood"
        scopes = [("sent", slot)] if slot is not None else []
        scopes += [("intent", _identity(spec)), ("target", _target_key(kind, target))]
        for scope in scopes:
            latch = self._latched.get(scope)
            if latch is None:
                continue
            key, why, context = latch
            if key in (None, _key(spec)) and self._lasts(why, context, s):
                return why
            del self._latched[scope]
        return None

    def _latch(self, spec, reason):
        """Holds spec back by the reason it was refused, until that reason clears: a blocked target while its _place
        stays; busy and unsupported while the port's busy_on and unsupported hold; any other reason while its key is
        the same and the reason lasts (_lasts)."""
        kind, target = spec["type"], spec["target"]
        if reason in ("busy", "unsupported"):
            return
        if reason in TARGET_GONE:
            # A window's state never comes back once it changed, so a hold on a window that no longer lasts is dropped.
            self._latched = {scope: latch for scope, latch in self._latched.items() if scope[0] != "target"
                             or _window_of(latch[2][0]) is None or self._lasts(latch[1], latch[2], None)}
            self._latched[("target", _target_key(kind, target))] = (None, reason, (target, self._place(target)))
            return
        context = {"switch_off": dict(self.port.switches), "stage": self.port.stage()}.get(reason)
        if reason == "stage":
            LOG.warning("%s from %s refused on stage %s past the priority table", kind, spec["trigger"]["source"],
                        context)
        self._latched[("intent", _identity(spec))] = (_key(spec), reason, context)

    def _place(self, target):
        """What a hold on target is keyed to: the state of its window; for a target on no window the user's moves of
        her and where the body_state says she can go, its walk ends aside, and for a stage target the stage's size,
        which her display and scale set and her own walks leave."""
        window_id = _window_of(target)
        if window_id is not None:
            return self.port.window_state(window_id)
        places = self.port.body_state.places
        if places is None:
            return self.port.window_state(None), None
        stage = places.get("stage") if target is not None and target["kind"] == "stage" else None
        size = stage and {k: v for k, v in stage.items() if k not in ("x_m", "depth_m")}
        return self.port.window_state(None), settled(places), size

    def _lasts(self, why, context, s):
        """Whether what refused an intent for why still holds (context: what held then): user_play and local while her
        body is taken, speech and posture while anyone speaks, switch_off until the switches change, typing while it
        holds, stage until it changes, a blocked or covered target while its _place stays; any
        other while the same intent is offered."""
        if why in TARGET_GONE:
            return self._place(context[0]) == context[1]
        if why in ("user_play", "local"):
            return self.port.body_taken()
        if why in ("speech", "posture"):
            return _speech(s) or self.port.speaking(s)
        if why == "switch_off":
            return self.port.switches == context
        if why == "typing":
            return bool(s[why])
        if why == "stage":
            return self.port.stage() == context
        return True

    def _show(self, s, now, facts, hard):
        """Her body activity: the hard schedule's, else her routine's or her default (relax while the user is there,
        else idle), with a one-shot over it once its trigger fires at a level of SHOTS, until the chooser has played the
        chain it drew for it or drew none; a level above them ends it. The chooser gets it each time it changes at a
        level of MOVES, but for a fidget it plays as a detour of her held loop (BodyPort.fidget), and her Behavior
        publishes it with her mood each time it changes."""
        if hard is not None:
            name, cause = hard
        else:
            act = self._plan and ACTS.get(self._plan["name"])
            name = act.activity if act and act.activity else "relax" if facts["presence"] == "active" else "idle"
            cause = "routine:" + self._plan["name"] if act and act.activity else "default"
        mood = self.behavior.mood()
        shot = self._one_shot
        if shot is not None and (self.level not in SHOTS or not self.port.acting(shot["name"])):
            if shot["name"] == "yawn" and self.level in SHOTS:  # it played out, not cut by a level above
                self.routine.yawned()
            shot = self._one_shot = None  # her sustained activity shows for a poll before another one-shot
        elif shot is None and self.level in SHOTS:
            shot = self._trigger(s, now, name, hard is None)
        given = (name, mood)
        if shot is not None:
            name, mood, cause = shot["name"], shot["mood"], shot["cause"]
            if not shot["detour"]:
                given = (name, mood)
        label = (name, mood)
        if given != self._given and self.level in MOVES:
            self._given = given
            self.port.set_activity(*given)
        if label != self._shown:
            previous, self._shown = self._shown and self._shown[0], label
            reason = "hard_rule" if hard is not None and shot is None else "rules"
            self.behavior.show(name, mood, reason, cause, previous)
        self.activity = name

    def _trigger(self, s, now, sustained, free):
        """The one-shot whose trigger fires now, started, or None: react to a fresh result unless she sleeps; with no
        hard activity the yawn or, while she relaxes, the fidget her routine's needs call for (Routine.urge), unless a
        library motion plays in the fidget's place (_ambient); the fidget whose library motion the renderer rejected
        comes first, as the pack's."""
        shot = None
        owed, self._fidget_owed = self._fidget_owed, False
        mood = sustained != "sleep" and self.behavior.reaction(now)
        urge = None if mood or not free else "fidget" if owed else self.routine.urge(sustained == "relax")
        if mood:
            shot = {"name": "react", "mood": mood, "cause": "result", "detour": False}
        elif urge is not None and not (urge == "fidget" and not owed and self._ambient(s, now)):
            shot = {"name": urge, "mood": "normal", "cause": "tired" if urge == "yawn" else "restless",
                    "detour": urge == "fidget" and self.port.fidget("normal")}
        if shot is not None:
            self._one_shot = shot
        return self._one_shot

    def _ambient(self, s, now):
        """Whether her library's ambient motion went out for a restless fidget (Ambient.play), sent as Spatial sends her
        own behaviors; only while no walk, sit, hold, climb or perform of agentd's but the chooser's holds her body."""
        if self.ambient is None or any(r["behavior"]["type"] in c1.EXECUTORS and not r["spec"].get("chosen")
                                       for r in self.port.active.values()):
            return False
        return self.ambient.play(lambda spec: self.port.submit(spec, s, now)[:2])

    def _climb_from_cover(self, s, now):
        """A climb onto the window she stands behind (window_scene's hint) once she reaches its top, as her routine's
        window_top while the boredom that drives it is up (Routine.wants): by the body_state's places, any without one
        (_free)."""
        hint = self._window_climb
        kind = "climb_window_top"
        capabilities = self.port.capabilities
        if (hint is None or capabilities is None or kind not in capabilities
                or now - hint[1] < CLIMB_SETTLE or now - hint[2] > CLIMB_LEASE
                or self.port.stage() != "normal" or self.port.body_taken() or self.port.performing() or _speech(s)
                or self._meeting or s.get("activity") in ("switching", "gaming")
                or self._plan is not None and self._plan["name"] != "idle"
                or any(set(r["behavior"]["channels"]) & {"full_body", "contact"}
                       and (r["behavior"]["type"] != "idle" or r["behavior"]["priority"] > 0 or r.get("exiting"))
                       for r in self.port.active.values())
                or not self.routine.wants(now, "window_top")):
            return False
        target = {"kind": "window", "window_id": hint[0][0], "side": None}
        if not self._free(s, now, kind, target):
            return False
        channels, exits = TICKED[kind]
        admitted, _, behavior_id = self._offer(
            _spec(kind, target, "tick", "window_rim", 0, channels, exits, 0.55, 90.0), s, now)
        if admitted:
            if self._plan is not None:
                self.routine.end(now, self._plan["name"])
            self.routine.take(now, "window_top")
            self._plan = {"name": "window_top", "ids": [behavior_id], "end": None}
        return admitted

    def _edge_walk(self, s, now):
        """The quiet stage's one walk to the edge once typing has been off EDGE_PAUSE; hold_free_walks does not hold
        it. Seated, holding a window edge, kept in place or unsupported she does not walk and is parked at once; busy,
        it waits. Each reason it is not sent goes to the trace once per quiet segment."""
        edge = self._edge
        if edge is None or not edge["pending"] \
                or self._typing_off is None or now - self._typing_off < EDGE_PAUSE:
            return
        spec = _spec("short_walk", dict(EDGE), "decision", "stage_quiet", 0, ("full_body",), ("user_drag",), 0.5,
                     60.0)
        types = {r["behavior"]["type"] for r in self.port.active.values()}
        parked = "seated" if self.port.posture() in SEATED_POSTURES \
            else "holding_edge" if "hold_window_edge" in types \
            else "unsupported" if not self.port.capable("short_walk", EDGE) \
            or self.port.unsupported("short_walk", EDGE) \
            else "switch_off" if self.port.forbidden("short_walk", EDGE, False) else None
        if parked is not None:
            edge.update(pending=False, parked=True)
            self.parked(True)
            self._untaken(edge, spec, parked)
            return
        if self.port.performing():  # it waits for a one-shot of hers to play out
            return
        held = self._held(spec, s, now)
        if held is not None:  # admit traces its own refusals, but not what holds the walk back before it
            self._untaken(edge, spec, held)
            return
        admitted, _, behavior_id = self._offer(spec, s, now)
        if admitted:
            edge.update(pending=False, walk=behavior_id)

    def _untaken(self, edge, spec, why):
        """The edge walk was not sent for why: traced once per quiet segment and reason."""
        if why not in edge.setdefault("told", set()):
            edge["told"].add(why)
            self.port.trace_refused(spec, why)

    def _follow_guide(self, now):
        """The pointing as Guide last told it: a new place gets its own look, walk and point, and her walk to the last
        one ends; once there is none, the
        guide level's look and walk end, a point that plays plays to its end, and after one she stood up for she stays
        standing GUIDE_STAND. Her unit out for the last place is called back; an act on the same place may send it out
        again, to press."""
        place, guiding = self._asked, self._guiding
        if place == (guiding and guiding["place"]):
            return
        if place is not None:
            for record in list(self.port.active.values()):
                if record["behavior"]["type"] == "dispatch_unit" and not record.get("exiting"):
                    self.port.cancel(record, "replaced", "_follow_guide")
            if guiding is not None and _same_place(place, guiding["place"]):
                guiding.update(place=place, unit=guiding["unit"] and None)
                return
            for record in list(self.port.active.values()):
                if _guided(record) and record["behavior"]["type"] == "short_walk" and not record.get("exiting"):
                    self.port.cancel(record, "expired", "_follow_guide")
            self._guiding = {"place": place, "since": now, "first": guiding is None, "walked": False,
                             "pointed": False, "beyond": False, "unit": None}
            return
        self._guiding = None
        ink = self.port.active.get(self._ink) if self._ink else None
        self._ink = None
        if ink is not None and not ink.get("exiting"):
            self.port.request_end(ink, "_follow_guide")
        if self._rose is not None:
            self._rose, self._stand_until = None, now + GUIDE_STAND
        for record in list(self.port.active.values()):
            if _guided(record) and record["behavior"]["type"] != "perform" and not record.get("exiting"):
                self.port.cancel(record, "expired", "_follow_guide")

    def _guide(self, s, now):
        """The guide level: her eyes and head on the pointed place, at its window's middle when her window scene does
        not list that window or lists it where it was before it moved, and then for GUIDE_SCENE nothing more; a walk to its window's side (_guide_walk); once she
        stands there looking, her pack's
        point (_point), once for the place, which nothing of this level cuts; as it goes out, or then without one, she has
        arrived. Seated where she would walk she stands up first (_guide_walk); in a seat she stays in she has arrived
        once she looks. Where she cannot get to it herself her unit goes in place of her walk and point (_send_unit)
        while she looks; one that ends while the place holds leaves the place to her as without it."""
        guiding = self._guiding
        look, scene, found = self._guide_look(s, now)
        if self._ink is not None:
            self._draw(s, now)
        if any(_guided(r) and r["behavior"]["type"] == "perform" and r["behavior"]["behavior_id"] != self._ink
               for r in self.port.active.values()):
            return
        if found is None and now - guiding["since"] < GUIDE_SCENE:
            return
        gesture = guiding["place"].get("gesture")
        if gesture == "look" or gesture and found is None:
            return
        if gesture in ("live", "unit") and found is not None and found[1]["display_id"] != scene["display_id"]:
            return  # the renderer sends no unit to another display
        if gesture == "live" and found is not None:
            if not self._reaches(scene, found[0]):
                # The live pointer is immediate. Keep her seat and use her pack's unit for out-of-reach controls.
                gesture = "unit"
        if gesture == "unit" and found is not None:
            if guiding["unit"] is None:
                guiding["unit"] = self._send_unit(s, now, scene, found[1])
            self._renew_unit(s, now)
            if guiding["unit"]:
                self._draw(s, now)
            # Keep her gaze and the visible pointer if the pack has no unit.
            return
        stands = found is None or gesture == "live" or self._ink is not None \
            or self._guide_walk(s, now, scene, *found)
        if found is not None and guiding["beyond"] and guiding["unit"] is None:
            guiding["unit"] = self._send_unit(s, now, scene, found[1])
        self._renew_unit(s, now)
        if guiding["unit"]:
            self._draw(s, now)
        if guiding["unit"] or guiding["pointed"] or not self.port.running_key(_key(look)):
            return
        if stands:
            self._point(s, now)
        elif stands is None:
            guiding["pointed"] = True
        if guiding["pointed"]:
            self.arrived(guiding["place"])

    def _guide_look(self, s, now):
        """Her eyes and head on the pointed place, at its window's middle when her window scene does not list that
        window or lists it where it was before it moved: (the look, the scene, _spot's find or None)."""
        guiding = self._guiding
        scene = self.port.window_scene.last
        found = _spot(scene, guiding["place"])
        if found is not None and _moved(scene, found[1], guiding["place"]):
            found = None  # the shell's next read brings it where it is now
        target = {"kind": "point", **found[0]} if found is not None \
            else {"kind": "window", "window_id": guiding["place"]["window_id"], "side": None}
        look = _spec("observe", target, *GUIDE, GUIDE_PRIORITY, EYES, GUIDE_EXITS, 0.3, GUIDE_LOOK)
        self._offer(look, s, now)
        return look, scene, found

    def _guide_aside(self, s, now):
        """A live pointing while she gives way: her look (_guide_look), and her unit when the place is on her display;
        nothing that takes her body."""
        _, scene, found = self._guide_look(s, now)
        if found is None or found[1]["display_id"] != scene["display_id"]:
            return
        if self._guiding["unit"] is None:
            self._guiding["unit"] = self._send_unit(s, now, scene, found[1])
        self._renew_unit(s, now)

    def _reaches(self, scene, spot):
        """Whether she points to spot on her display herself as she stands: within NEAR of her body's middle line, from
        the bottom of her body up to REACH above its top, and neither walking nor seated."""
        body = scene["body"]
        low = body["y"] - (body["h"] * REACH if scene["y_down"] else 0)
        high = body["y"] + body["h"] * (1 if scene["y_down"] else 1 + REACH)
        return abs(spot["x"] - (body["x"] + body["w"] / 2)) <= body["w"] * NEAR and low <= spot["y"] <= high \
            and self.port.posture() not in SEATED_POSTURES \
            and not any(r["behavior"]["type"] == "short_walk" and not r.get("exiting")
                        for r in self.port.active.values())

    def _guide_walk(self, s, now, scene, spot, window):
        """Sends her walk to beside the pointed place's window, her body GUIDE_GAP outside its side, when it is within
        her walk (body_state places, which spans the displays she walks across), in her reach (NEAR, FAR, STAY) and none of hers went for this place yet: the side she stands on, else, in
        front of the window, the side nearer the place, so that she crosses no side of it. Seated where she would walk,
        she first stands up from a seat she can leave (leavable), once per pointing, and walks once the renderer's
        receipt ended that seat, which it sends once she stood, and her posture stands. Guide hears she set out as her
        seat or her walk goes. A place FAR or farther is beyond her; so is one she would walk to but cannot, as she
        stands: on a window, kept in place, with no room to walk, beside the window past the ends of her walk, or in a
        seat she stays in. Her own walk of another level gives way: what this level sends replaces it. Whether she
        stands where she stays; None in a seat or at a window edge she holds, where she stays."""
        guiding, active, rose = self._guiding, self.port.active.values(), self._rose
        seated = self.port.posture() in SEATED_POSTURES
        if rose is not None and not rose["stood"]:
            if seated or rose["sit"]["phase"] not in c1.ENDED:
                return False
            rose["stood"] = True
        stays = None if seated else True
        body, frame = scene["body"], window["frame"]
        here, left, right = body["x"] + body["w"] / 2, frame["x"], frame["x"] + frame["w"]
        clear = body["w"] / 2 + GUIDE_GAP  # her middle line's distance from the side she stands by
        stand = left - clear if here < left else right + clear if here > right \
            else left - clear if spot["x"] - left < right - spot["x"] else right + clear
        places = self.port.body_state.places
        span = places and places["walk"]["right_pt"] - places["walk"]["left_pt"]
        mine = not guiding["walked"]
        # out of her reach from where she is: she would have to walk to point there
        away = abs(spot["x"] - here) > body["w"] * NEAR and abs(stand - here) > body["w"] * NEAR \
            or bool(span) and abs(spot["x"] - here) >= span * FAR
        kept = [r["behavior"]["type"] for r in active if r["behavior"]["type"] in PARKED + SEATED
                and (_guided(r) or r["behavior"]["type"] != "short_walk")]
        if not seated and kept:
            if mine and away and any(r["behavior"]["type"] in ("hold_window_edge", "climb_window_top")
                                     for r in active):
                guiding["beyond"] = True
            return None if set(kept) == {"hold_window_edge"} else False
        if not mine or scene["her"] not in ("free", "attached"):
            return stays
        target = {"kind": "point", "x": stand, "y": spot["y"], "display_id": window["display_id"]}
        seat = self.leavable() if seated else None
        if not span or scene["her"] == "attached" or seated and seat is None \
                or not self.port.capable("short_walk", target) or self.port.forbidden("short_walk", target, False):
            guiding["beyond"] = away
            return stays
        least = body["w"] * NEAR if guiding["first"] else span * STAY
        if not least < abs(spot["x"] - here) < span * FAR or abs(stand - here) <= body["w"] * NEAR:
            guiding["beyond"] = abs(spot["x"] - here) >= span * FAR
            return stays
        if not places["walk"]["left_pt"] <= stand <= places["walk"]["right_pt"]:
            guiding["beyond"] = away
            return stays
        # no walk starts while the user types: she waits for it to point from where she will stand
        if self.port.forbidden("short_walk", target, s["typing"]):
            return False
        if seat is not None:  # the renderer stands her up through her seat's exit as the sit ends
            self.port.cancel(seat, "expired", "_guide_walk")
            self._rose = {"sit": seat, "stood": False}
            self.arrived(guiding["place"], on_way=True)
            return False
        admitted, reason, _ = self._offer(_spec("short_walk", target, *GUIDE, GUIDE_PRIORITY, ("full_body",),
                                                GUIDE_EXITS, 0.5, GUIDE_WALK), s, now)
        guiding["walked"] = admitted
        if admitted:
            self.arrived(guiding["place"], on_way=True)
        guiding["beyond"] = reason == "unsupported"
        return reason == "unsupported"

    def leavable(self, later=False):
        """Her floor sit when she can stand up from it now, else None: none yet in this pointing, its enter played, no
        one-shot plays over it (later: or she can once these are over), and her pack's seat use has an exit clip that ends standing. None on a window either, nor
        in a seat the renderer gave her without a sit or a seated posture of her chooser's own."""
        pack = self.port.chooser.pack if self.port.chooser is not None else None
        end = (pack.seat_use or {}).get("exit") if pack is not None else None
        sit = next((r for r in self.port.active.values() if r["behavior"]["type"] in SEATED), None)
        if self._rose is not None or end not in (pack.lengths if pack is not None else ()) \
                or pack.posture(end) != "stand" or sit is None or sit["behavior"]["target"] is not None \
                or sit.get("exiting") or not later and (sit["phase"] != "running" or self.port.performing()):
            return None
        return sit

    def _send_unit(self, s, now, scene, window):
        """Her pack's floating unit to the pointed place on window, when the renderer reports dispatch_unit running and
        no no_unit answer came since the chooser: to point there, staying until the place goes, or for an act to press
        there and fly back. Guide hears she set out as it goes. The behavior id it went out as; False when none goes for
        this place (no_unit, a pack without a unit); None when a later tick may send it."""
        capabilities, chooser = self.port.capabilities, self.port.chooser
        if self._no_unit or chooser is not None and not chooser.pack.unit:
            return False
        if chooser is None or capabilities is None \
                or "dispatch_unit" not in capabilities or capabilities["dispatch_unit"] is not None:
            return None
        place = self._guiding["place"]
        press = bool(place.get("act"))
        spec = _spec("dispatch_unit", _spot_rect(scene, window, place["rect"]), *GUIDE, GUIDE_PRIORITY, UNIT_CHANNELS,
                     UNIT_EXITS, 0.5, UNIT_TTL)
        spec.update(act="press" if press else "point", hold_s=UNIT_PRESS_HOLD if press else UNIT_POINT_HOLD,
                    returns=press, ttl_s=UNIT_TTL)
        admitted, _, behavior_id = self._offer(spec, s, now)
        if not admitted:
            return None
        self.arrived(place, on_way=True)
        return behavior_id

    def _renew_unit(self, s, now):
        """The unit out for the pointed place, renewed UNIT_RENEW before its time while the place holds."""
        guiding = self._guiding
        record = self.port.active.get(guiding["unit"]) if guiding["unit"] else None
        if record is None or record.get("exiting") \
                or record["behavior"]["expires_at_ms"] - now * 1000 > UNIT_RENEW * 1000:
            return
        admitted, _, renewal = self.port.submit(record["spec"], s, now, renews=record)
        if admitted:
            guiding["unit"] = renewal

    def _point(self, s, now):
        """Her pack's flat point (POINTS), else the point its intent-motion-map declares (point_clip), on her base layer,
        its chain as the pack runs it; the place counts as pointed to when the pack has neither."""
        guiding, chooser = self._guiding, self.port.chooser
        drawing = self._draw(s, now)
        if drawing is not None:
            guiding["pointed"] = drawing
            return
        pack = chooser and chooser.pack
        start = next((clip for ending in POINTS for clip in sorted(pack.lengths) if clip.endswith(ending)),
                     pack.point_clip) if pack is not None else None
        if start is None:
            guiding["pointed"] = True
            return
        if self.port.posture() != "stand":
            return
        chain, _, timed = pack.reaction_chain(start, False)
        clip = {"id": start, **({"chain": chain} if chain else {}),
                **({"hold_s": {c: round(t, 3) for c, t in timed.items()}} if timed else {})}
        lifetime = sum(pack.lengths[c] + timed.get(c, 0.0) for c in [start] + chain) + ONE_SHOT_WAIT
        spec = _spec("perform", None, *GUIDE, GUIDE_PRIORITY, c1.LAYER_CHANNELS["base"], ("user_drag",), 0.5,
                     lifetime)
        spec.update(clip=clip, layer="base",
                    blend_s=round(min(pack.blend_in.get(start, pack.crossfade), c1.BLEND_S[1]), 3))
        guiding["pointed"] = self._offer(spec, s, now)[0]

    def _draw(self, s, now):
        """Her pack's ink chain (ink_clip) on her base layer, holding its loop while places hold, once she stands and
        none holds; the one that holds renewed while its time left is under its clips after the hold and UNIT_RENEW, so they
        play out once request_end releases it. Whether one holds; None for a pack without an ink chain."""
        pack = self.port.chooser and self.port.chooser.pack
        if pack is None or pack.ink_clip is None:
            return None
        record = self.port.active.get(self._ink) if self._ink else None
        if record is not None and not record.get("exiting"):
            clip = record["spec"]["clip"]
            tail = sum(pack.lengths[c] for c in clip["chain"][clip["chain"].index(clip["hold"]) + 1:])
            if record["behavior"]["expires_at_ms"] - now * 1000 <= (tail + UNIT_RENEW) * 1000:
                admitted, _, renewal = self.port.submit(record["spec"], s, now, renews=record)
                if admitted:
                    self._ink = renewal
            return True
        if self.port.posture() != "stand":
            return False
        start = pack.ink_clip
        chain, hold, timed = pack.reaction_chain(start, True)
        clip = {"id": start, **({"chain": chain} if chain else {}), **({"hold": hold} if hold else {}),
                **({"hold_s": {c: round(t, 3) for c, t in timed.items()}} if timed else {})}
        spec = _spec("perform", None, *GUIDE, GUIDE_PRIORITY, c1.LAYER_CHANNELS["base"], ("user_drag", "request_end"),
                     0.5, INK_TTL)
        spec.update(clip=clip, layer="base", ttl_s=INK_TTL,
                    blend_s=round(min(pack.blend_in.get(start, pack.crossfade), c1.BLEND_S[1]), 3))
        admitted, _, self._ink = self._offer(spec, s, now)
        return admitted

    def _posture(self, s, now):
        """The sleep activity's body while she rests (resting): her rest sit, its rest variant when the host plays it;
        else None. It takes priority 1 and the full body."""
        if s["fullscreen"] or self.port.forbidden("sit", None, s["typing"]) or not self._reachable("sit", None):
            return None
        if self.resting(s, now):
            rest = self.port.capabilities is not None and self.port.capabilities.get("sit/rest") is None \
                and not self.port.unsupported("sit", None, "rest")
            return _spec("sit", None, "user", "rest", 1, POSTURE, REST_EXITS, 0.1, 600.0,
                         variant="rest" if rest else None)
        return None

    def resting(self, s, now):
        """Her hard schedule slept at the last poll, and no speech or typing holds."""
        return self._asleep and not _speech(s) and not s["typing"]

    def typing(self, s, now):
        """The user starts typing: one short glance of her eyes and head at the focus window, which the renderer runs as
        a user trigger's glance; none without a focus window, nor while she points the user to a place."""
        if s["window_id"] is None or self.level == "guide":
            return
        target = {"kind": "window", "window_id": s["window_id"], "side": None}
        self._offer(_spec("observe", target, "user", "typing", 1, EYES, ("focus_change", "target_gone"), 0.3,
                          TYPING_GLANCE), s, now)

    def computer_use(self, s, now, app, window_id):
        """A computer-use call of the user's own session acts on app, whose window window_id is on her screen: one short
        glance of her eyes and head at it, as typing's; none while app's window is the one of her last glance for it,
        nor while she points the user to a place."""
        if self._computer_use.get(app.casefold()) == window_id or self.level == "guide":
            return
        target = {"kind": "window", "window_id": window_id, "side": None}
        admitted, _, _ = self._offer(_spec("observe", target, "session", "computer_use", 1, EYES,
                                           ("focus_change", "target_gone"), 0.3, COMPUTER_USE_GLANCE), s, now)
        if admitted:
            self._computer_use[app.casefold()] = window_id

    def glance(self, s, now, window_id):
        """A line of her own starts: her eyes and head go to window window_id for GLANCE_LEASE, and observe()'s face of
        her glance turns her body toward it. Only at GLANCE_LEVELS; whether it went out at that level."""
        if self.level not in GLANCE_LEVELS:
            return False
        target = {"kind": "window", "window_id": window_id, "side": None}
        _, _, self._glance = self._offer(_spec("observe", target, "speech", "glance", 1, EYES,
                                               ("focus_change", "target_gone"), 0.3, GLANCE_LEASE), s, now)
        self._glance_face(s)
        return True

    def glance_over(self, s):
        """Her glance ends: its observe ends, and observe()'s face back toward the user goes out."""
        record = self.port.active.get(self._glance)
        if record is not None and not record.get("exiting"):
            self.port.cancel(record, "expired", "glance_over")
        self._glance = None
        self._glance_face(s)

    def _glance_face(self, s):
        face = s.get("face_user")
        if self.level in GLANCE_LEVELS and face is not None and face["reason"] in GLANCE_FACES:
            self.port.face_user(s, face)

    def _typing_nod(self, s, now):
        """Her routine's level only: a nod over her upper body (the acknowledge intent's clip, BodyPort.gesture) each
        time her nod need is full (Routine.urge_nod); none over a meeting or while a one-shot of hers or a one-shot
        perform on her base layer shows."""
        if self._meeting or self._one_shot is not None or self.port.performing() \
                or not self.routine.urge_nod():
            return
        self.port.gesture("acknowledge")

    def _event(self, s, seated):
        """The highest event row that holds now, or None. Seated, she attends a session that needs the user by
        turning to the user."""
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
            toward = session in s["related"] and not (seated and _needs_user(s))
            target = {"kind": "session", "display_session": session, "window_id": s["window_id"] if toward else None}
            return _spec("attend_session", target, "session", f"session_state:{state}", 1, EYES, ("session_state",),
                         0.5, 300.0, display_session=session)
        if session is not None and state in ACCOMPANY:
            return _spec("accompany", None, "session", f"session_state:{state}", 1, EYES, ("session_state",), 0.2,
                         600.0, display_session=session)
        return None

    def _renew(self, s, now, rows, seat=False):
        """rows: the event row and the rest that hold now, each may be None; seat: her sit is kept as well. A rejected
        renewal hands her plan and rows back (on_ended)."""
        keys = {_key(row) for row in rows if row is not None}
        for record in list(self.port.active.values()):
            behavior, spec = record["behavior"], record["spec"]
            if behavior["type"] not in RENEWED or behavior["expires_at_ms"] - now * 1000 > RENEW * 1000 \
                    or record.get("exiting"):
                continue
            # a routine activity's key, of trigger source tick, is never among them: it lasts its own time, which the
            # behavior's lifetime already covers, unless a level above her routine or a hard think keeps her seat
            if (_key(spec) in keys or seat and behavior["type"] == "sit") \
                    and not self.port.busy_on(behavior["type"], behavior["target"], now, _key(spec)):
                admitted, _, renewal = self.port.submit(spec, s, now, renews=record)  # it replaces the old one
                old = behavior["behavior_id"]
                if admitted:  # the renewal stands in for the old behavior in her routine's plan and in her rows
                    if self._plan is not None and old in self._plan["ids"]:
                        self._plan["ids"] = [renewal if i == old else i for i in self._plan["ids"]]
                    if old in self._rows:
                        self._rows.discard(old)
                        self._rows.add(renewal)

    def _free(self, s, now, kind, target):
        if not self.port.capable(kind, target) or self.port.forbidden(kind, target, s["typing"]) \
                or self._target_held(kind, target) \
                or self.port.unsupported(kind, target) \
                or kind in PARKED and self._edge is not None \
                or self.port.switches.get("hold_free_walks", False) and _relocates(kind, target) \
                or self.port.busy_on(kind, target, now) \
                or kind in SEATED and now - self._dropped_at < AFTER_DROP_STAND \
                or kind in SEATED and now < self._stand_until \
                or not self._reachable(kind, target):  # busy whatever its trigger, which is not known yet here
            return False
        channels = set(TICKED[kind][0])
        for record in self.port.active.values():
            behavior = record["behavior"]
            if behavior["type"] == kind and behavior["target"] == target:
                return False
            if (behavior["priority"] > 0 or behavior['type']=='face' or record.get("exiting")) \
                    and channels & set(behavior["channels"]):
                return False  # the renderer would answer rejected / busy
        return True

    def _reachable(self, kind, target):
        """Whether the body_state's places let kind on target run: a floor sit by floor_seat, a sit on or a climb onto a
        window by its window_tops row, a window edge hold by its edges row; any without a body_state."""
        places = self.port.body_state.places
        if places is None or kind not in ("sit", "climb_window_top", "hold_window_edge"):
            return True
        if kind == "sit" and target is None:
            return places["floor_seat"]
        if kind == "hold_window_edge":
            return any(e["window_id"] == target["window_id"] and e["side"] == target["side"] and e["reach"]
                       for e in places["edges"])
        flag = "sit" if kind == "sit" else "climb"
        return any(t["window_id"] == target["window_id"] and t[flag] for t in places["window_tops"])

    def _target_held(self, kind, target):
        """Whether the renderer answered blocked on that target, or a window covered her on it, and its _place stays."""
        latch = self._latched.get(("target", _target_key(kind, target)))
        return latch is not None and self._lasts(latch[1], latch[2], None)

    def _pick(self, s, now, source, event, prefer=None):
        """A random tick's behavior among the types allowed now; prefer: a type to keep when it still can be.
        Switching or meeting: none this round; reading: observe the focus window when it can be."""
        if self._meeting or s.get("activity") == "switching":
            return None
        choices = self._choices(s, now)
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
        lifetime = 600.0 if kind == "sit" else self.rng.uniform(60.0, 180.0)
        variant = sit_variant(s.get("activity"), self.rng) if kind == "sit" else None
        return self._tick_spec(kind, target, source, event, lifetime, variant, now)

    def _tick_spec(self, kind, target, source, event, lifetime, variant, now):
        """The spec of a random-tick type on target; a sit variant the host does not report or the renderer does not
        run falls back to the plain sit."""
        channels, exits = TICKED[kind]
        if kind == "hold_window_edge":
            channels = ("full_body", f"{target['side']}_hand", "contact")
        intensity = INTENSITY if self.state is None else self.state.intensity_range()
        if variant is not None and (not self.port.capable(kind, target, variant)
                                    or self.port.unsupported(kind, target, variant)):
            variant = None
        return _spec(kind, target, source, event, 0, channels, exits, round(self.rng.uniform(*intensity), 2), lifetime,
                     variant=variant)

    def _choices(self, s, now):
        """Random-tick type -> the targets it may take now."""
        window_id = s["window_id"]
        on = lambda side=None: {"kind": "window", "window_id": window_id, "side": side}  # noqa: E731
        places = self.port.body_state.places
        roomy = [side for side in ("left", "right") if places is None or places["walk"][f"free_{side}"] > 0]
        stage = self._stage()
        if not self._step or (stage is None if self._step["kind"] == "stage" else self._step["side"] not in roomy):
            returns = (self._steps + 1) % RETURN_EVERY == 0
            if stage is not None and (returns or not roomy or self.rng.random() < STAGE_SHARE):
                self._step = self._draw_spot(stage, returns)
                if _apart(stage, self._step) < SPOT_NEAR:
                    self._step = self._draw_spot(stage, returns)
            else:
                self._step = roomy and {"kind": "step", "side": self.rng.choice(roomy),
                                        "strides": round(self.rng.uniform(*STRIDES), 2), "returns": returns}
        targets = {"idle": [None], "observe": [], "short_walk": [dict(self._step)] if self._step else [],
                   "sit": [None], "hold_window_edge": [], "climb_window_top": []}
        if window_id is not None:
            targets["observe"].append(on())
            targets["sit"].append(on())
            # with a body_state both sides, of which _free keeps the ones she reaches
            sides = ("left", "right") if self.port.body_state.known else (self.rng.choice(("left", "right")),)
            targets["hold_window_edge"] += [on(side) for side in sides]
            targets["climb_window_top"].append(on())
        # the Dock or taskbar is a window top she sits on once the body_state lists it; she never climbs it
        if places is not None and any(t["window_id"] == DOCK_WINDOW_ID for t in places["window_tops"]):
            targets["sit"].append({"kind": "window", "window_id": DOCK_WINDOW_ID, "side": None})
        return {kind: [t for t in found if self._free(s, now, kind, t)] for kind, found in targets.items()}

    def _stage(self):
        """The body_state's stage while it has a size, the renderer takes walks to its spots and none blocked holds them
        back, else None."""
        target = {"kind": "stage"}
        if self.port.unsupported("short_walk", target) or self._target_held("short_walk", target):
            return None
        stage = (self.port.body_state.places or {}).get("stage")
        if stage is None or not all(math.isfinite(stage[k]) and stage[k] > 0 for k in ("width_m", "z0_m")):
            return None
        return stage

    def _draw_spot(self, stage, returns):
        """A spot of stage as a short walk's target, on its front line when returns."""
        return {"kind": "stage", "across": round(self.rng.uniform(-SPOT_ACROSS, SPOT_ACROSS), 2),
                "depth": 0 if returns else round(self.rng.uniform(0, min(SPOT_DEPTH, stage["far_m"])), 2)}

    def _follow_routine(self, s, now, paused, facts, seated, keep_seat=False):
        """Plays her routine: the next activity once the last ran its time or its behavior ended; paused (a level above
        her routine holds) starts none; keep_seat: a sit whose time ran out holds on. One that could start nothing, none
        on offer or the one drawn refused, waits for its _moment to change, one refused busy also for her body to come
        free for it. facts: this poll's or, on the motion clock, the last one's, or None; seated: her body's posture is
        a seated one."""
        present = facts is None or facts["presence"] == "active"
        plan = self._plan
        if plan is not None:
            active = self.port.active
            live = [active[i] for i in plan["ids"] if i in active and not active[i].get("exiting")]
            if live and (self.routine.doing(now) == plan["name"]
                         or keep_seat and any(r["behavior"]["type"] in SEATED for r in live)):
                plan["end"] = None
                return
            if live and plan["end"] is None and self.routine.over(plan["name"]):
                left = self.port.loop_left()  # her time for it is up: it ends at the next boundary of her loop
                plan["end"] = now if left is None else now + left
            if live and plan["end"] is not None and now < plan["end"]:
                self._loop_end = plan["end"]
                return
            for record in live:  # her time for it is up or it gave way, e.g. a guard to a user who needs her
                self.port.cancel(record, "expired", "_follow_routine")
            self.routine.end(now, plan["name"])
            self._plan = None
        if paused or self._meeting or s.get("activity") == "switching" or self.port.performing():
            return  # a one-shot perform ends by itself and changes port.active, which the next _moment sees
        working = s["session"] is not None and s["state"] in ACCOMPANY
        moment = self._moment(s, working, seated, present, now)
        waiting = self._waiting
        if waiting is not None and waiting[0] == moment and (waiting[1] is None or self.port.busy_on(
                waiting[1]["type"], waiting[1]["target"], now, _key(waiting[1]))):
            return
        self._waiting = None
        if self.state is not None:
            self.state.advance(now)
        choices = self._choices(s, now)
        picked = self.routine.choose(now, [kind for kind in TICK_TYPES if choices[kind]],
                                     {"activity": s.get("activity"), "working": working, "seated": seated,
                                      "present": present, "guard": self.port.offers("guard"), "music": s.get("music")})
        if picked is None:
            self._waiting = moment, None
            return
        name, act, seconds = picked
        target = self.rng.choice(choices[act.kind])
        spec = self._tick_spec(act.kind, target, "tick", f"routine:{name}", seconds + LOOP_WAIT, act.variant, now)
        admitted, reason, behavior_id = self._offer(spec, s, now)
        if not admitted:  # ended the moment it started: her needs are as before
            self.routine.end(now, name)
            self._waiting = moment, spec if reason == "busy" else None
            return
        self._plan = {"name": name, "ids": [behavior_id], "end": None}

    def on_loop(self, now, s):
        """Spatial's motion clock between polls, on its latest observe() s, ahead of the chooser's choices in the same
        step: her routine's activity ends at the loop boundary the last poll waits for, and while the last poll left her
        body to her routine, once none of the activity's behaviors runs, the next starts (_follow_routine)."""
        if self._loop_end is not None and now >= self._loop_end:
            self._loop_end = None
            for record in [self.port.active[i] for i in self._plan["ids"] if i in self.port.active]:
                if not record.get("exiting"):
                    self.port.cancel(record, "expired", "on_loop")
        plan, active = self._plan, self.port.active
        # a hold on her body since that poll keeps her next activity off it, as the next poll's held level does
        if self.level in ("routine", "idle") and not self.port.body_taken() and (plan is None or all(
                i not in active or active[i].get("exiting") for i in plan["ids"])):
            self._follow_routine(s, now, False, self._facts, self.port.posture() in SEATED_POSTURES)

    def _moment(self, s, working, seated, present, now):
        """What decides whether her routine can start something: who holds or blocks her body, what runs but the
        chooser's performs, the stage, speech, the user's activity, typing, fullscreen, focus window and its state, the
        switches, whether a session works, her posture, the user's presence and which activities her needs put on
        offer."""
        return (self.port.body_state.read()[1],
                tuple(i for i, r in self.port.active.items() if not r["spec"].get("chosen")), self.port.stage(),
                _speech(s) or self.port.speaking(s),
                s.get("activity"), s["typing"], s["fullscreen"], s["window_id"], self.port.window_state(s["window_id"]),
                json.dumps(self.port.switches, sort_keys=True), working, seated, present,
                tuple(name for name in ACTS if self.routine.wants(now, name)))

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
        if not run["moved"] or s["fullscreen"] or self._meeting or s.get("activity") in STILL \
                or not self._free(s, now, "short_walk", target) or self.port.performing():
            return
        run["moved"] = False
        if self.rng.random() < self.interaction.focus_walk_probability:
            channels, exits = TICKED["short_walk"]
            admitted, _, behavior_id = self._offer(
                _spec("short_walk", target, "user", "focus_change", 0, channels, exits,
                      round(self.rng.uniform(0.4, 0.7), 2), self.rng.uniform(60.0, 180.0)), s, now)
            if admitted:  # her routine plays it as its walk, which it would otherwise replace
                if self._plan is not None:
                    self.routine.end(now, self._plan["name"])
                self.routine.take(now, "walk")
                self._plan = {"name": "walk", "ids": [behavior_id], "end": None}
