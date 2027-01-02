"""Spatial calls every entry under its lock."""
import json
import logging
import math

import c1
from character.behavior import POINTS
from character.routine import ACTS, OWN_EYES, WINDOW_TOP
from observation.body_state import settled
from observation.facing_decisions import GLANCE_LEASE
from observation.session_focus import ACCOMPANY, ATTEND

LOG = logging.getLogger(__name__)
# protocol/ids.json surfaces.dock_window_id
DOCK_WINDOW_ID = 2147483647
MOVES = ("attend", "quiet", "hard", "routine", "idle")
SHOTS = ("quiet", "routine", "idle")
GLANCE_LEVELS = ("speech", "attend", "hard", "routine", "idle")
HOLDING = ("wait", "guard", "fly", "sleep")
RENEW = 30.0  # seconds before their end
LOOP_WAIT = 60.0  # seconds a routine activity's behavior outlives its most: room to end on its loop's boundary
RENEWED = ("accompany", "sit", "listen", "attend_session")
TARGET_GONE = c1.PHASE_REASONS["blocked"] + ("covered",)
FOCUS_SETTLE = 10.0  # seconds the focus stays on another window before a walk toward it may be drawn
AFTER_DROP_STAND = 30.0  # seconds after the user's drag of her ends in which no seated behavior starts
STILL = ("typing", "gaming")
EYES = ("eyes", "head")
TICKED = {"idle": (("full_body",), ("speech_start",)),
          "observe": (EYES, ("focus_change", "target_gone")),
          "short_walk": (("full_body",), ("user_drag",)),
          "sit": (("full_body", "contact"), ("target_gone", "user_drag"))}
RIM_SETTLE = 1.5  # seconds the rim must have been near
RIM_LEASE = 6.0  # the Companion only renews while the edge remains usable
POSTURE = ("full_body", "contact")
REST_EXITS = ("speech_start", "session_state", "user_typing", "user_drag")
TYPING_GLANCE = 3.0  # seconds
COMPUTER_USE_GLANCE = 3.0  # seconds
WATCH_LOOK = 600.0  # seconds one look at the user's video lasts; one that ran out goes again while they watch
TOGETHER_LOOK = 30.0  # seconds she looks at the window picked for 一起看 before her eyes are back on the user
LOOK_BACK = 2.0  # seconds they stay there
WATCH_LEVELS = ("quiet", "hard", "routine", "idle")
FOCUS_GLANCE = 1.0  # seconds
EDGE = {"kind": "edge", "side": "nearest"}
STRIDES = (0.5, 3.3)  # strides of a short walk's step; the renderer cuts them to the room on its side
RETURN_EVERY = 3  # every this many short walks, she walks back to where she began, on the stage to its front line
STAGE_SHARE = 0.25  # share of her other short walks that go to a spot of the stage: with the returns, half of them all
SPOT_ACROSS = 0.8  # how far to either side a drawn spot lies, in shares of half the ground's width at its depth
SPOT_DEPTH = 2.5  # metres behind the front line a drawn spot lies at most
SPOT_NEAR = 0.5  # metres on the ground from her within which a drawn spot is drawn once more
RETURN_FACE = 10.0  # seconds she faces the user on a return
SEATED_POSTURES = ("sit", "floor", "lie")
THINK_SPELL = (60.0, 120.0)  # seconds she thinks while a session works before a relax spell, uniform
REST_SPELL = (90.0, 180.0)  # seconds she relaxes between two think spells of a working session, uniform
# return row -> (she faces the user, the welcome: "small", "full" or None, the report gesture)
RETURN_ROWS = {"look_welcome": (True, "small", False), "look_report": (True, None, True),
               "welcome": (False, "full", False), "welcome_report": (False, "full", True)}
GUIDE = ("user", "guide")
GUIDE_PRIORITY = 2
GUIDE_EXITS = ("target_gone", "user_drag")
GUIDE_LOOK = 600.0  # seconds a look at the pointed place lasts; one that ran out goes again while the place holds
GUIDE_WALK = 60.0  # seconds a walk to the pointed window's side lasts at most
THINK_AFTER = 0.4  # seconds a collaboration is at working out a step before she takes up her thinking motion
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
UNIT_TTL = 30.0  # seconds a unit is out for one place at most, C1's most for ttl_s
UNIT_RENEW = 5.0  # seconds before its time a unit at a place that still holds is renewed
INK_TTL = 30.0  # seconds, renewed before its clips after the hold would run out
UNIT_POINT_HOLD = 1.0  # seconds of a unit's point or hover once it arrived, after which it stays until called back or its time
UNIT_PRESS_HOLD = 0.3  # seconds of a press's hold, C1's least


def _spec(kind, target, source, event, priority, channels, exits, lifetime, display_session=None,
          turn_id=None, act=None):
    spec = {"type": kind, "target": target, "trigger": {"source": source, "event": event},
            "display_session": display_session, "turn_id": turn_id, "priority": priority, "channels": list(channels),
            "exit": list(exits), "lifetime": lifetime}
    if act is not None:
        spec["seat_act"] = act
    return spec


def _plays(s):
    """Whether the keys go to the window of 一起看: they play the game in it."""
    return bool((s.get("watch") or {}).get("front"))


def _key(spec):
    return (spec["type"], json.dumps(spec["target"], sort_keys=True), spec["trigger"]["source"],
            spec["trigger"]["event"], spec["display_session"], spec["turn_id"], spec.get('facing_yaw'),
            spec.get("layer"), json.dumps(spec.get("clip"), sort_keys=True), spec.get("seat_act"))


def _asked(spec):
    """What a perform asks the renderer to play, as payload:id; None for any other behavior."""
    if spec["type"] != "perform":
        return None
    return next(f"{key}:{spec[key]['id']}" for key in c1.PAYLOADS if key in spec)


def _speech(s):
    return s["user_speaking"] or s["voicing"]


def _window(window_id):
    return {"kind": "window", "window_id": window_id, "side": None}


def _target_key(kind, target):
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
    return spec["type"], spec["trigger"]["event"], _target_key(spec["type"], spec["target"]), spec.get("seat_act")


def _guided(record):
    trigger = record["spec"]["trigger"]
    return (trigger["source"], trigger["event"]) == GUIDE


