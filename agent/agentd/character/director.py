"""The Director: what her body does of her own accord. Spatial calls every entry under its lock."""
import json
import logging
import math

import c1
from character.behavior import POINTS
from character.character_state import INTENSITY
from character.routine import ACTS, draw
from observation.body_state import settled
from observation.facing_decisions import GLANCE_FACES, GLANCE_LEASE
from observation.session_focus import ACCOMPANY, ATTEND

LOG = logging.getLogger(__name__)
SEATED = ("sit", "climb_window_top")  # types she sits in
# protocol/ids.json surfaces.dock_window_id
DOCK_WINDOW_ID = 2147483647
MOVES = ("attend", "quiet", "hard", "routine", "idle")  # levels at which her body may take up another activity
SHOTS = ("quiet", "routine", "idle")  # levels at which a one-shot may show over her activity
FACING = ("speech", "attend", "hard", "routine")  # levels at which a face toward the user that is due goes out
GLANCE_LEVELS = FACING + ("idle",)  # levels at which a glance at the screen goes out
HOLDING = ("wait", "guard", "fly", "sleep")  # hard activities that hold her routine back; think only names her pool
RENEW = 30.0  # seconds before their end
LOOP_WAIT = 60.0  # seconds a routine activity's behavior outlives its most: room to end on its loop's boundary
RENEWED = ("accompany", "sit", "listen", "attend_session")
# reasons that hold a target back while its window stays as it was
TARGET_GONE = c1.PHASE_REASONS["blocked"] + ("covered",)
FOCUS_SETTLE = 10.0  # seconds the focus stays on another window before a walk toward it may be drawn
AFTER_DROP_STAND = 30.0  # seconds after the user's drag of her ends in which no seated behavior starts
STILL = ("typing", "gaming", "switching")  # ActivityContext activities with no focus walk
EYES = ("eyes", "head")
# type -> (channels, exit); hold_window_edge also takes the hand of its side
TICKED = {"idle": (("full_body",), ("speech_start",)),
          "observe": (EYES, ("focus_change", "target_gone")),
          "short_walk": (("full_body",), ("user_typing", "user_drag", "speech_start")),
          "sit": (("full_body", "contact"), ("target_gone", "user_drag")),
          "hold_window_edge": (("full_body", "contact"), ("target_gone", "user_drag")),
          "climb_window_top": (("full_body", "contact"), ("user_typing", "target_gone", "user_drag"))}
# ActivityContext activity -> the sit variant it weighs up
SIT_VARIANTS = {"reading": "read", "watching_video": "tea", "editing_code": "still", "comparing_sources": "still",
                "build_failed": "still", "waiting_approval": "still"}
SITS = ("tea", "read", "still", None)  # None: the plain sit
SIT_MATCH = 4.0  # factor on that variant's weight
CLIMB_SETTLE = 1.5  # seconds the rim must have been near
CLIMB_LEASE = 6.0  # the Companion only renews while the edge remains usable
POSTURE = ("full_body", "contact")
REST_EXITS = ("speech_start", "session_state", "user_typing", "user_drag")
TYPING_GLANCE = 3.0  # seconds
COMPUTER_USE_GLANCE = 3.0  # seconds
EDGE = {"kind": "edge", "side": "nearest"}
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
GUIDE = ("user", "guide")  # trigger source and event of the guide level's behaviors
GUIDE_PRIORITY = 2  # above her routine, the typing glance and any event row that ran before the guide level took over
GUIDE_EXITS = ("target_gone", "user_drag")  # her speech, the user's typing and a focus change end none of them
GUIDE_LOOK = 600.0  # seconds a look at the pointed place lasts; one that ran out goes again while the place holds
GUIDE_WALK = 60.0  # seconds a walk to the pointed window's side lasts at most
# seconds a new place's window may stay out of her scene before she points from where she is
GUIDE_SCENE = 1.0
# her walk to a pointed place: NEAR in body widths, FAR and STAY in shares of the width she can walk
NEAR = 1.0
REACH = 0.5  # body heights above the top of her body box she still points to herself on a live pointing
FAR = 0.5
STAY = 0.25
# points between her body and the pointed window, whose controls she keeps clear of
GUIDE_GAP = 16
# seconds past its length a one-shot perform counts as running until the renderer's running receipt times it from its
# start: covers the host's wait for a generated motion's files and a start after the exit of what it replaces
ONE_SHOT_WAIT = 6.0
# seconds she stays standing after a pointing she stood up for
GUIDE_STAND = 30.0
UNIT_CHANNELS = ("companion",)
UNIT_EXITS = ("target_gone",)
UNIT_TTL = 30.0  # seconds a unit is out for one place at most, its ttl_s and lifetime: c1.UNIT_TTL_S's most
UNIT_RENEW = 5.0  # seconds before its time a unit at a place that still holds is renewed
INK_TTL = 30.0  # seconds, renewed before its clips after the hold would run out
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
    return (spec["type"], json.dumps(spec["target"], sort_keys=True), spec["trigger"]["source"],
            spec["trigger"]["event"], spec["display_session"], spec["turn_id"], spec.get('facing_yaw'),
            spec.get("layer"), json.dumps(spec.get("clip"), sort_keys=True), spec.get("act"))


