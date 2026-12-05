"""The Director: what her body does of her own accord. At each of Spatial's polls it decides the event row that holds,
her rest, the quiet stage's walk to the edge, her answer to the user's activity, a walk toward the focus window, a climb
onto a window, her routine's next activity and the renewals of what still holds, and sends them through its BodyPort,
which Spatial implements. It is the one source of her body activity: the hard schedule's, a one-shot's or her
routine's, which it gives the chooser and publishes for her face and bubble. Spatial calls every entry under its
lock."""
import json
import math
import time
from typing import Protocol

import c1
from character.character_state import TIRED
from character.interactions import preset
from character.routine import ACTS, Routine
from observation.session_focus import ACCOMPANY, ATTEND
from observation.spatial import QUIET, SEATED, _key, _spec, _speech

FIRST_TICK = (60.0, 120.0)  # seconds from begin() to the first random tick, uniform
RENEW = 30.0  # accompany and sit are renewed this many seconds before they expire
RENEWED = ("accompany", "sit", "listen", "attend_session")
BLOCKED_FOR = 60.0  # seconds a target that got `blocked` is not chosen again
WANDER = (180.0, 600.0)  # seconds from a short walk sent to the earliest next random one, uniform
FOCUS_SETTLE = 10.0  # seconds the focus stays on another window before a walk toward it may be drawn
FOCUS_WALK_GAP = 60.0  # seconds from the last short walk sent to a focus walk
STILL = ("typing", "meeting", "gaming", "switching")  # ActivityContext activities with no focus walk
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
CLIMB_COOLDOWN = 45.0
ROUTINE_RETRY = 15.0  # seconds before her routine tries again when nothing could start
AWAY_REST = 600.0  # seconds the user is away before she rests: a short absence is a coffee, not the end of the day
NIGHT = (23, 7)  # local hours [from, to) in which a quiet desk is enough for her to rest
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
QUIET_SLOW = 2.0  # factor on the wander gap on the quiet stage
EDGE = {"kind": "edge", "side": "nearest"}  # where entering the quiet stage walks her
EDGE_PAUSE = 1.5  # seconds typing stays off before the edge walk starts
PARKED = c1.MOVING + ("hold_window_edge",)  # what her own schedule does not start from quiet entry until it ends
RETURN_FACE = 10.0  # seconds she faces the user on a return
SEATED_POSTURES = ("sit", "floor", "lie")
ONE_SHOT_S = 8.0  # seconds a one-shot activity (react, yawn, fidget) shows before her sustained one again
FIDGET_AFTER = 180.0  # seconds of relax before a fidget
YAWN_GAP = 1800.0
YAWN_HOURS = (23, 0, 1, 2, 3, 4)
# return row -> (she faces the user, the welcome: "small", "full" or None, the report gesture)
RETURN_ROWS = {"look_welcome": (True, "small", False), "look_report": (True, None, True),
               "welcome": (False, "full", False), "welcome_report": (False, "full", True)}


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
    if target is None:
        return kind
    if target["kind"] == "window":
        return "window", target["window_id"]
    return json.dumps(target, sort_keys=True)


def _relocates(kind, target):
    """A behavior that takes her somewhere else: a walk, a climb, a window edge hold, a sit on a window."""
    return kind in PARKED or kind == "sit" and target is not None


class BodyPort(Protocol):
    """What the Director reads of the behaviors that run and how it sends and ends them; Spatial implements it."""
    active: dict  # behavior_id -> record of a behavior that still runs, oldest first; read only
    records: dict  # behavior_id -> record, of the ones that run and the latest that ended; read only
    capabilities: dict | None  # the host's report; None before the first one
    switches: dict  # the behavior switches

    def stage(self):
        """user_now's stage: offstage, quiet, normal or engaged."""

    def submit(self, spec, s, now, lapsed=(), renews=None):
        """Sends spec once admit lets it: (admitted, admit's reason, the behavior id it went out as or None)."""

    def cancel(self, record, reason, source):
        """record's behavior ends and gets behavior_cancel / reason; source names the method in the trace."""

    def capable(self, kind, target, variant=None):
        """Whether the host's report lets kind on target (as variant) run."""

    def forbidden(self, kind, target, typing):
        """Whether the switches or the user's typing rule kind on target out."""

    def unsupported_until(self, kind, target, variant=None):
        """Clock time until which the renderer's unsupported keeps kind on target (as variant) from going out."""

    def waits_busy(self, spec, now):
        """Whether the renderer rejected spec's key busy and her body has not come free since."""

    def busy_on(self, kind, target, now):
        """Whether the renderer rejected kind on target busy, whatever its trigger, and it still waits."""

    def running_key(self, key):
        """Whether a behavior with that _key runs."""

    def body_taken(self):
        """Whether the user's own play or her local reaction holds her body."""

    def posture(self):
        """Her body's posture: sit while a seated behavior runs, else the chooser's."""

    def offers(self, name):
        """Whether the current character plays activity `name` in an air or boss posture of its own."""

    def set_activity(self, name, mood):
        """Gives the chooser her body activity."""