def _spot(scene, place):
    """A pointed place's (middle {x, y, display_id} in global points, window or None for a place in none), None when the
    scene lacks its window or its display."""
    if scene is None:
        return None
    window, rect = None, place["rect"]
    if place["window_id"] is not None:
        window = next((w for w in [*scene["windows"], *scene["pointed"]] if w["window_id"] == place["window_id"]), None)
        if window is None:
            return None
    frame = window["frame"] if window else {"x": 0, "y": 0, "h": scene["main_height"]}
    down = rect["y"] + rect["height"] / 2
    x = round(frame["x"] + rect["x"] + rect["width"] / 2, 1)
    y = round(frame["y"] + (down if scene["y_down"] else frame["h"] - down), 1)
    on = window or next((s for s in scene["screens"] if _inside(s["frame"], x, y)), None)
    return on and ({"x": x, "y": y, "display_id": on["display_id"]}, window)


def _inside(frame, x, y):
    return frame["x"] <= x <= frame["x"] + frame["w"] and frame["y"] <= y <= frame["y"] + frame["h"]


def _moved(scene, window, place):
    """The place's observed bounds run y down."""
    bounds = window and place["target"].get("bounds")
    if bounds is None:
        return False
    frame, rect = window["frame"], place["rect"]
    x, y = bounds["x"] + rect["x"] + rect["width"] / 2, bounds["y"] + rect["y"] + rect["height"] / 2
    return not frame["x"] <= x <= frame["x"] + frame["w"] \
        or scene["y_down"] and not frame["y"] <= y <= frame["y"] + frame["h"]


def _spot_rect(spot, place):
    """A pointed place's rect in global points round its middle, x, y the corner nearest the origin."""
    w, h = place["rect"]["width"], place["rect"]["height"]
    return {"kind": "rect", "x": round(spot["x"] - w / 2, 1), "y": round(spot["y"] - h / 2, 1), "w": w, "h": h,
            "display_id": spot["display_id"]}


def _same_place(a, b):
    return {k: v for k, v in a.items() if k != "act"} == {k: v for k, v in b.items() if k != "act"}