def _asked(spec):
    """What a perform asks the renderer to play, as payload:id; None for any other behavior."""
    if spec["type"] != "perform":
        return None
    return next(f"{key}:{spec[key]['id']}" for key in c1.PAYLOADS if key in spec)


def _speech(s):
    return s["user_speaking"] or s["voicing"]


def _window(window_id, side=None):
    return {"kind": "window", "window_id": window_id, "side": side}


def _target_key(kind, target):
    """A blocked target's scope: the type on that target, and any spot of the stage as one."""
    if target is not None and target["kind"] == "stage":
        return kind, "stage"
    return kind if target is None else (kind, json.dumps(target, sort_keys=True))


def _needs_user(s):
    return s["session"] is not None and s["needs_user"]


def _apart(stage, spot):
    """Metres on the ground from where she stands to spot; stage: the body_state's."""
    half = stage["width_m"] / 2 * (stage["z0_m"] + spot["depth"]) / stage["z0_m"]
    return math.hypot(spot["across"] * half - stage["x_m"], spot["depth"] - stage["depth_m"])


def _window_of(target):
    return target.get("window_id") if target is not None else None


def _identity(spec):
    return spec["type"], spec["trigger"]["event"], _target_key(spec["type"], spec["target"]), spec.get("variant")


def _guided(record):
    trigger = record["spec"]["trigger"]
    return (trigger["source"], trigger["event"]) == GUIDE


def _spot(scene, place):
    """A pointed place's (middle {x, y, display_id} in global points, window), None when the scene lacks its window."""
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
    """Whether the scene has window where it was before it moved: the place's observed bounds run y down."""
    bounds = place["target"].get("bounds")
    if bounds is None:
        return False
    frame, rect = window["frame"], place["rect"]
    x, y = bounds["x"] + rect["x"] + rect["width"] / 2, bounds["y"] + rect["y"] + rect["height"] / 2
    return not frame["x"] <= x <= frame["x"] + frame["w"] \
        or scene["y_down"] and not frame["y"] <= y <= frame["y"] + frame["h"]


def _spot_rect(scene, window, rect):
    """A pointed place's window-local rect in the scene's global points, x, y the corner nearest the origin."""
    frame = window["frame"]
    near = rect["y"] if scene["y_down"] else frame["h"] - rect["y"] - rect["height"]
    return {"kind": "rect", "x": round(frame["x"] + rect["x"], 1), "y": round(frame["y"] + near, 1),
            "w": rect["width"], "h": rect["height"], "display_id": window["display_id"]}


def _same_place(a, b):
    return {k: v for k, v in a.items() if k != "act"} == {k: v for k, v in b.items() if k != "act"}