class Director:
    def __init__(self, port, rng, routine, state, interaction_preset, recovery_delay):
        """port: the BodyPort her behaviors go out through. rng: what her own draws come from, in Spatial's order.
        routine: her Routine, which picks the random tick's behavior and how long it lasts; None gives her one that
        draws from rng. state: her CharacterState, told what she does and weighing the random tick; None leaves it
        out. recovery_delay: seconds after a body behavior ends before another random body attempt."""
        self.port, self.rng = port, rng
        self.routine = routine if routine is not None else Routine(rng=self.rng)
        self.interaction = preset(interaction_preset)
        self.recovery_delay = recovery_delay
        self.state = state
        self.parked = lambda on: None  # told True when she becomes parked at an edge, False when that ends
        self._rows = set()  # behavior ids the event rows sent and that still run
        self._plan = None  # {name, ids}: the routine activity she plays and the behaviors it sent for it
        self._recovery_at = 0.0
        self._event_key = None  # key of the latest event row that held
        self._next_tick = None
        self._blocked = {}  # target key -> clock time it may be chosen again
        self._window_climb = None  # ((id, generation), first seen, last seen)
        self._climb_after = -math.inf
        self._wander_at = None  # clock time a random short_walk may be sent again; a character switch keeps it
        self._walked_at = None  # clock time the last short_walk was sent
        self._focus = None  # {window_id, since, moved}: the focus run; moved None until it stays FOCUS_SETTLE
        self._settled = None  # window id of the last focus run that stayed FOCUS_SETTLE
        self._posture_key = None  # key of the rest that holds now, once sent; None when none holds
        self._activity_run = None  # {activity, since, sent, tries}: the activity's run and the last answer sent to it
        self._edge = None  # from quiet entry until it ends: {pending, walk: the edge walk's id or None, parked}
        self._typing_off = -math.inf  # clock time typing was last seen off after being on
        # facts() -> the behavior snapshot (the server's situation()) her body activity is decided on; behavior: her
        # Behavior, which publishes it with her mood. Without facts she has no body activity.
        self.facts, self.behavior = None, None
        self.activity = None  # the body activity she shows
        self._given = self._shown = None  # (activity, mood) last given to the chooser, last published
        self._sustained = None  # (activity, since) of her activity but a one-shot
        self._one_shot = None  # {name, mood, cause, until} while a one-shot shows
        self._yawned = None

    def begin(self, now):
        """Puts the first random tick FIRST_TICK away unless one is already set."""
        if self._next_tick is None:
            self._next_tick = now + self.rng.uniform(*FIRST_TICK) * self.interaction.random_tick_scale

    def set_interaction(self, interaction_preset):
        """The preset of the random tick, wandering and focus walks from now on; False when it is already the one."""
        if interaction_preset == self.interaction.name:
            return False
        self.interaction = preset(interaction_preset)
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

    def reset(self):
        """A new chooser: the window climb hint of the last one is gone, and it gets her activity at the next poll."""
        self._window_climb = None
        self._given = None

    def forget(self):
        """A row or posture that still holds is sent again at the next poll."""
        self._event_key = self._posture_key = None

    def stage_event(self, name):
        """A user_now stage.* event: entering quiet asks for one walk to the nearest free edge; any other stage ends
        the parking and leaves an edge walk in flight to finish."""
        if self._edge is not None and self._edge["parked"]:
            self.parked(False)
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
        not each clip the chooser plays, and a short walk puts off the next random one."""
        if self.state is not None and not spec.get("chosen"):
            if renewal:
                self.state.advance(now)
            else:
                self.state.on_event("behavior_sent", behavior_id=behavior_id, type=spec["type"], priority=spec["priority"])
        if spec["type"] == "short_walk":  # never renewed, so each one sent is a new walk
            scale = 1.0 if self.state is None else self.state.walk_scale()
            self._wander_at = now + self.rng.uniform(*WANDER) * scale * self.interaction.wander_scale * self._slow()
            self._walked_at = now

    def on_dropped(self, behavior_id):
        """agentd stopped counting behavior_id as running."""
        self._rows.discard(behavior_id)

    def on_ended(self, record, now):
        """The renderer ended record's behavior: one of her own on the body puts off her next random body attempt, her
        state hears it ended, and the edge walk's end parks her."""
        if record["behavior"]["priority"] == 0 and set(record["behavior"]["channels"]) & {"full_body", "contact"} \
                and not record["spec"].get("chosen"):
            self._recovery_at = max(self._recovery_at, now + self.recovery_delay)
        if self.state is not None and record["state_id"] is not None:
            self.state.on_event("behavior_ended", behavior_id=record["state_id"],
                                type=record["behavior"]["type"], outcome=record["outcome"])
        if self._edge is not None and self._edge["walk"] == record["behavior"]["behavior_id"]:
            self._edge["parked"] = True
            self.parked(True)

    def on_blocked(self, record, reason, s, now):
        """The renderer answered record's behavior blocked / reason: its target is not chosen again for BLOCKED_FOR,
        and one still running gets a random tick's behavior in its place, of its type when it can be."""
        behavior = record["behavior"]
        self._blocked[_target_key(behavior["type"], behavior["target"])] = now + BLOCKED_FOR
        if record.get("ended") is None and not s["fullscreen"]:
            spec = self._pick(s, now, "receipt", f"blocked:{reason}", behavior["type"])
            if spec is not None:
                self.port.submit(spec, s, now)

    def poll(self, s, now, give_way, facts=None):
        """One poll's body decisions on observe()'s s, once Spatial has ended what ran out; give_way: the fullscreen
        give-way holds; facts: what facts() read for this poll, None without it."""
        self._track(s, now)
        if s["typing"]:
            self._typing_off = None
        elif self._typing_off is None:
            self._typing_off = now
        event, posture = self._event(s), self._posture(s, now)
        if not give_way:
            self._renew(s, now, (event, posture))
        key = event and _key(event)
        if key != self._event_key:
            self._event_key = key
            # a row that no longer holds owns nothing: the row that follows it ends it, whatever its priority
            lapsed = [r for r in self.port.active.values() if r["behavior"]["behavior_id"] in self._rows]
            if event is not None and not self.port.running_key(key) \
                    and self._blocked.get(_target_key(event["type"], event["target"]), 0) <= now \
                    and self.port.unsupported_until(event["type"], event["target"]) <= now:
                admitted, _, behavior_id = self.port.submit(event, s, now, lapsed)
                if admitted:
                    self._rows.add(behavior_id)
                else:
                    self._event_key = None  # a refused row is proposed again at the next poll
        self._take_posture(posture, s, now)
        self._edge_walk(s, now)
        self._react(s, now, event, posture)
        self._focus_walk(s, now)
        climbing = not give_way and posture is None and self._climb_from_cover(s, now)
        seated = self.port.posture() in SEATED_POSTURES
        hard = None if facts is None else self.routine.hard(now, facts, seated, self.port.offers)
        if not climbing:
            # a guard or a fly holds her where she stands: her routine starts nothing meanwhile
            held = hard is not None and hard[0] in ("guard", "fly")
            self._follow_routine(s, now, give_way or posture is not None or held, facts, seated)
        if facts is not None:
            self._show(s, now, facts, hard)

    def _show(self, s, now, facts, hard):
        """Her body activity: the hard schedule's, else her routine's or her default (relax while the user is there,
        else idle), with a one-shot over it for ONE_SHOT_S once its trigger fires and she does not speak. The chooser
        gets it, and her Behavior publishes it with her mood, each time it changes."""
        if hard is not None:
            name, cause = hard
        else:
            act = self._plan and ACTS.get(self._plan["name"])
            name = act.activity if act and act.activity else "relax" if facts["presence"] == "active" else "idle"
            cause = "routine:" + self._plan["name"] if act and act.activity else "default"
        if self._sustained is None or self._sustained[0] != name:
            self._sustained = (name, now)
        mood = self.behavior.mood()
        shot = self._one_shot
        if shot is not None and now >= shot["until"]:
            shot = self._one_shot = None  # her sustained activity shows for a poll before another one-shot
        elif shot is None and not _speech(s):
            shot = self._trigger(now, name, hard is None)
        if shot is not None:
            name, mood, cause = shot["name"], shot["mood"], shot["cause"]
        label = (name, mood)
        if label != self._given:
            self._given = label
            self.port.set_activity(name, mood)
        if label != self._shown:
            previous, self._shown = self._shown and self._shown[0], label
            reason = "hard_rule" if hard is not None and shot is None else "rules"
            self.behavior.show(name, mood, reason, cause, previous)
        self.activity = name

    def _trigger(self, now, sustained, free):
        """The one-shot whose trigger fires now, started, or None: react to a fresh result unless she sleeps; with no
        hard activity a yawn in YAWN_HOURS or while tired, once per YAWN_GAP, else a fidget after FIDGET_AFTER of
        relax."""
        shot = None
        mood = sustained != "sleep" and self.behavior.reaction(now)
        if mood:
            shot = {"name": "react", "mood": mood, "cause": "result"}
        elif free and (self._yawned is None or now - self._yawned >= YAWN_GAP) \
                and (time.localtime(now).tm_hour in YAWN_HOURS
                     or self.state is not None and self.state.snapshot()["energy"] < TIRED):
            self._yawned = now
            shot = {"name": "yawn", "mood": "normal", "cause": "tired"}
        elif free and sustained == "relax" and now - self._sustained[1] >= FIDGET_AFTER:
            self._sustained = (sustained, now)  # the next fidget waits another FIDGET_AFTER
            shot = {"name": "fidget", "mood": "normal", "cause": "restless"}
        if shot is not None:
            self._one_shot = {**shot, "until": now + ONE_SHOT_S}
        return self._one_shot

    def _climb_from_cover(self, s, now):
        hint = self._window_climb
        kind = "climb_window_top"
        capabilities = self.port.capabilities
        if (hint is None or capabilities is None or kind not in capabilities
                or now < self._climb_after or now - hint[1] < CLIMB_SETTLE or now - hint[2] > CLIMB_LEASE
                or self.port.stage() != "normal" or self.port.body_taken() or _speech(s)
                or s.get("activity") in ("switching", "meeting", "gaming")
                or self._plan is not None and self._plan["name"] != "idle"
                or any(set(r["behavior"]["channels"]) & {"full_body", "contact"}
                       and (r["behavior"]["type"] != "idle" or r["behavior"]["priority"] > 0 or r.get("exiting"))
                       for r in self.port.active.values())):
            return False
        target = {"kind": "window", "window_id": hint[0][0], "side": None}
        if not self._free(s, now, kind, target):
            return False
        channels, exits = TICKED[kind]
        admitted, _, _ = self.port.submit(_spec(kind, target, "tick", "window_rim", 0, channels, exits, 0.55, 90.0),
                                          s, now)
        if admitted:
            if self._plan is not None:
                self.routine.end(now, self._plan["name"])
                self._plan = None
            self._climb_after = now + CLIMB_COOLDOWN
            self._next_tick = max(self._next_tick or now, now + 90.0)
        return admitted

    def _edge_walk(self, s, now):
        """The quiet stage's one walk to the edge once typing has been off EDGE_PAUSE. Seated, holding a window
        edge, kept in place or unsupported she does not walk and is parked at once; busy, it waits."""
        edge = self._edge
        if edge is None or not edge["pending"] or self.port.stage() != "quiet" \
                or self._typing_off is None or now - self._typing_off < EDGE_PAUSE \
                or self.port.switches.get("hold_free_walks", False):
            return
        if any(r["behavior"]["type"] in SEATED + ("hold_window_edge",) for r in self.port.active.values()) \
                or not self.port.capable("short_walk", EDGE) or self.port.forbidden("short_walk", EDGE, False) \
                or self.port.unsupported_until("short_walk", EDGE) > now:
            edge.update(pending=False, parked=True)
            self.parked(True)
            return
        spec = _spec("short_walk", dict(EDGE), "decision", "stage_quiet", 0, ("full_body",), ("user_drag",), 0.5,
                     60.0)
        admitted, _, behavior_id = self.port.submit(spec, s, now)
        if admitted:
            edge.update(pending=False, walk=behavior_id)

    def _slow(self):
        return QUIET_SLOW if self.port.stage() == "quiet" else 1.0

    def _track(self, s, now):
        """How long the user's activity has held."""
        if self._activity_run is None or self._activity_run["activity"] != s.get("activity"):
            self._activity_run = {"activity": s.get("activity"), "since": now, "sent": None, "tries": 0}

    def _posture(self, s, now):
        """The rest that holds now, or None. It takes priority 1 and the full body, so no random tick walks or climbs
        while she sits."""
        if s["fullscreen"] or self.port.forbidden("sit", None, s["typing"]):
            return None
        if self.resting(s, now):
            rest = self.port.capabilities is not None and self.port.capabilities.get("sit/rest") is None \
                and self.port.unsupported_until("sit", None, "rest") <= now
            return _spec("sit", None, "user", "rest", 1, POSTURE, REST_EXITS, 0.1, 600.0,
                         variant="rest" if rest else None)
        return None

    def resting(self, s, now):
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
        """Sends a posture once per run of it, again at the next poll after a busy refusal; it does not start while
        the user types or speaks."""
        key = posture and _key(posture)
        if key is None:
            self._posture_key = None
        elif key != self._posture_key and not s["typing"] and not s["user_speaking"]:
            self._posture_key = key
            if not self.port.running_key(key) and self._blocked.get(_target_key("sit", None), 0) <= now \
                    and self.port.unsupported_until("sit", None) <= now \
                    and self.port.submit(posture, s, now)[1] == "busy":
                self._posture_key = None

    def _react(self, s, now, event, posture):
        """Her body answers the user's activity once it held USER_SETTLE: one answer per run, the first in
        USER_REACTIONS the loaded character can run; a rejected one gives way to the next. Speech, a session that
        needs the user and a posture keep priority; an unreported host gets none."""
        run = self._activity_run
        answers = USER_REACTIONS.get(run["activity"], ())
        if self.port.capabilities is None or not answers or now - run["since"] < USER_SETTLE \
                or run["tries"] >= len(answers) or posture is not None \
                or event is not None and (event["type"], event["trigger"]["source"]) != ("accompany", "session"):
            return
        if run["sent"] is not None and (self.port.records.get(run["sent"]) or {}).get("outcome") != "rejected":
            return
        for kind, variant in answers:
            target = {"kind": "window", "window_id": s["window_id"], "side": None} if kind == "observe" else None
            channels, exits, intensity, lifetime = REACTION[kind]
            spec = _spec(kind, target, "user", "activity:" + run["activity"], 1, channels, exits, intensity, lifetime,
                         variant=variant)
            # one the renderer rejected busy gives way to the next without a try
            if kind == "observe" and s["window_id"] is None or kind == "sit" and s["typing"] \
                    or self.port.waits_busy(spec, now) \
                    or not self.port.capable(kind, target, variant) or self.port.forbidden(kind, target, s["typing"]) \
                    or self._blocked.get(_target_key(kind, target), 0) > now \
                    or any(self.port.unsupported_until(*key) > now for key in ((kind, target), (kind, target, variant))) \
                    or any(set(channels) & set(r["behavior"]["channels"])
                           and (r.get("exiting") or r["behavior"]["priority"] > 0
                                and not (r["behavior"]["trigger"]["event"] or "").startswith("activity:"))
                           for r in self.port.active.values()):
                continue
            run["tries"] += 1
            admitted, _, behavior_id = self.port.submit(spec, s, now)
            if admitted:
                run["sent"] = behavior_id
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

    def _renew(self, s, now, rows):
        """rows: the event row and the posture that hold now, each may be None."""
        keys = {_key(row) for row in rows if row is not None}
        for record in list(self.port.active.values()):
            behavior, spec = record["behavior"], record["spec"]
            if behavior["type"] not in RENEWED or behavior["expires_at_ms"] - now * 1000 > RENEW * 1000 \
                    or record.get("exiting"):
                continue
            # a routine activity's key, of trigger source tick, is never among them: it lasts its own time, which the
            # behavior's lifetime already covers
            if _key(spec) in keys and not self.port.waits_busy(spec, now):
                self.port.submit(spec, s, now, renews=record)  # same channels: it replaces the old one

    def _free(self, s, now, kind, target):
        if not self.port.capable(kind, target) or self.port.forbidden(kind, target, s["typing"]) \
                or now < self._recovery_at and set(TICKED[kind][0]) & {"full_body", "contact"} \
                or self._blocked.get(_target_key(kind, target), 0) > now \
                or self.port.unsupported_until(kind, target) > now \
                or kind == "short_walk" and target is None and self._wander_at is not None and now < self._wander_at \
                or kind in PARKED and self._edge is not None \
                or self.port.switches.get("hold_free_walks", False) and _relocates(kind, target) \
                or self.port.busy_on(kind, target, now):  # whatever its trigger, which is not known yet here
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
        lifetime = 600.0 if kind == "sit" else self.rng.uniform(60.0, 180.0)
        variant = sit_variant(s.get("activity"), self.rng) if kind == "sit" else None
        return self._tick_spec(kind, target, source, event, lifetime, variant, now)

    def _tick_spec(self, kind, target, source, event, lifetime, variant, now):
        """The spec of a random-tick type on target; a sit variant the renderer does not run falls back to the plain
        sit."""
        channels, exits = TICKED[kind]
        if kind == "hold_window_edge":
            channels = ("full_body", f"{target['side']}_hand", "contact")
        intensity = (0.4, 0.7) if self.state is None else self.state.intensity_range()
        if variant is not None and self.port.unsupported_until(kind, target, variant) > now:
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

    def _follow_routine(self, s, now, paused, facts, seated):
        """Plays her routine: the next activity once the last ran its time or its behavior ended; paused (fullscreen
        give-way, a posture, a guard or a fly) starts none. facts: this poll's, or None; seated: her body's posture
        is a seated one."""
        sitting = any(r["behavior"]["type"] in SEATED for r in self.port.active.values())
        present = facts is None or facts["presence"] == "active"
        self.routine.advance(now, sitting, away=facts is not None and facts["presence"] == "afk")
        plan = self._plan
        if plan is not None:
            active = self.port.active
            live = [active[i] for i in plan["ids"] if i in active and not active[i].get("exiting")]
            if live and self.routine.doing(now) == plan["name"]:
                return
            for record in live:  # her time for it is up or it gave way, e.g. a guard to a user who needs her
                self.port.cancel(record, "expired", "_follow_routine")
            self.routine.end(now, plan["name"])
            self._plan = None
        if paused or self._next_tick is not None and now < self._next_tick or now < self._recovery_at \
                or s.get("activity") in ("switching", "meeting"):
            return
        if self.state is not None:
            self.state.advance(now)
        choices = self._choices(s, now, "tick")
        picked = self.routine.choose(now, [kind for kind in TICK_TYPES if choices[kind]],
                                     {"activity": s.get("activity"),
                                      "working": s["session"] is not None and s["state"] in ACCOMPANY,
                                      "seated": seated, "present": present})
        if picked is None:
            self._next_tick = now + ROUTINE_RETRY
            return
        name, act, seconds = picked
        target = self.rng.choice(choices[act.kind])
        admitted, _, behavior_id = self.port.submit(
            self._tick_spec(act.kind, target, "tick", f"routine:{name}", seconds, act.variant, now), s, now)
        self._next_tick = None if admitted else now + ROUTINE_RETRY
        self._plan = {"name": name, "ids": [behavior_id] if admitted else []}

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
            self.port.submit(_spec("short_walk", target, "user", "focus_change", 0, channels, exits,
                                   round(self.rng.uniform(0.4, 0.7), 2), self.rng.uniform(60.0, 180.0)), s, now)