class Director:
    def __init__(self, port, rng, routine, interaction):
        self.port, self.rng, self.routine, self.interaction = port, rng, routine, interaction
        self.arrived = lambda place, on_way=False, unit=False, why=None: None
        self._rows = set()
        self.loop_end = None  # clock time of her routine plan's end while the last poll waits for it
        self._facts = None
        self._waiting = None
        # scope -> (_key or None for any, why, context): an intent in scope is held back while _lasts
        self._latched = {}
        self.level = None
        self._rim = None  # ((window_id, generation) she stands behind, clock time it was first and last near)
        self._focus = None  # {window_id, since, moved: None until it stays FOCUS_SETTLE}
        self._settled = None
        self._edge = None  # from quiet entry until it ends: {pending, walk: the edge walk's id or None, parked}
        self._dropped_at = -math.inf  # clock time the user's last drag of her ended
        self._steps = 0
        # kept until one runs: a target drawn at each poll would never match the one refused
        self._step = None
        self.facts, self.behavior = None, None
        self.favourite = lambda offer: False  # plays, through offer, a motion the user kept: whether it plays one
        self.activity = None
        self._given = self._shown = None
        self._one_shot = None
        self._fidget_owed = False
        self._spell = None
        self._asleep = False
        self._meeting = False
        self.calm = False  # she does less of her own accord
        self._asked = None
        # {place, since, first: of this pointing, walked, pointed, beyond, unit: its id, None untried, False none}
        self._guiding = None
        self._no_unit = False
        self._pondering = False  # her thinking motion is on for a collaboration
        self._rose = None
        self._ink = None
        self._stand_until = -math.inf  # clock time until which no seated behavior starts (GUIDE_STAND)
        self._computer_use = {}
        self._watching = None  # the behavior id of her look at the user's video
        self._look_back = -math.inf  # clock time her last look at the window picked for 一起看 ends
        self._glance = None  # {eyes, turn: their behavior ids or None, yaw, until}

    def guided(self, place):
        """Guide.on_change, from its thread; None calls her unit back at once, as no poll runs while she is hidden."""
        previous, self._asked = self._asked, place
        if place is None:
            self.port.end_units()
        if previous != place and any(p and (p.get("gesture") or p.get("act")) for p in (previous, place)):
            # Only schedule the normal poll. Never do a synchronous poll under Guide's callback lock.
            self.port.wake()

    def guide_scene(self, previous, scene):
        place = self._asked
        if not place or not place.get("gesture") or "rect" not in place or scene is None:
            return
        found = _spot(scene, place)
        if found and not _moved(scene, found[1], place):
            old = _spot(previous, place)
            if not old or _moved(previous, old[1], place):
                self.port.wake()

    def pointing(self):
        return self._asked is not None

    def set_interaction(self, interaction):
        self.interaction = interaction

    def window_rim(self, target, now):
        if target is None:
            self._rim = None
            return
        key = (target["window_id"], target["generation"])
        previous = self._rim
        first = previous[1] if previous and previous[0] == key and now - previous[2] <= RIM_LEASE else now
        self._rim = (key, first, now)

    def dropped(self, now):
        self._dropped_at = now

    def reset(self):
        self._rim = None
        self._given = self._shown = self._one_shot = None
        self._no_unit = False

    def forget(self):
        self._latched = {scope: latch for scope, latch in self._latched.items() if scope[0] == "target"}
        self._waiting = None

    def user_took_body(self):
        # A walk to the edge belongs to the moment quiet began. It must not
        # come back on a late busy receipt or once the user lets go.
        self._edge = self._waiting = self._step = None
        self._fidget_owed = False

    def stage_event(self, name):
        self._latched = {scope: latch for scope, latch in self._latched.items()
                         if scope[0] != "target" or _window_of(latch[2][0]) is not None}
        if self._edge is not None and (to_edge := self._running(self._edge["walk"])) is not None:
            self.port.cancel(to_edge, "expired", "stage_event")
        walk = name == "stage.quiet" and not self.port.body_taken()
        self._edge = {"pending": True, "walk": None, "parked": False} if walk else None

    def return_activity(self, row):
        """A return row's face as (yaw, reason, hold seconds) or None, its welcome, and whether it reports."""
        look, welcome, report = RETURN_ROWS[row]
        return (0.0, "the user came back", RETURN_FACE) if look else None, welcome, report

    def diag(self):
        return {"parked": bool(self._edge and self._edge["parked"]),
                "edge_pending": bool(self._edge and self._edge["pending"])}

    def on_dropped(self, record, why):
        if why != "replaced":
            self._rows.discard(record["behavior"]["behavior_id"])
        if why == "covered" and record["behavior"]["target"] is not None:
            self._latch(record["spec"], why)
        if why == "expired":
            self._unsend(record)

    def on_ended(self, record, reason):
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
        renewed = self.port.records.get(record["behavior"]["replaces"])
        if outcome == "rejected" and renewed is not None and _key(renewed["spec"]) == _key(record["spec"]):
            self._hand_over(behavior_id, renewed["behavior"]["behavior_id"])
        self._rows.discard(behavior_id)
        if outcome in ("rejected", "blocked", "lost", "expired"):
            self._unsend(record)
        if outcome == "rejected" and reason == "switch_off":
            self._latch(record["spec"], reason)
        if outcome in ("rejected", "blocked") and self.routine.plan is not None \
                and behavior_id == self.routine.plan["id"]:
            self.routine.withdraw()
        if outcome == "rejected" and record["spec"]["trigger"]["source"] == "tick" and "motion" in record["spec"]:
            self._fidget_owed = True
        if outcome == "interrupted" and reason == "covered" and record["behavior"]["type"] == "sit" \
                and target is not None:
            self._latch(record["spec"], "covered")
        edge = self._edge
        if edge is not None and edge["walk"] == behavior_id:
            edge["walk"] = None
            if outcome == "lost" or outcome == "rejected" and reason == "busy":
                edge["pending"] = True
            else:
                edge["parked"] = True
        if record["behavior"]["type"] == "dispatch_unit":
            self._unit_ended(record, reason)

    def _running(self, behavior_id):
        """The record of behavior_id while it runs and does not exit, else None."""
        record = self.port.active.get(behavior_id)
        return None if record is None or record.get("exiting") else record

    def _playing(self):
        """The running record of her routine plan's behavior, or None."""
        return self.routine.plan and self._running(self.routine.plan["id"])

    def _hand_over(self, old, new):
        if old in self._rows:
            self._rows.discard(old)
            self._rows.add(new)
        if self.routine.plan is not None and self.routine.plan["id"] == old:
            self.routine.plan["id"] = new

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
        elif guiding["place"].get("act") == "press":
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
        if self._level(s) == "routine" and record.get("ended") is None:
            self.on_loop(now, s)

    def suspend(self, now):
        self.user_took_body()
        self.forget()
        self.routine.pause(now)
        self.loop_end = self._one_shot = self._given = self._rim = None
        if self.level != "held":
            self.port.trace_level(self.level, "held", "body_taken")
            self.level = "held"

    def note_focus(self, s, now):
        """At every step, also while the user has her dance and poll is not called."""
        if self._focus is None or self._focus["window_id"] != s["window_id"]:
            self._focus = {"window_id": s["window_id"], "since": now, "moved": None}

    def poll(self, s, now, facts=None):
        self.loop_end = None
        self._follow_guide(now)
        sitting = any(r["behavior"]["type"] == "sit" for r in self.port.active.values())
        self.routine.advance(now, sitting, away=facts is not None and facts["presence"] == "afk",
                             rate=self.interaction.need_rate, typing=self._typing(s))
        seated = self.port.posture() in SEATED_POSTURES
        if facts is not None:
            facts = {**facts, "needs_user": _needs_user(s), "fullscreen": s["fullscreen"]}
        self._facts = facts
        previous = self.level
        above = self._level(s)
        hard = None if facts is None else self._spell_of(
            self.routine.hard(now, facts, seated, self.port.offers,
                              start=above == "routine" or above == "quiet" and s["fullscreen"]), now)
        self._asleep = hard is not None and hard[0] == "sleep"
        self._meeting = facts is not None and facts["meeting"]
        self.calm = self._meeting or s["typing"] or s["fullscreen"] or self.port.stage() == "quiet"
        rest = self._rest(s, now)
        event = self._event(s, seated)
        if not self._typing(s):  # her eyes are free again for a video in the same window
            for record in self._row_records():
                if record["behavior"]["trigger"]["event"] == "typing":
                    self.port.cancel(record, "expired", "typing_over")
        if event is None:
            self._latched.pop(("sent", "row"), None)
        if rest is None:
            self._latched.pop(("sent", "rest"), None)
        self.level = level = "hard" if above == "routine" and hard is not None and hard[0] in HOLDING else above
        self._glance_turn(s, now)
        if level == "give_way" and self.port.stage() != "offstage" or level == "quiet" and s["fullscreen"]:
            aside = self._guiding is not None and self._guiding["place"].get("gesture") == "live"
            if aside:
                self._guide_aside(s, now)
            if not aside or event is None or not set(event["channels"]) & set(EYES):
                self._row(event, s, now)
            if level == "quiet":
                self._edge_walk(s, now)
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
            if rest is not None and not self.port.held() and not self.port.performing() \
                    and (level != "quiet" or edge is None
                         or not edge["pending"] and edge["walk"] not in self.port.active):
                self._offer(rest, s, now, "rest")
            plan = self.routine.plan
            if not seated or plan is not None and s.get("watch") and plan["name"] in OWN_EYES:
                self._follow_routine(s, now, True, facts, seated)
        elif level == "routine":
            thinking = hard is not None and seated
            self._renew(s, now, (event,), thinking)
            self._row(event, s, now)
            self._focus_walk(s, now)
            if not self._sit_from_cover(s, now):
                self._follow_routine(s, now, False, facts, seated, thinking)
            self._typing_nod()
            if self.routine.plan is None and not any(r["spec"]["trigger"]["source"] == "tick"
                                              for r in self.port.active.values()):
                self.level = "idle"
        self._watch(s, now)
        if self.level != previous:
            self.port.trace_level(previous, self.level, self._why(s, hard))
        if facts is not None:
            self._show(s, now, facts, hard)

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
        stage = self.port.stage()
        if self.port.body_taken():
            return "held"
        if self.port.gives_way():
            return "give_way"
        if stage == "offstage":
            return "offstage"
        if s["fullscreen"]:
            return "quiet"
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
        if level == "quiet":
            return "fullscreen" if s["fullscreen"] else "stage"
        if level == "speech":
            return next(key for key in ("user_speaking", "voicing", "speaking") if s[key])
        if level == "hard":
            return f"{hard[0]}:{hard[1]}"
        if level == "routine":
            return "routine" if self.routine.plan is None else "routine:" + self.routine.plan["name"]
        return {"held": "body_taken", "give_way": "give_way", "offstage": "stage", "returned": "return", "guide": "pointing",
                "attend": "needs_user", "idle": "nothing_runs"}[level]

    def _row(self, event, s, now):
        if event is None:
            return
        admitted, _, behavior_id = self._offer(event, s, now, "row", self._row_records())
        if admitted:
            self._rows.add(behavior_id)

    def _row_records(self):
        return [r for r in self.port.active.values() if r["behavior"]["behavior_id"] in self._rows]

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
        kind, target = spec["type"], spec["target"]
        if self.port.running_key(_key(spec)):
            return "running"
        why = self._barred(kind, target, now, _asked(spec), _key(spec))
        if why is not None:
            return why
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

    def _barred(self, kind, target, now, asked=None, key=None):
        if self.port.unsupported(kind, target, asked):
            return "unsupported"
        if self.port.busy_on(kind, target, key):
            return "busy"
        if kind == "sit" and now - self._dropped_at < AFTER_DROP_STAND:
            return "dropped"
        return "stood" if kind == "sit" and now < self._stand_until else None

    def _latch(self, spec, reason):
        kind, target = spec["type"], spec["target"]
        if reason in ("busy", "unsupported"):
            return
        if reason in TARGET_GONE:
            self._latched = {scope: latch for scope, latch in self._latched.items() if scope[0] != "target"
                             or _window_of(latch[2][0]) is None or latch[2][1][0] is not None and self._lasts(latch[1], latch[2], None)}
            self._latched[("target", _target_key(kind, target))] = (None, reason, (target, self._place(target)))
            return
        context = {"switch_off": self.port.allowed(), "stage": self.port.stage()}.get(reason)
        if reason == "stage":
            LOG.warning("%s from %s refused on stage %s past the priority table", kind, spec["trigger"]["source"],
                        context)
        self._latched[("intent", _identity(spec))] = (_key(spec), reason, context)

    def _place(self, target):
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
        if why in TARGET_GONE:
            return self._place(context[0]) == context[1]
        if why in ("user_play", "local"):
            return self.port.body_taken()
        if why in ("speech", "posture"):
            return _speech(s) or self.port.speaking(s)
        if why == "switch_off":
            return self.port.allowed() == context
        if why == "typing":
            return bool(s[why])
        if why == "stage":
            return self.port.stage() == context
        return True

    def _show(self, s, now, facts, hard):
        if hard is not None:
            name, cause = hard
        else:
            plan = self.routine.plan
            act = plan and ACTS.get(plan["name"])
            name = act.activity if act and act.activity else "relax" if facts["presence"] == "active" else "idle"
            cause = "routine:" + plan["name"] if act and act.activity else "default"
        mood, face = self.behavior.mood(), self.behavior.face()
        shot = self._one_shot
        if shot is not None and (self.level not in SHOTS or not self.port.acting(shot["name"])):
            if shot["name"] == "yawn" and self.level in SHOTS:
                self.routine.yawned()
            shot = self._one_shot = None
        elif shot is None and self.level in SHOTS:
            shot = self._trigger(s, now, name, hard is None)
        given = (name, mood)
        if shot is not None:
            name, mood, face, cause = shot["name"], shot["mood"] or mood, shot["mood"] or face, shot["cause"]
            if not shot["detour"]:
                given = (name, shot["clip"])
        label = (name, mood, face)
        pondered, self._pondering = self._pondering, self.level == "guide" and self._guiding["place"].get("gesture") == "think" \
            and now - self._guiding["since"] >= THINK_AFTER
        if self._pondering:
            given = "think", mood
        if given != self._given and (self.level in MOVES or self._pondering or pondered):
            self._given = given
            self.port.set_activity(*given)
        if label != self._shown:
            previous, self._shown = self._shown and self._shown[0], label
            reason = "hard_rule" if hard is not None and shot is None else "rules"
            self.behavior.show(name, mood, face, reason, cause, previous)
        self.activity = name

    def _trigger(self, s, now, sustained, free):
        """The one-shot whose trigger fires now, started, or None. clip: the mood that chooses its clip; mood: the one that shows, None for the one she is in."""
        shot = None
        owed, self._fidget_owed = self._fidget_owed, False
        due = sustained != "sleep" and self.behavior.reaction(now)
        urge = None if due or not free or self.port.held() else "fidget" if owed else self.routine.urge(sustained == "relax", self.calm)
        if due:
            mood, first = due
            clip = first if first is not None and self.port.acts("react", first) else mood
            shot = {"name": "react", "clip": clip, "mood": mood if first is None else None, "cause": "result", "detour": False}
        elif urge is not None and not (urge == "fidget" and not owed and self._favourite(s, now)):
            shot = {"name": urge, **({"clip": "sleepy", "mood": "sleepy", "cause": "tired"} if urge == "yawn"
                                     else {"clip": "normal", "mood": None, "cause": "restless"}),
                    "detour": urge == "fidget" and self.port.fidget("normal")}
        if shot is not None:
            self._one_shot = shot
        return self._one_shot

    def _favourite(self, s, now):
        if any(r["behavior"]["type"] in c1.EXECUTORS and not r["spec"].get("chosen") for r in self.port.active.values()):
            return False
        return self.favourite(lambda spec: self.port.submit(spec, s, now)[:2])

    def _sit_from_cover(self, s, now):
        """From behind a window she sits on its top; also True until the renderer tells that her walk there is over."""
        rim, capabilities, places = self._rim, self.port.capabilities, self.port.body_state.places
        if (rim is None or capabilities is None or now - rim[1] < RIM_SETTLE or now - rim[2] > RIM_LEASE
                or self.port.stage() != "normal" or self.port.held() or self.port.body_taken() or self.port.performing() or _speech(s)
                or self._meeting or s.get("activity") == "gaming"
                or self.routine.plan is not None and self.routine.plan["name"] != "idle" and self._playing() is not None
                or any(set(r["behavior"]["channels"]) & {"full_body", "contact"}
                       and (r["behavior"]["type"] != "idle" and not r["spec"].get("chosen") or r["behavior"]["priority"] > 0 or r.get("exiting"))
                       for r in self.port.active.values())
                or not self.routine.wants(WINDOW_TOP)):
            return False
        target = _window(rim[0][0])
        if places is not None and any(t["window_id"] == target["window_id"] and t["why"] == "busy" for t in places["window_tops"]):
            return True
        if not self._free(s, now, "sit", target):
            return False
        channels, exits = TICKED["sit"]
        admitted, _, behavior_id = self._offer(_spec("sit", target, "tick", "window_rim", 0, channels, exits, 90.0), s, now)
        if admitted:
            self.routine.take(now, WINDOW_TOP, behavior_id)
        return admitted

    def _edge_walk(self, s, now):
        edge = self._edge
        if edge is None or not edge["pending"] or self.port.held():
            return
        spec = _spec("short_walk", dict(EDGE), "decision", "stage_quiet", 0, ("full_body",), ("user_drag",), 60.0)
        parked = "seated" if self.port.posture() in SEATED_POSTURES \
            else "unsupported" if self.port.unsupported("short_walk", EDGE) \
            else "switch_off" if self.port.forbidden("short_walk", EDGE) else None
        if parked is not None:
            edge.update(pending=False, parked=True)
            self._untaken(edge, spec, parked)
            return
        if self.port.performing():
            return
        held = self._held(spec, s, now)
        if held is not None:
            self._untaken(edge, spec, held)
            return
        admitted, _, behavior_id = self._offer(spec, s, now, lapsed=self._row_records())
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
        at_user = place is not None and place.get("gesture") == "user"
        if place is None or place.get("act") or place.get("gesture") in ("user", "look", "think"):
            ink, self._ink = self._running(self._ink), None
            if ink is not None:
                self.port.request_end(ink, "_follow_guide")
        if place is not None:
            self._end_guided("replaced", "dispatch_unit", "listen", *(("observe",) if at_user else ()))
            if guiding is not None and _same_place(place, guiding["place"]):
                guiding.update(place=place, unit=None)
                return
            self._end_guided("expired", "short_walk")
            self._guiding = {"place": place, "since": now, "first": guiding is None, "walked": False,
                             "pointed": False, "beyond": False, "unit": None}
            return
        self._guiding = None
        if self._rose is not None:
            self._rose, self._stand_until = None, now + GUIDE_STAND
        self._end_guided("expired", "observe", "listen", "short_walk", "dispatch_unit")

    def _end_guided(self, reason, *kinds):
        for record in list(self.port.active.values()):
            if _guided(record) and record["behavior"]["type"] in kinds and not record.get("exiting"):
                self.port.cancel(record, reason, "_follow_guide")

    def _guide(self, s, now):
        guiding = self._guiding
        if guiding["place"].get("gesture") == "user":
            self._offer(_spec("listen", {"kind": "user"}, *GUIDE, GUIDE_PRIORITY, EYES, ("user_drag",), GUIDE_LOOK), s, now)
            return
        look, scene, found = self._guide_look(s, now)
        if self._ink is not None:
            self._draw(s, now)
        if any(_guided(r) and r["behavior"]["type"] == "perform" and r["behavior"]["behavior_id"] != self._ink
               for r in self.port.active.values()):
            return
        if found is None and now - guiding["since"] < GUIDE_SCENE:
            return
        gesture = guiding["place"].get("gesture")
        if gesture in ("look", "think") or gesture and found is None:
            return
        if gesture in ("live", "unit") and found[0]["display_id"] != scene["display_id"]:
            return
        if gesture == "unit" or gesture == "live" and not self._reaches(scene, found[0]):
            self._keep_unit(s, now, found[0])
            if guiding["unit"] and not guiding["place"].get("act"):
                self._draw(s, now)
            return
        stands = found is None or gesture == "live" or self._ink is not None \
            or self._guide_walk(s, now, scene, *found)
        self._keep_unit(s, now, found[0] if found is not None and guiding["beyond"] else None)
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
        """Her eyes and head on the pointed place: (the look or None, the scene, _spot's find or None)."""
        guiding = self._guiding
        scene = self.port.window_scene.last
        found = _spot(scene, guiding["place"])
        if found is not None and _moved(scene, found[1], guiding["place"]):
            found = None
        if found is None and guiding["place"]["window_id"] is None:
            return None, scene, None
        target = _window(guiding["place"]["window_id"]) if found is None else {"kind": "point", **found[0]}
        look = _spec("observe", target, *GUIDE, GUIDE_PRIORITY, EYES, GUIDE_EXITS, GUIDE_LOOK)
        self._offer(look, s, now)
        return look, scene, found

    def _guide_aside(self, s, now):
        _, scene, found = self._guide_look(s, now)
        if found is None or found[0]["display_id"] != scene["display_id"]:
            return
        self._keep_unit(s, now, found[0])

    def _reaches(self, scene, spot):
        body = scene["body"]
        low = body["y"] - (body["h"] * REACH if scene["y_down"] else 0)
        high = body["y"] + body["h"] * (1 if scene["y_down"] else 1 + REACH)
        return abs(spot["x"] - (body["x"] + body["w"] / 2)) <= body["w"] * NEAR and low <= spot["y"] <= high \
            and self.port.posture() not in SEATED_POSTURES \
            and not any(r["behavior"]["type"] == "short_walk" and not r.get("exiting")
                        for r in self.port.active.values())

    def _guide_walk(self, s, now, scene, spot, window):
        """None where she cannot stand."""
        guiding, active, rose = self._guiding, self.port.active.values(), self._rose
        seated = self.port.posture() in SEATED_POSTURES
        if rose is not None and not rose["stood"]:
            if seated or rose["sit"]["phase"] not in c1.ENDED:
                return False
            rose["stood"] = True
        stays = None if seated else True
        body, frame = scene["body"], window["frame"]
        here, left, right = body["x"] + body["w"] / 2, frame["x"], frame["x"] + frame["w"]
        clear = body["w"] / 2 + GUIDE_GAP
        stand = left - clear if here < left else right + clear if here > right \
            else left - clear if spot["x"] - left < right - spot["x"] else right + clear
        places = self.port.body_state.places
        span = places and places["walk"]["right_pt"] - places["walk"]["left_pt"]
        mine = not guiding["walked"]
        away = abs(spot["x"] - here) > body["w"] * NEAR and abs(stand - here) > body["w"] * NEAR \
            or bool(span) and abs(spot["x"] - here) >= span * FAR
        if not seated and any(r["behavior"]["type"] == "sit" or r["behavior"]["type"] == "short_walk" and _guided(r)
                              for r in active):
            return False
        if not mine or scene["her"] not in ("free", "attached"):
            return stays
        target = {"kind": "point", "x": stand, "y": spot["y"], "display_id": window["display_id"]}
        seat = self.leavable() if seated else None
        if not span or scene["her"] == "attached" or seated and seat is None \
                or not self.port.capable("short_walk", target) or self.port.forbidden("short_walk", target):
            guiding["beyond"] = away
            return stays
        least = body["w"] * NEAR if guiding["first"] else span * STAY
        if not least < abs(spot["x"] - here) < span * FAR or abs(stand - here) <= body["w"] * NEAR:
            guiding["beyond"] = abs(spot["x"] - here) >= span * FAR
            return stays
        if not places["walk"]["left_pt"] <= stand <= places["walk"]["right_pt"]:
            guiding["beyond"] = away
            return stays
        if seat is not None:
            self.port.cancel(seat, "expired", "_guide_walk")
            self._rose = {"sit": seat, "stood": False}
            self.arrived(guiding["place"], on_way=True)
            return False
        admitted, reason, _ = self._offer(_spec("short_walk", target, *GUIDE, GUIDE_PRIORITY, ("full_body",),
                                                GUIDE_EXITS, GUIDE_WALK), s, now)
        guiding["walked"] = admitted
        if admitted:
            self.arrived(guiding["place"], on_way=True)
        guiding["beyond"] = reason == "unsupported"
        return reason == "unsupported"

    def leavable(self, later=False):
        """Her floor sit, or the window seat her routine chose, when she can leave it now (later: or once what plays
        over it ends), else None. The renderer brings her down from a window without a clip of hers."""
        held = next((r for r in self.port.active.values() if r["behavior"]["type"] == "sit"), None)
        if self._rose is not None or held is None or held.get("exiting") \
                or not later and (held["phase"] != "running" or self.port.performing()):
            return None
        if held["behavior"]["target"] is not None:
            return held if held["behavior"]["trigger"]["source"] == "tick" else None
        pack = self.port.chooser.pack if self.port.chooser is not None else None
        end = (pack.seat_use or {}).get("exit") if pack is not None else None
        return held if end in (pack.lengths if pack is not None else ()) and pack.posture(end) == "stand" else None

    def _send_unit(self, s, now, spot):
        """The behavior id her unit went out as; False: none goes to this place, None: a later poll may send it."""
        capabilities, chooser = self.port.capabilities, self.port.chooser
        if self._no_unit or chooser is not None and not chooser.pack.unit:
            return False
        if chooser is None or capabilities is None or not capabilities.get("dispatch_unit", False):
            return None
        place = self._guiding["place"]
        act = place.get("act", "point")
        press = act == "press"
        spec = _spec("dispatch_unit", _spot_rect(spot, place), *GUIDE, GUIDE_PRIORITY, UNIT_CHANNELS,
                     UNIT_EXITS, UNIT_TTL)
        spec.update(act=act, hold_s=UNIT_PRESS_HOLD if press else UNIT_POINT_HOLD,
                    returns=press, ttl_s=UNIT_TTL)
        admitted, _, behavior_id = self._offer(spec, s, now)
        if not admitted:
            return None
        self.arrived(place, on_way=True)
        return behavior_id

    def _keep_unit(self, s, now, spot):
        """Sends her unit to the place, whose middle spot is (None: sends none), once, and renews the one that is out."""
        guiding = self._guiding
        record = self._running(guiding["unit"])
        if spot is not None and record is not None:
            target = _spot_rect(spot, guiding["place"])
            moved, guiding["moved"] = guiding.get("moved"), target
            if target != record["behavior"]["target"] and target == moved:  # the window came to rest elsewhere
                self.port.cancel(record, "replaced", "_keep_unit")
                guiding["unit"] = None
        if spot is not None and guiding["unit"] is None:
            guiding["unit"] = self._send_unit(s, now, spot)
        record = self._running(guiding["unit"])
        if record is None or record["behavior"]["expires_at_ms"] - now * 1000 > UNIT_RENEW * 1000:
            return
        admitted, _, renewal = self.port.submit(record["spec"], s, now, renews=record)
        if admitted:
            guiding["unit"] = renewal

    def _point(self, s, now):
        guiding, chooser = self._guiding, self.port.chooser
        drawing = None if guiding["place"].get("act") else self._draw(s, now)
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
        """ttl_s: it holds the chain's loop, None plays it once."""
        chain, hold, timed = pack.reaction_chain(start, ttl_s is not None)
        clip = {"id": start, **({"chain": chain} if chain else {}), **({"hold": hold} if hold else {}),
                **({"hold_s": {c: round(t, 3) for c, t in timed.items()}} if timed else {})}
        lifetime = ttl_s or sum(pack.lengths[c] + timed.get(c, 0.0) for c in [start] + chain) + ONE_SHOT_WAIT
        spec = _spec("perform", None, *GUIDE, GUIDE_PRIORITY, c1.LAYER_CHANNELS["base"], exits, lifetime)
        spec.update(clip=clip, layer="base", **({"ttl_s": ttl_s} if ttl_s else {}))
        return self._offer(spec, s, now)

    def _draw(self, s, now):
        """None for a pack without one."""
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
        if s["fullscreen"] or self.port.forbidden("sit", None) or not self._reachable("sit", None) \
                or not self.resting(s, now):
            return None
        return _spec("sit", None, "user", "rest", 1, POSTURE, REST_EXITS, 600.0, act="rest")

    def _look(self, s, now, window_id, source, event, seconds, exits=("focus_change", "target_gone")):
        return self._offer(_spec("observe", _window(window_id), source, event, 1, EYES, exits, seconds), s, now)

    def _watch(self, s, now):
        """The renderers read the event "watching": her eyes move in the window and turn back to the user now and then,
        while it is the front one. Elsewhere they stay on it, so a look at the window of 一起看 is over after a while."""
        together = s.get("watch")
        window_id = together["window_id"] if together else s["window_id"] if s.get("activity") == "watching" else None
        if window_id is not None and self.level in WATCH_LEVELS:
            if self.port.held() or together and 0 <= now - self._look_back < LOOK_BACK:
                return
            channels, exits = TICKED["observe"]
            spec = _spec("observe", _window(window_id), "user", "watching", 0, channels, ("target_gone",) if together else exits,
                         TOGETHER_LOOK if together else WATCH_LOOK)
            if (record := self._running(self._watching)) is not None and record["spec"]["exit"] != spec["exit"]:
                self.port.cancel(record, "expired", "watch_over")
            admitted, _, behavior_id = self._offer(spec, s, now)
            if admitted:
                self._watching = behavior_id
                self._look_back = now + TOGETHER_LOOK if together else -math.inf
        elif (record := self._running(self._watching)) is not None:
            self.port.cancel(record, "expired", "watch_over")

    def resting(self, s, now):
        return self._asleep and not _speech(s) and not s["typing"]

    def typing(self, s, now):
        if s["window_id"] is None or self.level == "guide" or self.port.held() or _plays(s):
            return
        self._look(s, now, s["window_id"], "user", "typing", TYPING_GLANCE)

    def focus_change(self, s, now, window_id):
        if self.level != "guide" and not self.port.held():
            # s may still name the window left: its own focus_change would end the look at once
            self._look(s, now, window_id, "user", "focus_change", FOCUS_GLANCE, ("target_gone",))

    def computer_use(self, s, now, app, window_id):
        if self._computer_use.get(app.casefold()) == window_id or self.level == "guide" or self.port.held():
            return
        if self._look(s, now, window_id, "session", "computer_use", COMPUTER_USE_GLANCE)[0]:
            self._computer_use[app.casefold()] = window_id

    def glance(self, s, now, window_id, yaw):
        """None when her eyes or her body turn, else what holds both back."""
        if self.level not in GLANCE_LEVELS:
            return "level"
        admitted, reason, eyes = self._look(s, now, window_id, "speech", "glance", GLANCE_LEASE)
        self._glance = {"eyes": eyes, "turn": None, "yaw": yaw, "until": now + GLANCE_LEASE}
        self._glance_turn(s, now)
        if admitted or reason == "running" or self._glance["turn"] is not None:
            return None
        self._glance = None
        return reason

    def glance_over(self):
        """The renderer turns a body no face holds back to the front."""
        glance, self._glance = self._glance, None
        for record in (self._running(glance[part]) for part in ("eyes", "turn")) if glance else ():
            if record is not None:
                self.port.cancel(record, "expired", "glance_over")

    def _glance_turn(self, s, now):
        """Tried again at each poll of the lease until her body is free for it."""
        glance = self._glance
        if glance is not None and glance["yaw"] is not None and glance["turn"] is None and now < glance["until"] \
                and s.get("may_turn") and self.level in GLANCE_LEVELS:
            glance["turn"] = self.port.glance_turn(s, glance["yaw"])

    def _typing(self, s):
        return s["typing"] and not _plays(s)

    def _typing_nod(self):
        if not self._meeting and not self.port.held() and self._one_shot is None and not self.port.performing() and self.routine.urge_nod():
            self.port.gesture("acknowledge")

    def _event(self, s, seated):
        """The highest event row that holds now, or None."""
        if s["fullscreen"]:
            return _spec("idle", None, "session", "fullscreen", 3, ("full_body",), ("focus_change",), 600.0)
        if s["user_speaking"]:
            return _spec("listen", {"kind": "user"}, "user", "speech_start", 2, EYES, ("speech_end",), 120.0)
        if s['session'] is not None and s['session'].startswith('role:') and \
                s['state'] in ('awaiting_input', 'awaiting_approval'):
            return _spec('listen', {'kind': 'user'}, 'agent', 'session_state:' + s['state'], 1, EYES,
                         ('session_state',), 300.0, display_session=s['session'])
        if s["speaking"]:
            spec = _spec("think", None, "speech", "turn_start", 2, EYES, ("speech_start", "session_state"),
                         120.0, turn_id=s["line_id"])
            if trace := s.get("turn_trace"):
                spec.update(zip(("trace_id", "trace_turn_id", "trace_epoch"), trace))
            return spec
        if self._typing(s) and not self.port.held():
            return _spec("accompany", None, "user", "typing", 2, EYES, ("focus_change",), 600.0)
        session, state = s["session"], s["state"]
        if session is not None and state in ATTEND:
            toward = session in s["related"] and not (seated and _needs_user(s))
            target = {"kind": "session", "display_session": session, "window_id": s["window_id"] if toward else None}
            return _spec("attend_session", target, "session", f"session_state:{state}", 1, EYES, ("session_state",),
                         300.0, display_session=session)
        if session is not None and state in ACCOMPANY:
            return _spec("accompany", None, "session", f"session_state:{state}", 1, EYES, ("session_state",),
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
            # An agent's seat has a fixed end, even while she speaks or attends a session.
            if behavior["type"] == "sit" and behavior["trigger"]["source"] == "agent":
                continue
            if (_key(spec) in keys or seat and behavior["type"] == "sit") \
                    and not self.port.busy_on(behavior["type"], behavior["target"], _key(spec)):
                admitted, _, renewal = self.port.submit(spec, s, now, renews=record)
                if admitted:
                    self._hand_over(behavior["behavior_id"], renewal)

    def _free(self, s, now, kind, target):
        own = kind == "short_walk" or kind == "sit" and target is not None
        if self._barred(kind, target, now) or self.port.forbidden(kind, target) \
                or self.port.typing_bars(_spec(kind, target, "tick", None, 0, (), (), None), s) \
                or self._target_held(kind, target) \
                or kind == "short_walk" and self._edge is not None \
                or own and self.port.gave_way(now) \
                or own and self.port.switches.get("hold_free_walks") \
                or not self._reachable(kind, target):
            return False
        channels = set(TICKED[kind][0])
        for record in self.port.active.values():
            behavior = record["behavior"]
            if behavior["type"] == kind and behavior["target"] == target:
                return False
            if (behavior["priority"] > 0 or behavior['type']=='face' or record.get("exiting")) \
                    and channels & set(behavior["channels"]):
                return False
        return True

    def _reachable(self, kind, target):
        places = self.port.body_state.places
        if places is None or kind != "sit":
            return True
        if kind == "sit" and target is None:
            return places["floor_seat"]
        return any(t["window_id"] == target["window_id"] and t["sit"] for t in places["window_tops"])

    def _target_held(self, kind, target):
        latch = self._latched.get(("target", _target_key(kind, target)))
        return latch is not None and self._lasts(latch[1], latch[2], None)

    def _tick_spec(self, kind, target, event, lifetime, act):
        channels, exits = TICKED[kind]
        return _spec(kind, target, "tick", event, 0, channels, exits, lifetime, act=act)

    def _choices(self, s, now):
        window_id = s["window_id"]
        places = self.port.body_state.places
        scene_known = s["typing"] or self.port.window_scene.last is not None
        crosses = lambda target: scene_known and self.port.crosses_front(target)  # noqa: E731
        roomy = [side for side in ("left", "right") if (places is None or places["walk"][f"free_{side}"] > 0)
                 and not crosses({"kind": "step", "side": side})]
        stage = self._stage()
        if not self._step or (stage is None or crosses(self._step)
                              if self._step["kind"] == "stage" else self._step["side"] not in roomy):
            returns = (self._steps + 1) % RETURN_EVERY == 0
            if stage is not None and (returns or not roomy or self.rng.random() < STAGE_SHARE):
                self._step = self._draw_spot(stage, returns)
                if _apart(stage, self._step) < SPOT_NEAR:
                    self._step = self._draw_spot(stage, returns)
            else:
                self._step = roomy and {"kind": "step", "side": self.rng.choice(roomy),
                                        "strides": round(self.rng.uniform(*STRIDES), 2), "returns": returns}
        targets = {"idle": [None], "observe": [], "short_walk": [dict(self._step)] if self._step and not crosses(self._step) else [],
                   "sit": [None]}
        if window_id is not None:
            targets["observe"].append(_window(window_id))
            targets["sit"].append(_window(window_id))
        if places is not None and any(t["window_id"] == DOCK_WINDOW_ID for t in places["window_tops"]):
            targets["sit"].append(_window(DOCK_WINDOW_ID))
        free = {kind: [t for t in found if self._free(s, now, kind, t)] for kind, found in targets.items()}
        return {**free, WINDOW_TOP: [t for t in free["sit"] if _window_of(t) == window_id is not None]}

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
        present = facts is None or facts["presence"] == "active"
        plan = self.routine.plan
        if plan is not None:
            record = self._playing()
            if record is not None:
                if s.get("watch") and plan["name"] in OWN_EYES:
                    plan["over"], keep_seat = True, False
                if self.routine.doing(now) or keep_seat and record["behavior"]["type"] == "sit":
                    plan["end"] = None
                    return
                if now < self._ends_at(now):
                    self.loop_end = plan["end"]
                    return
                self.port.cancel(record, "expired", "_follow_routine")
            self.routine.end(now)
        if paused or self._meeting or self.port.held() or self.port.performing():
            return
        working = s["session"] is not None and s["state"] in ACCOMPANY
        moment = self._moment(s, working, seated, present)
        waiting = self._waiting
        if waiting is not None and waiting[0] == moment and (waiting[1] is None or self.port.busy_on(
                waiting[1]["type"], waiting[1]["target"], _key(waiting[1]))):
            return
        self._waiting = None
        choices = self._choices(s, now)
        picked = self.routine.choose(now, [kind for kind, found in choices.items() if found],
                                     {"activity": s.get("activity"), "working": working, "seated": seated,
                                      "present": present, "watch": s.get("watch"), "failed": s["failed"], "guard": self.port.offers("guard"), "music": s.get("music"),
                                      "mood": self.behavior.mood() if self.behavior else "normal",
                                      "likes": self.behavior.likes() if self.behavior else {}})
        if picked is None:
            self._waiting = moment, None
            return
        name, act, seconds = picked
        target = self.rng.choice(choices[act.kind])
        spec = self._tick_spec("sit" if act.kind == WINDOW_TOP else act.kind, target, f"routine:{name}", seconds + LOOP_WAIT,
                               act.seat)
        admitted, reason, behavior_id = self._offer(spec, s, now)
        if not admitted:
            self.routine.end(now)
            self._waiting = moment, spec if reason == "busy" else None
            return
        self.routine.plan["id"] = behavior_id

    def _ends_at(self, now):
        """The clock time from which her activity ends without cutting a clip."""
        plan = self.routine.plan
        if plan["end"] is None:
            plan["end"] = now + (self.port.loop_left() or 0.0)
        elif now >= plan["end"] and (left := self.port.seat_act_left()) > 0.05:  # it began a moment after it was due
            plan["end"] = now + left
        return plan["end"]

    def on_loop(self, now, s):
        if self.loop_end is not None and now >= self.loop_end:
            self.loop_end, record = None, self._playing()
            if record is not None and now < self._ends_at(now):
                self.loop_end = self.routine.plan["end"]
            elif record is not None:
                self.port.cancel(record, "expired", "on_loop")
        if self.level in ("routine", "idle") and not self.port.body_taken() \
                and self._playing() is None and not self._sit_from_cover(s, now):
            self._follow_routine(s, now, False, self._facts, self.port.posture() in SEATED_POSTURES)

    def _moment(self, s, working, seated, present):
        return (self.port.body_state.read()[1],
                tuple(i for i, r in self.port.active.items() if not r["spec"].get("chosen")), self.port.stage(),
                _speech(s) or self.port.speaking(s),
                s.get("activity"), s["failed"], s["typing"], s["fullscreen"], s["window_id"], self.port.window_state(s["window_id"]),
                self.port.allowed(), working, seated, present,
                tuple(name for name in ACTS if self.routine.wants(name)))

    def _focus_walk(self, s, now):
        window_id, run = s["window_id"], self._focus
        if window_id is None or now - run["since"] < FOCUS_SETTLE:
            return
        if run["moved"] is None:
            run["moved"] = self._settled is not None and window_id != self._settled
            self._settled = window_id
        target = _window(window_id)
        if not run["moved"] or s["fullscreen"] or self._meeting or self.port.held() or s.get("activity") in STILL \
                or not self._free(s, now, "short_walk", target) or self.port.performing():
            return
        plan = self.routine.plan
        if plan is not None and plan["act"].sitting and now < plan["since"] + plan["act"].duration[0]:
            return
        run["moved"] = False
        if self.rng.random() < self.interaction.focus_walk_probability:
            channels, exits = TICKED["short_walk"]
            admitted, _, behavior_id = self._offer(
                _spec("short_walk", target, "user", "focus_change", 0, channels, (*exits, "focus_change"),
                      self.rng.uniform(60.0, 180.0)), s, now)
            if admitted:
                self.routine.take(now, "walk", behavior_id)