class Director:
    def __init__(self, port, rng, routine, state, interaction):
        self.port, self.rng = port, rng
        self.routine, self.state, self.interaction = routine, state, interaction
        self.parked = lambda on: None
        # place taken up; on_way: she or her unit sets out; unit: it stands there, or with why never will
        self.arrived = lambda place, on_way=False, unit=False, why=None: None
        self._rows = set()
        # the routine activity she plays: {name, id: its behavior, end: clock time of the loop boundary it ends at}
        self._plan = None
        self._loop_end = None  # clock time of that end while the last poll waits for it
        self._facts = None
        self._waiting = None
        # scope -> (_key or None for any, why, context): an intent in scope is held back while _lasts
        self._latched = {}
        self.level = None
        self._level_since = None  # clock time of the poll that came to it
        self._window_climb = None  # ((id, generation), first seen, last seen)
        self._focus = None  # {window_id, since, moved: None until it stays FOCUS_SETTLE}
        self._settled = None
        self._edge = None  # from quiet entry until it ends: {pending, walk: the edge walk's id or None, parked}
        self._typing_off = -math.inf  # clock time typing was last seen off after being on
        self._dropped_at = -math.inf  # clock time the user's last drag of her ended
        self._steps = 0
        # kept until one runs: a target drawn at each poll would never match the one refused
        self._step = None
        self.facts, self.behavior = None, None
        self.ambient = None
        self.activity = None
        self._given = self._shown = None  # (activity, mood)
        self._one_shot = None  # {name, mood, cause, detour: the chooser took it as a detour from her loop}
        self._fidget_owed = False  # the renderer rejected the library motion of her last fidget
        self._spell = None
        self._asleep = False
        self._meeting = False
        self._asked = None
        # {place, since, first: of this pointing, walked, pointed, beyond, unit: its id, None untried, False none}
        self._guiding = None
        self._no_unit = False  # the renderer answered no_unit
        # {sit: the record of the seat the guide level ended, stood}
        self._rose = None
        self._ink = None  # the behavior id of her ink chain
        self._stand_until = -math.inf  # clock time until which no seated behavior starts (GUIDE_STAND)
        self._computer_use = {}  # app, casefolded -> the window of her last glance for a computer-use call on it
        self._glance = None  # the behavior id of her glance

    def guided(self, place):
        """Guide.on_change, from its thread; None calls her unit back at once, as no poll runs while she is hidden."""
        previous, self._asked = self._asked, place
        if place is None:
            self.port.end_units()
        if previous != place and any(p and p.get("gesture") for p in (previous, place)):
            # Only schedule the normal poll. Never do a synchronous poll under Guide's callback lock.
            self.port.wake()

    def guide_scene(self, previous, scene):
        """The shell can bring a marked window into the scene after the mark was published."""
        place = self._asked
        if not place or not place.get("gesture") or scene is None:
            return
        found = _spot(scene, place)
        if found and not _moved(scene, found[1], place):
            old = _spot(previous, place)
            if not old or _moved(previous, old[1], place):
                self.port.wake()

    def pointing(self):
        return self._asked is not None

    def set_interaction(self, interaction):
        if interaction is self.interaction:
            return False
        self.interaction = interaction
        return True

    def window_climb(self, target, now):
        if target is None:
            self._window_climb = None
            return
        key = (target["window_id"], target["generation"])
        previous = self._window_climb
        first = previous[1] if previous and previous[0] == key and now - previous[2] <= CLIMB_LEASE else now
        self._window_climb = (key, first, now)

    def dropped(self, now):
        self._dropped_at = now

    def reset(self):
        """A new chooser."""
        self._window_climb = None
        self._given = self._shown = self._one_shot = None
        self._no_unit = False

    def forget(self):
        """What she proposed starts over; only blocked targets stay held back."""
        self._latched = {scope: latch for scope, latch in self._latched.items() if scope[0] == "target"}
        self._waiting = None

    def stage_event(self, name):
        if self._edge is not None and self._edge["parked"]:
            self.parked(False)
        self._latched = {scope: latch for scope, latch in self._latched.items()
                         if scope[0] != "target" or _window_of(latch[2][0]) is not None}
        self._edge = {"pending": True, "walk": None, "parked": False} if name == "stage.quiet" else None

    def return_activity(self, row):
        """A return row's face as (yaw, reason, hold seconds) or None, its welcome, and whether it reports."""
        look, welcome, report = RETURN_ROWS[row]
        return (0.0, "the user came back", RETURN_FACE) if look else None, welcome, report

    def diag(self):
        return {"parked": bool(self._edge and self._edge["parked"]),
                "edge_pending": bool(self._edge and self._edge["pending"])}

    def on_sent(self, behavior_id, spec, renewal, now):
        if self.state is not None and not spec.get("chosen"):
            if renewal:
                self.state.advance(now)
            else:
                self.state.on_event("behavior_sent", behavior_id=behavior_id, type=spec["type"],
                                    priority=spec["priority"])

    def on_dropped(self, record, why, now):
        """agentd stopped counting record's behavior as running, for why (Spatial._end)."""
        if why != "replaced":
            self._rows.discard(record["behavior"]["behavior_id"])
        if why == "covered" and record["behavior"]["target"] is not None:
            self._latch(record["spec"], why)
        if why == "expired":
            self._unsend(record)

    def on_ended(self, record, reason, now):
        """The renderer ended record's behavior, told once Spatial has taken that receipt."""
        behavior_id, outcome = record["behavior"]["behavior_id"], record["outcome"]
        target = record["behavior"]["target"]
        if target is not None and target == self._step and target["kind"] == "stage" and outcome == "blocked":
            self._step = None
        elif target is not None and target["kind"] == "step" and outcome == "blocked" and self._step \
                and self._step["kind"] == "step":
            self._step = {**self._step, "side": "left" if target["side"] == "right" else "right"}
        elif target is not None and (target["kind"] == "step" or target == self._step) and outcome != "rejected":
            self._steps += 1
            self._step = None
        if self.state is not None and record["state_id"] is not None:
            self.state.on_event("behavior_ended", behavior_id=record["state_id"],
                                type=record["behavior"]["type"], outcome=outcome)
        renewed = self.port.records.get(record["behavior"]["replaces"])
        if outcome == "rejected" and renewed is not None and _key(renewed["spec"]) == _key(record["spec"]):
            self._hand_over(behavior_id, renewed["behavior"]["behavior_id"])
        self._rows.discard(behavior_id)
        if outcome in ("rejected", "blocked", "lost", "expired"):
            self._unsend(record)
        if outcome in ("rejected", "blocked") and self._plan is not None and behavior_id == self._plan["id"]:
            self.routine.withdraw(self._plan["name"])
        if outcome == "rejected" and record["spec"]["trigger"]["source"] == "tick" and "motion" in record["spec"]:
            self._fidget_owed = True
        if outcome == "interrupted" and reason == "covered" and record["behavior"]["type"] in SEATED \
                and target is not None:
            self._latch(record["spec"], "covered")
        edge = self._edge
        if edge is not None and edge["walk"] == behavior_id:
            edge["walk"] = None
            if outcome == "lost" or outcome == "rejected" and reason == "busy":
                edge["pending"] = True  # it never walked
            else:
                edge["parked"] = True
                self.parked(True)
        if record["behavior"]["type"] == "dispatch_unit":
            self._unit_ended(record, reason)

    def _running(self, behavior_id):
        """The record of behavior_id while it runs and does not exit, else None."""
        record = self.port.active.get(behavior_id)
        return None if record is None or record.get("exiting") else record

    def _hand_over(self, old, new):
        """Behavior new stands in for old in her routine's plan and in her rows."""
        if old in self._rows:
            self._rows.discard(old)
            self._rows.add(new)
        if self._plan is not None and self._plan["id"] == old:
            self._plan["id"] = new

    def _unit_ended(self, record, reason):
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
        elif guiding["place"].get("act"):  # its press was her part of the act: she adds no walk or point
            guiding["walked"] = guiding["pointed"] = True

    def on_unit(self, record, phase):
        guiding = self._guiding
        if phase == "arrived" and guiding is not None and guiding["unit"] == record["behavior"]["behavior_id"]:
            self.arrived(guiding["place"], unit=True)

    def _unsend(self, record):
        for slot in ("row", "rest"):
            latch = self._latched.get(("sent", slot))
            if latch is not None and latch[0] == _key(record["spec"]):
                del self._latched[("sent", slot)]

    def on_blocked(self, record, reason, s, now):
        self._latch(record["spec"], reason)
        if self.level in ("routine", "idle") and self._level(s) == "routine" \
                and record.get("ended") is None and not self.port.performing():
            spec = self._pick(s, now, "receipt", f"blocked:{reason}", record["behavior"]["type"])
            if spec is not None:
                self._offer(spec, s, now)

    def poll(self, s, now, facts=None):
        """One poll on observe()'s s, once Spatial has ended what ran out: only the first level that holds acts."""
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
        if facts is not None:
            facts = {**facts, "needs_user": _needs_user(s), "fullscreen": s["fullscreen"]}
        self._facts = facts
        previous, stale = self.level, None
        above = self._level(s)
        if above == previous == "held" and self.port.release_stale_hold(now - self._level_since):
            above, stale = self._level(s), "stale_hold"
        # a level above starts no guard or fly; one that holds goes on
        hard = None if facts is None else self._spell_of(
            self.routine.hard(now, facts, seated, self.port.offers, start=above == "routine"), now)
        self._asleep = hard is not None and hard[0] == "sleep"
        self._meeting = facts is not None and facts["meeting"]
        rest = self._rest(s, now)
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
        elif level in ("give_way", "offstage", "guide"):
            self._renew(s, now, (rest,), seated)
            if level == "guide":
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
            # on the quiet stage she rests once the walk to the edge is over
            if rest is not None and not self.port.performing() \
                    and (level != "quiet" or edge is None
                         or not edge["pending"] and edge["walk"] not in self.port.active):
                self._offer(rest, s, now, "rest")
            if not seated:
                self._follow_routine(s, now, True, facts, seated)
        elif level == "routine":
            thinking = hard is not None and seated
            self._renew(s, now, (event,), thinking)
            self._row(event, s, now)
            self._focus_walk(s, now)
            if not self._climb_from_cover(s, now):
                self._follow_routine(s, now, False, facts, seated, thinking)
            self._typing_nod(s, now)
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
        """The first level above the hard schedule that holds now, else routine."""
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
        """Sends the event row that holds now; the row it follows ends whatever its priority."""
        if event is None:
            return
        lapsed = [r for r in self.port.active.values() if r["behavior"]["behavior_id"] in self._rows]
        admitted, _, behavior_id = self._offer(event, s, now, "row", lapsed)
        if admitted:
            self._rows.add(behavior_id)

    def _offer(self, spec, s, now, slot=None, lapsed=()):
        """(admitted, reason, behavior id) of spec sent through the port, or (False, what held it back, None)."""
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
        """Holds spec back until the reason it was refused for clears (_lasts)."""
        kind, target = spec["type"], spec["target"]
        if reason in ("busy", "unsupported"):
            return
        if reason in TARGET_GONE:
            # a window's state never comes back once it changed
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
        """What a hold on target is keyed to: its window's state, or where she can go and the user's moves of her."""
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
        """Whether what refused an intent for why still holds; context: what held then."""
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
        """Her body activity, with a one-shot over it, given to the chooser and published as it changes."""
        if hard is not None:
            name, cause = hard
        else:
            act = self._plan and ACTS.get(self._plan["name"])
            name = act.activity if act and act.activity else "relax" if facts["presence"] == "active" else "idle"
            cause = "routine:" + self._plan["name"] if act and act.activity else "default"
        mood = self.behavior.mood()
        shot = self._one_shot
        if shot is not None and (self.level not in SHOTS or not self.port.acting(shot["name"])):
            if shot["name"] == "yawn" and self.level in SHOTS:
                self.routine.yawned()
            shot = self._one_shot = None  # her sustained activity shows for a poll before another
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
        """The one-shot whose trigger fires now, started, or None."""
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
        if self.ambient is None or any(r["behavior"]["type"] in c1.EXECUTORS and not r["spec"].get("chosen")
                                       for r in self.port.active.values()):
            return False
        return self.ambient.play(lambda spec: self.port.submit(spec, s, now)[:2])

    def _climb_from_cover(self, s, now):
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
                or not self.routine.wants("window_top")):
            return False
        target = _window(hint[0][0])
        if not self._free(s, now, kind, target):
            return False
        channels, exits = TICKED[kind]
        admitted, _, behavior_id = self._offer(
            _spec(kind, target, "tick", "window_rim", 0, channels, exits, 0.55, 90.0), s, now)
        if admitted:
            self._take_up(now, "window_top", behavior_id)
        return admitted

    def _take_up(self, now, name, behavior_id):
        """Her routine plays behavior_id as its activity name, else it would replace it."""
        if self._plan is not None:
            self.routine.end(now, self._plan["name"])
        self.routine.take(now, name)
        self._plan = {"name": name, "id": behavior_id, "end": None}

    def _edge_walk(self, s, now):
        """The quiet stage's one walk to the edge; where she cannot walk she is parked at once."""
        edge = self._edge
        if edge is None or not edge["pending"] \
                or self._typing_off is None or now - self._typing_off < EDGE_PAUSE:
            return
        spec = _spec("short_walk", dict(EDGE), "decision", "stage_quiet", 0, ("full_body",), ("user_drag",), 0.5,
                     60.0)
        types = {r["behavior"]["type"] for r in self.port.active.values()}
        parked = "seated" if self.port.posture() in SEATED_POSTURES \
            else "holding_edge" if "hold_window_edge" in types \
            else "unsupported" if self.port.unsupported("short_walk", EDGE) \
            else "switch_off" if self.port.forbidden("short_walk", EDGE, False) else None
        if parked is not None:
            edge.update(pending=False, parked=True)
            self.parked(True)
            self._untaken(edge, spec, parked)
            return
        if self.port.performing():
            return
        held = self._held(spec, s, now)
        if held is not None:  # admit traces only its own refusals
            self._untaken(edge, spec, held)
            return
        admitted, _, behavior_id = self._offer(spec, s, now)
        if admitted:
            edge.update(pending=False, walk=behavior_id)

    def _untaken(self, edge, spec, why):
        if why not in edge.setdefault("told", set()):
            edge["told"].add(why)
            self.port.trace_refused(spec, why)

    def _follow_guide(self, now):
        place, guiding = self._asked, self._guiding
        if place == (guiding and guiding["place"]):
            return
        if place is not None:
            self._end_guided("replaced", "dispatch_unit")
            if guiding is not None and _same_place(place, guiding["place"]):
                guiding.update(place=place, unit=guiding["unit"] and None)
                return
            self._end_guided("expired", "short_walk")
            self._guiding = {"place": place, "since": now, "first": guiding is None, "walked": False,
                             "pointed": False, "beyond": False, "unit": None}
            return
        self._guiding = None
        ink, self._ink = self._running(self._ink), None
        if ink is not None:
            self.port.request_end(ink, "_follow_guide")
        if self._rose is not None:
            self._rose, self._stand_until = None, now + GUIDE_STAND
        self._end_guided("expired", "observe", "short_walk", "dispatch_unit")

    def _end_guided(self, reason, *kinds):
        for record in list(self.port.active.values()):
            if _guided(record) and record["behavior"]["type"] in kinds and not record.get("exiting"):
                self.port.cancel(record, reason, "_follow_guide")

    def _guide(self, s, now):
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
        if gesture in ("live", "unit") and found[1]["display_id"] != scene["display_id"]:
            return  # the renderer sends no unit to another display
        if gesture == "unit" or gesture == "live" and not self._reaches(scene, found[0]):
            self._keep_unit(s, now, scene, found[1])
            if guiding["unit"]:
                self._draw(s, now)
            return
        stands = found is None or gesture == "live" or self._ink is not None \
            or self._guide_walk(s, now, scene, *found)
        self._keep_unit(s, now, scene, found[1] if found is not None and guiding["beyond"] else None)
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
        """Her eyes and head on the pointed place: (the look, the scene, _spot's find or None)."""
        guiding = self._guiding
        scene = self.port.window_scene.last
        found = _spot(scene, guiding["place"])
        if found is not None and _moved(scene, found[1], guiding["place"]):
            found = None
        target = _window(guiding["place"]["window_id"]) if found is None else {"kind": "point", **found[0]}
        look = _spec("observe", target, *GUIDE, GUIDE_PRIORITY, EYES, GUIDE_EXITS, 0.3, GUIDE_LOOK)
        self._offer(look, s, now)
        return look, scene, found

    def _guide_aside(self, s, now):
        _, scene, found = self._guide_look(s, now)
        if found is None or found[1]["display_id"] != scene["display_id"]:
            return
        self._keep_unit(s, now, scene, found[1])

    def _reaches(self, scene, spot):
        """Whether she points to spot herself as she stands."""
        body = scene["body"]
        low = body["y"] - (body["h"] * REACH if scene["y_down"] else 0)
        high = body["y"] + body["h"] * (1 if scene["y_down"] else 1 + REACH)
        return abs(spot["x"] - (body["x"] + body["w"] / 2)) <= body["w"] * NEAR and low <= spot["y"] <= high \
            and self.port.posture() not in SEATED_POSTURES \
            and not any(r["behavior"]["type"] == "short_walk" and not r.get("exiting")
                        for r in self.port.active.values())

    def _guide_walk(self, s, now, scene, spot, window):
        """Sends her walk beside the pointed window. Whether she stands where she stays, None where she cannot stand."""
        guiding, active, rose = self._guiding, self.port.active.values(), self._rose
        seated = self.port.posture() in SEATED_POSTURES
        if rose is not None and not rose["stood"]:
            if seated or rose["sit"]["phase"] not in c1.ENDED:
                return False
            rose["stood"] = True
        stays = None if seated else True
        body, frame = scene["body"], window["frame"]
        here, left, right = body["x"] + body["w"] / 2, frame["x"], frame["x"] + frame["w"]
        clear = body["w"] / 2 + GUIDE_GAP  # of her middle line from the side she stands by
        stand = left - clear if here < left else right + clear if here > right \
            else left - clear if spot["x"] - left < right - spot["x"] else right + clear
        places = self.port.body_state.places
        span = places and places["walk"]["right_pt"] - places["walk"]["left_pt"]
        mine = not guiding["walked"]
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
        # she waits for the walk to point from where she will stand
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
        """Her floor sit when she can stand up from it now (later: or once what plays over it ends), else None."""
        pack = self.port.chooser.pack if self.port.chooser is not None else None
        end = (pack.seat_use or {}).get("exit") if pack is not None else None
        sit = next((r for r in self.port.active.values() if r["behavior"]["type"] in SEATED), None)
        if self._rose is not None or end not in (pack.lengths if pack is not None else ()) \
                or pack.posture(end) != "stand" or sit is None or sit["behavior"]["target"] is not None \
                or sit.get("exiting") or not later and (sit["phase"] != "running" or self.port.performing()):
            return None
        return sit

    def _send_unit(self, s, now, scene, window):
        """The behavior id her unit went out as; False: none goes to this place, None: a later poll may send it."""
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

    def _keep_unit(self, s, now, scene, window):
        """Sends her unit to the place on window (None: sends none) once, and renews the one that is out."""
        guiding = self._guiding
        if window is not None and guiding["unit"] is None:
            guiding["unit"] = self._send_unit(s, now, scene, window)
        record = self._running(guiding["unit"])
        if record is None or record["behavior"]["expires_at_ms"] - now * 1000 > UNIT_RENEW * 1000:
            return
        admitted, _, renewal = self.port.submit(record["spec"], s, now, renews=record)
        if admitted:
            guiding["unit"] = renewal

    def _point(self, s, now):
        """Her pack's point on her base layer; the place counts as pointed to when the pack has none."""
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
        guiding["pointed"] = self._play(s, now, pack, start, ("user_drag",))[0]

    def _play(self, s, now, pack, start, exits, ttl_s=None):
        """_offer's answer for start's chain on her base layer; ttl_s: it holds the chain's loop, None plays it once."""
        chain, hold, timed = pack.reaction_chain(start, ttl_s is not None)
        clip = {"id": start, **({"chain": chain} if chain else {}), **({"hold": hold} if hold else {}),
                **({"hold_s": {c: round(t, 3) for c, t in timed.items()}} if timed else {})}
        lifetime = ttl_s or sum(pack.lengths[c] + timed.get(c, 0.0) for c in [start] + chain) + ONE_SHOT_WAIT
        spec = _spec("perform", None, *GUIDE, GUIDE_PRIORITY, c1.LAYER_CHANNELS["base"], exits, 0.5, lifetime)
        spec.update(clip=clip, layer="base", **({"ttl_s": ttl_s} if ttl_s else {}),
                    blend_s=round(min(pack.blend_in.get(start, pack.crossfade), c1.BLEND_S[1]), 3))
        return self._offer(spec, s, now)

    def _draw(self, s, now):
        """Her pack's ink chain, held while places hold. Whether one holds; None for a pack without one."""
        pack = self.port.chooser and self.port.chooser.pack
        if pack is None or pack.ink_clip is None:
            return None
        record = self._running(self._ink)
        if record is not None:
            clip = record["spec"]["clip"]
            tail = sum(pack.lengths[c] for c in clip["chain"][clip["chain"].index(clip["hold"]) + 1:])
            if record["behavior"]["expires_at_ms"] - now * 1000 <= (tail + UNIT_RENEW) * 1000:
                admitted, _, renewal = self.port.submit(record["spec"], s, now, renews=record)
                if admitted:
                    self._ink = renewal
            return True
        if self.port.posture() != "stand":
            return False
        admitted, _, self._ink = self._play(s, now, pack, pack.ink_clip, ("user_drag", "request_end"), INK_TTL)
        return admitted

    def _rest(self, s, now):
        if s["fullscreen"] or self.port.forbidden("sit", None, s["typing"]) or not self._reachable("sit", None) \
                or not self.resting(s, now):
            return None
        rest = self.port.capabilities is not None and self.port.capabilities.get("sit/rest") is None \
            and not self.port.unsupported("sit", None, "rest")
        return _spec("sit", None, "user", "rest", 1, POSTURE, REST_EXITS, 0.1, 600.0,
                     variant="rest" if rest else None)

    def _look(self, s, now, window_id, source, event, seconds):
        return self._offer(_spec("observe", _window(window_id), source, event, 1, EYES,
                                 ("focus_change", "target_gone"), 0.3, seconds), s, now)

    def resting(self, s, now):
        return self._asleep and not _speech(s) and not s["typing"]

    def typing(self, s, now):
        if s["window_id"] is None or self.level == "guide":
            return
        self._look(s, now, s["window_id"], "user", "typing", TYPING_GLANCE)

    def computer_use(self, s, now, app, window_id):
        if self._computer_use.get(app.casefold()) == window_id or self.level == "guide":
            return
        if self._look(s, now, window_id, "session", "computer_use", COMPUTER_USE_GLANCE)[0]:
            self._computer_use[app.casefold()] = window_id

    def glance(self, s, now, window_id):
        """A line of her own starts: whether her glance at window_id went out at this level."""
        if self.level not in GLANCE_LEVELS:
            return False
        self._glance = self._look(s, now, window_id, "speech", "glance", GLANCE_LEASE)[2]
        self._glance_face(s)
        return True

    def glance_over(self, s):
        record = self._running(self._glance)
        if record is not None:
            self.port.cancel(record, "expired", "glance_over")
        self._glance = None
        self._glance_face(s)

    def _glance_face(self, s):
        face = s.get("face_user")
        if self.level in GLANCE_LEVELS and face is not None and face["reason"] in GLANCE_FACES:
            self.port.face_user(s, face)

    def _typing_nod(self, s, now):
        if not self._meeting and self._one_shot is None and not self.port.performing() and self.routine.urge_nod():
            self.port.gesture("acknowledge")

    def _event(self, s, seated):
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
            toward = session in s["related"] and not (seated and _needs_user(s))
            target = {"kind": "session", "display_session": session, "window_id": s["window_id"] if toward else None}
            return _spec("attend_session", target, "session", f"session_state:{state}", 1, EYES, ("session_state",),
                         0.5, 300.0, display_session=session)
        if session is not None and state in ACCOMPANY:
            return _spec("accompany", None, "session", f"session_state:{state}", 1, EYES, ("session_state",), 0.2,
                         600.0, display_session=session)
        return None

    def _renew(self, s, now, rows, seat=False):
        """Renews what runs of rows (each may be None), and her sit too when seat."""
        keys = {_key(row) for row in rows if row is not None}
        for record in list(self.port.active.values()):
            behavior, spec = record["behavior"], record["spec"]
            if behavior["type"] not in RENEWED or behavior["expires_at_ms"] - now * 1000 > RENEW * 1000 \
                    or record.get("exiting"):
                continue
            if (_key(spec) in keys or seat and behavior["type"] == "sit") \
                    and not self.port.busy_on(behavior["type"], behavior["target"], now, _key(spec)):
                admitted, _, renewal = self.port.submit(spec, s, now, renews=record)
                if admitted:
                    self._hand_over(behavior["behavior_id"], renewal)

    def _free(self, s, now, kind, target):
        if self.port.unsupported(kind, target) or self.port.forbidden(kind, target, s["typing"]) \
                or self._target_held(kind, target) \
                or kind in PARKED and self._edge is not None \
                or self.port.switches.get("hold_free_walks") \
                and (kind in PARKED or kind == "sit" and target is not None) \
                or self.port.busy_on(kind, target, now) \
                or kind in SEATED and now - self._dropped_at < AFTER_DROP_STAND \
                or kind in SEATED and now < self._stand_until \
                or not self._reachable(kind, target):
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
        """Whether the body_state's places let kind on target run; any without a body_state."""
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
        latch = self._latched.get(("target", _target_key(kind, target)))
        return latch is not None and self._lasts(latch[1], latch[2], None)

    def _pick(self, s, now, source, event, prefer=None):
        """A random tick's behavior among the types allowed now; prefer: a type to keep when it still can be."""
        if self._meeting or s.get("activity") == "switching":
            return None
        choices = self._choices(s, now)
        kinds = [kind for kind in TICKED if choices[kind]]
        if not kinds:
            return None
        if prefer in kinds:
            kind = prefer
        elif s.get("activity") == "reading" and "observe" in kinds:
            kind = "observe"
        elif self.state is None:
            kind = self.rng.choice(kinds)
        else:
            kind = draw(self.rng, dict(zip(kinds, self.state.weights(kinds))))
        target = self.rng.choice(choices[kind])
        lifetime = 600.0 if kind == "sit" else self.rng.uniform(60.0, 180.0)
        variant = None
        if kind == "sit":
            matched = SIT_VARIANTS.get(s.get("activity"))
            order = sorted(SITS, key=lambda v: v != matched)
            variant = draw(self.rng, {v: SIT_MATCH if v == matched else 1.0 for v in order})
        return self._tick_spec(kind, target, source, event, lifetime, variant)

    def _tick_spec(self, kind, target, source, event, lifetime, variant):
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
        window_id = s["window_id"]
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
            targets["observe"].append(_window(window_id))
            targets["sit"].append(_window(window_id))
            # with a body_state _free keeps the sides she reaches
            sides = ("left", "right") if self.port.body_state.known else (self.rng.choice(("left", "right")),)
            targets["hold_window_edge"] += [_window(window_id, side) for side in sides]
            targets["climb_window_top"].append(_window(window_id))
        # the Dock or taskbar: she sits on it, never climbs it
        if places is not None and any(t["window_id"] == DOCK_WINDOW_ID for t in places["window_tops"]):
            targets["sit"].append(_window(DOCK_WINDOW_ID))
        return {kind: [t for t in found if self._free(s, now, kind, t)] for kind, found in targets.items()}

    def _stage(self):
        """The body_state's stage while she can walk to its spots, else None."""
        target = {"kind": "stage"}
        if self.port.unsupported("short_walk", target) or self._target_held("short_walk", target):
            return None
        stage = (self.port.body_state.places or {}).get("stage")
        if stage is None or not all(math.isfinite(stage[k]) and stage[k] > 0 for k in ("width_m", "z0_m")):
            return None
        return stage

    def _draw_spot(self, stage, returns):
        return {"kind": "stage", "across": round(self.rng.uniform(-SPOT_ACROSS, SPOT_ACROSS), 2),
                "depth": 0 if returns else round(self.rng.uniform(0, min(SPOT_DEPTH, stage["far_m"])), 2)}

    def _follow_routine(self, s, now, paused, facts, seated, keep_seat=False):
        """paused: a level above her routine starts none; keep_seat: a sit whose time ran out holds on."""
        present = facts is None or facts["presence"] == "active"
        plan = self._plan
        if plan is not None:
            record = self._running(plan["id"])
            if record is not None:
                if self.routine.doing(now) == plan["name"] or keep_seat and record["behavior"]["type"] in SEATED:
                    plan["end"] = None
                    return
                if plan["end"] is None and self.routine.over(plan["name"]):
                    plan["end"] = now + (self.port.loop_left() or 0.0)
                if plan["end"] is not None and now < plan["end"]:
                    self._loop_end = plan["end"]
                    return
                self.port.cancel(record, "expired", "_follow_routine")
            self.routine.end(now, plan["name"])
            self._plan = None
        if paused or self._meeting or s.get("activity") == "switching" or self.port.performing():
            return  # it changes port.active when it ends, which the next _moment sees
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
        picked = self.routine.choose(now, [kind for kind in TICKED if choices[kind]],
                                     {"activity": s.get("activity"), "working": working, "seated": seated,
                                      "present": present, "guard": self.port.offers("guard"), "music": s.get("music")})
        if picked is None:
            self._waiting = moment, None
            return
        name, act, seconds = picked
        target = self.rng.choice(choices[act.kind])
        spec = self._tick_spec(act.kind, target, "tick", f"routine:{name}", seconds + LOOP_WAIT, act.variant)
        admitted, reason, behavior_id = self._offer(spec, s, now)
        if not admitted:
            self.routine.end(now, name)
            self._waiting = moment, spec if reason == "busy" else None
            return
        self._plan = {"name": name, "id": behavior_id, "end": None}

    def on_loop(self, now, s):
        """Spatial's motion clock between polls, ahead of the chooser's choices in the same step."""
        if self._loop_end is not None and now >= self._loop_end:
            self._loop_end = None
            record = self._running(self._plan["id"])
            if record is not None:
                self.port.cancel(record, "expired", "on_loop")
        if self.level in ("routine", "idle") and not self.port.body_taken() \
                and (self._plan is None or self._running(self._plan["id"]) is None):
            self._follow_routine(s, now, False, self._facts, self.port.posture() in SEATED_POSTURES)

    def _moment(self, s, working, seated, present, now):
        """What decides whether her routine can start something."""
        return (self.port.body_state.read()[1],
                tuple(i for i, r in self.port.active.items() if not r["spec"].get("chosen")), self.port.stage(),
                _speech(s) or self.port.speaking(s),
                s.get("activity"), s["typing"], s["fullscreen"], s["window_id"], self.port.window_state(s["window_id"]),
                dict(self.port.switches), working, seated, present,
                tuple(name for name in ACTS if self.routine.wants(name)))

    def _focus_walk(self, s, now):
        window_id = s["window_id"]
        if self._focus is None or self._focus["window_id"] != window_id:
            self._focus = {"window_id": window_id, "since": now, "moved": None}
        run = self._focus
        if window_id is None or now - run["since"] < FOCUS_SETTLE:
            return
        if run["moved"] is None:  # the first window that stays is where she starts, not a move
            run["moved"] = self._settled is not None and window_id != self._settled
            self._settled = window_id
        target = _window(window_id)
        if not run["moved"] or s["fullscreen"] or self._meeting or s.get("activity") in STILL \
                or not self._free(s, now, "short_walk", target) or self.port.performing():
            return
        run["moved"] = False
        if self.rng.random() < self.interaction.focus_walk_probability:
            channels, exits = TICKED["short_walk"]
            admitted, _, behavior_id = self._offer(
                _spec("short_walk", target, "user", "focus_change", 0, channels, exits,
                      round(self.rng.uniform(0.4, 0.7), 2), self.rng.uniform(60.0, 180.0)), s, now)
            if admitted:
                self._take_up(now, "walk", behavior_id)
