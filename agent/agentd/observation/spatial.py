from collections import OrderedDict, deque
import json
import logging
import math
import random
import sqlite3
import threading
import time

import c1
from fsutil import atomic_write_json, read_json
from character.director import EYES, ONE_SHOT_WAIT, SEATED_POSTURES, Director, _asked, _key, _needs_user, _spec, _speech
from character.interactions import PRESETS
from infra import plugins
from infra.loop_failures import LoopFailures
from traces.motion_lane import MotionLane
from traces.trace_store import new_trace_id
from motion.chooser import ARRIVALS, DEBUT, REACTION_EVENTS, REGION_KEYS, SEAT_FADE, Ask
from observation.body_state import BodyState
from observation.facing_decisions import GLANCE_LEASE
from observation.session_focus import ACCOMPANY, ATTEND
from observation.window_scene import WindowScene

LOG = logging.getLogger(__name__)
POLL = 1.0  # seconds
PLAY_START = 35.0  # seconds the shell waits for a user's play to start (LINK_TIMING.playStart)
EXIT_WAIT = 10.0  # seconds an expired floor sit holds her body without the renderer's terminal receipt
RETURN_LOOK = 5.0  # seconds she looks up at the user on a return she does not stand for
GAVE_WAY_REST = 9.0  # seconds after a cover in which she starts no walk or window seat of her own
TAKEN = ("drag", "user", "local", "pose")
SEATS = ("seat", "window_seat")
LEAVING = ("drag", "local", "walk")  # holders after a seat on a window or a walk was cancelled: she falls and lands, or takes her last step
KEPT = 64
CLIPS_OPEN = 32
OUTSIDE = "integration"  # the trigger event of what another program asks
ASKED_WAIT_MAX = 60  # seconds past its lifetime an asked offer waits for a walk or a clip over her seat
STAY_WITHIN = 0.5  # metres to each side a motion may take her while stay_in_place holds
DEFAULT_SWITCHES = {"stay_in_place": False, "sit_window_top": True, "lean_on_edges": True, "bust_framing": False,
                    "window_push": False, "hold_free_walks": False, "weapon_hidden": False}
OUTCOMES = {"completed": "done", "cancelled": "interrupted", "rejected": "rejected", "blocked": "blocked",
            "expired": "expired"}
SEAT_COVERED = "covered"
BODY = ("full_body", "contact")
TASK = ("session", "agent", "decision")
HELD = ("sit", "short_walk")
IN_PLACE = ("face", "idle", "think", "listen", "accompany")
BLOCKING = ("offstage",)
CONSUMING = BLOCKING + ("quiet",)
LOOP_TTL = 30.0  # seconds, and those of the clips after the loop
REST_TTL = 120.0  # seconds, C1's longest
LOOP_RENEW = 10.0  # seconds left at which a loop is renewed, and those of the clips after it
UNHEARD = 3  # performs in a row that ran out without a word from the renderer, after which it is sent the snapshot again
RETRY = (1.0, 32.0)  # seconds until a refused choice is made again: doubled each time, at most
REGION_TRIGGERS = {"click_head": "head_top", "click_cheek": "cheek_l", "click_hand": "hand_l"}
BASE_REACTIONS = ("drag_lift", "drop")


def _waits(spec):
    """Whether it follows her one-shot clip, which plays to its end."""
    return bool(spec.get("chosen")) and spec.get("start") == "after_exit"


def _model_walk(spec):
    return spec["type"] == "short_walk" and spec["trigger"]["source"] == "agent"


def _outside(spec):
    return spec["trigger"]["event"] == OUTSIDE


def _of_user(spec):
    """Whether the user asked for it, in words or from their library."""
    return not _outside(spec) and bool(spec.get("asked")) or spec["trigger"]["source"] == "user" and "motion" in spec


def _autonomous(spec):
    return spec["trigger"]["source"] == "tick" or spec["trigger"]["event"] == "focus_change"


def _own_side(screen_right, facing_yaw):
    """facing_yaw: degrees, 0 facing the camera, +90 facing screen right."""
    return "left" if (math.cos(math.radians(facing_yaw)) >= 0) == screen_right else "right"


def _holds_body(spec):
    return spec["type"] not in IN_PLACE and bool(set(spec["channels"]) & set(BODY)) and (
        "clip" not in spec or spec["trigger"]["source"] == "agent")


def _unsupported_key(kind, target, asked=None):
    if asked is not None:
        return f"{kind}:{asked}"
    return kind if target is None else f"{kind}@{target['kind']}"


def _reactions(chooser, standing, posture):
    pack, pools = chooser.pack, {}
    pool = lambda event: chooser.pool(event, posture)  # noqa: E731
    for trigger, event in REACTION_EVENTS.items():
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
            if len(chain) > c1.CHAIN_MAX:
                continue
            if chain:
                entry["chain"] = chain
            if hold is not None:
                entry["hold"] = hold
            if timed := {c: s for c, t in timed.items() if (s := round(t, 3)) > 0}:  # the pack's float32 seconds
                entry["hold_s"] = timed
            table.setdefault(trigger, []).append(entry)
    return table


class Consumed:
    """Lock order: Spatial lock, registry.cv, then this lock, under which nothing else is locked."""

    def __init__(self, stage):
        self.stage = stage
        self.seen = lambda occurrence_id: None
        self._ids = deque(maxlen=c1.CONSUMED_MAX)
        self._lock = threading.Lock()

    def take(self, occurrence_id):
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
                 interaction=PRESETS["balanced"], trace_epoch=lambda: None, routine=None,
                 stage=lambda: "normal", lane=None, monotonic=time.monotonic, shown=lambda: (None, None)):
        """shown: callable -> (the id of the character on screen, her current intent), each None for none."""
        self.shown = shown
        self.observe, self.publish, self.generation, self.epoch = observe, publish, generation, epoch
        self.lane = lane or MotionLane()
        self.stage = stage
        self._refused = {}
        self._kept = None  # None keeps nothing over a restart
        self._kept_base = None  # {pack, clip, until_ms} of the base loop the renderer plays, or None
        self._unsaved = False
        self.clock, self.trace_id = clock, trace_id
        self.director = Director(self, rng or random.Random(), routine, interaction)
        self.trace_epoch = trace_epoch
        self.switches = dict(DEFAULT_SWITCHES)
        self.active = OrderedDict()
        self.records = OrderedDict()
        self.capabilities = None  # None before the first report: every behavior counts as capable
        self.capability_character = None
        self.last_receipt = None
        self._count = 0
        self._unsupported = {}  # _unsupported_key -> clock time the renderer refused it for the character loaded now
        self._busy = {}
        self._frees = 0
        self._unheard = 0  # the performs that ran out since the renderer's last receipt
        self.body_state = BodyState()
        self.consumed = Consumed(lambda: self.stage())
        self.chooser = None
        self._intents = deque(maxlen=KEPT)
        self._retry = 0.0  # seconds the last refused choice waits, 0 once one went out
        self._retry_at = -math.inf
        self._told = None  # (gate, attending) at the last poll
        self._user_play_until = -math.inf
        self._user_clip = None  # the user's clip that reported started
        self._table = None
        self._follows = False
        self.held = lambda: False  # -> Outside.held()
        self.met = lambda character: True  # whether she was seen in what she does at the first meeting
        self.meet = lambda character: None
        self._covered_at = -math.inf
        self.asked_acting = lambda: False
        self._deferred = []
        self._enter = False
        self._seated = self._voice = False
        self._act = None
        self._clauses = OrderedDict()
        self._reactions = None
        self._standing, self._body_posture = True, "stand"
        self._seen = None
        self.last_return = None
        self._clips = {}  # (origin, behavior_id, clip) -> clock time it started
        self._lock = threading.RLock()
        self._wake = threading.Event()
        self._motion_wake = threading.Event()
        self.avatar_visible = lambda: True
        self.window_scene = WindowScene(self, monotonic)

    def run(self, stop):
        threading.Thread(target=self._motion_loop, args=(stop,), daemon=True).start()
        failures = LoopFailures(LOG)
        while True:
            self._wake.wait(POLL if self.avatar_visible() else None)
            self._wake.clear()
            if stop.is_set():
                self._motion_wake.set()
                return
            if not self.avatar_visible():
                continue
            with failures("spatial.poll"):
                self.poll()

    def wake(self):
        """Safe to call under any lock."""
        self._wake.set()
        self._motion_wake.set()

    def window_rim(self, target):
        with self._lock:
            self.director.window_rim(target, self.clock())

    @staticmethod
    def _is_window_sit(record):
        return record["behavior"]["type"] == "sit" and (record["behavior"]["target"] or {}).get("kind") == "window"

    def window_context(self):
        with self._lock:
            seen, switches = self._seen or {}, self.switches
            busy = self.director.calm or self.stage() != "normal" or self.body_taken() \
                or any(seen.get(k) for k in ("typing", "fullscreen", "speaking", "voicing", "user_speaking"))
            return {"typing": bool(seen.get("typing")), "stay": switches["stay_in_place"],
                    "bust": switches.get("bust_framing", False), "seated": self._sit() is not None,
                    "window_sit": any(not r.get("exiting") and self._is_window_sit(r) for r in self.active.values()),
                    "push": switches.get("window_push", False), "walking": self.body_state.holder == "walk",
                    "gives_way": self.body_state.holder == "give_way", "free": self.body_state.holder is None,
                    "lean": switches["lean_on_edges"] and not self.held(), "startles": not busy and not self.held()}

    def trace_window(self, attrs):
        with self._lock:
            self.lane.write("window.decided", self.trace_id(), None, attrs)

    def end_window_seat(self):
        self._cancel_each(self._is_window_sit, SEAT_COVERED, "end_window_seat")

    def _cancel_each(self, which, reason, source):
        with self._lock:
            for record in list(self.active.values()):
                if not record.get("exiting") and which(record):
                    self.cancel(record, reason, source)

    def _expire(self, now):
        for record in list(self.active.values()):
            if record["behavior"]["expires_at_ms"] <= now * 1000 and not record.get("exiting"):
                if record["behavior"]["type"] == "sit" and record["behavior"]["target"] is None \
                        and record["phase"] is not None:
                    record["exiting"], record["exiting_at"] = True, now
                else:
                    self._end(record, "expired")
                    if record["behavior"]["type"] == "perform" and record["phase"] is None:
                        self._unheard += 1
            elif record.get("exiting") and now - record["exiting_at"] >= EXIT_WAIT:
                self._end(record, "expired")

    def poll(self):
        s = self.observe()
        # The director reads the registry and stores outside the lock.
        facts = None if self.dancing() or not self.director.facts else self.director.facts()
        with self._lock:
            self._seen, now = s, self.clock()
            if self.chooser is not None and s["voicing"] != self._voice:
                self.motion({"kind": "voice", "on": s["voicing"]})
            unheard = self._unheard
            self._expire(now)
            if unheard < UNHEARD <= self._unheard:
                LOG.warning("the renderer answered none of the last %d motions; the snapshot goes out again", UNHEARD)
                self.publish("snapshot", self._snapshot(self._reactions))
            self.director.note_focus(s, now)
            if self.dancing():
                return
            self._flush_deferred(s, now)
            if self.gives_way():
                self._covered_at = now
            self.director.poll(s, now, facts)
            self._exit(s)
            if self.chooser is not None and self._told != (told := (self._gate(s), self._attending(s), self.director.calm)):
                self._told = told
                self._motion_wake.set()

    def _flush_deferred(self, s, now):
        """Under the lock: the deferred offers go out in order, each once nothing holds it off and she left its seat."""
        while self._deferred:
            deferred, since, seat, until = self._deferred[0]
            expired = now * 1000 >= until
            stale = "turn_generation" in deferred and deferred["turn_generation"] != self.generation()
            if seat is not None and not (stale or expired or seat.get("leaving")):
                seat = self.director.leavable(later=True)
                self._deferred[0] = (deferred, since, seat, until)
                if seat is not None:
                    self._leave(seat)
                    return
            if not stale and not expired:
                if seat is not None and (seat["phase"] not in c1.ENDED or self.posture() != "stand"
                                         or self.body_state.holder in LEAVING) or self._held_off(deferred):
                    return
                if "fits" in deferred and self.body_state.holder == "walk":  # its receipt comes before the place it ended in
                    return
            del self._deferred[0]
            if stale or expired:
                self._reject_deferred(deferred, "expired" if expired else "stale")
                continue
            if "fits" in deferred and not deferred["fits"]():
                self._reject_deferred(deferred, "stage")
                continue
            if _outside(deferred) and (why := self._refused_outside(deferred)) is not None:
                self._reject_deferred(deferred, why)
                continue
            deferred["expires_at_ms"] += round((now - since) * 1000)
            admitted, reason, _ = self._send(deferred, s, now)
            if not admitted:
                self._reject_deferred(deferred, reason)

    def _defer(self, spec, now, seat=None):
        """Under the lock. A walk takes the place of all that waits, a perform that of the performs."""
        walk = spec["type"] == "short_walk"
        dropped = [d for d in self._deferred if walk or d[0]["type"] != "short_walk"]
        self._deferred = [d for d in self._deferred if d not in dropped]
        longer = self.body_state.holder == "pose" or bool(self._deferred) or seat is not None and not seat.get("leaving") \
            or any(_model_walk(r["spec"]) for r in self.active.values())
        self._deferred.append((spec, now, None if self._deferred else seat,
                               spec["expires_at_ms"] + ASKED_WAIT_MAX * 1000 * longer))
        for deferred in dropped:
            self._reject_deferred(deferred[0], "replaced")

    def _drop_deferred(self, reason, which=lambda spec: True):
        dropped = [d for d in self._deferred if which(d[0])]
        self._deferred = [d for d in self._deferred if d not in dropped]
        for deferred in dropped:
            self._reject_deferred(deferred[0], reason)

    def _rising(self):
        return bool(self._deferred) and (self._deferred[0][2] or {}).get("leaving", False)

    def _leave(self, seat):
        if self.director.leavable() is seat:
            self.cancel(seat, "expired", "offer")
            seat["leaving"] = True

    def _reject_deferred(self, spec, reason):
        """Under the lock. The offer was answered admitted, so its receipt or motion.fallback tells the rejection."""
        if "receipt" in spec:
            spec["receipt"]("rejected", reason)
        else:
            self.lane.write("motion.fallback", spec["trace_id"], None, {"reason": reason})

    def _blocked(self, block):
        state = self.body_state.read()[0]
        return state is not None and block in state["blocks"]

    def gives_way(self):
        return self.window_scene.covering() or self.body_state.holder == "give_way"

    def gave_way(self, now):
        return now - self._covered_at < GAVE_WAY_REST

    def running(self):
        with self._lock:
            def shown(record):
                sit = record["spec"].get("within")
                return not record.get("exiting") and (sit is None or sit in self.active
                                                      and not self.active[sit].get("exiting"))
            return [dict(record["behavior"]) for record in self.active.values() if shown(record)]

    def doing(self):
        """What the renderer plays of her now: observe, short_walk, or her seat (tea, read, window_top or sit); None for none of them."""
        with self._lock:
            specs = {r["spec"]["type"]: r["spec"] for r in self.active.values() if r["phase"] == "running" and not r.get("exiting")}
        for kind in ("observe", "short_walk"):
            if kind in specs:
                return kind
        seat = specs.get("sit")
        if seat is None:  # the user seated her
            return {"seat": "sit", "window_seat": "window_top"}.get(self.body_state.holder)
        if seat.get("seat_act") in ("tea", "read"):
            return seat["seat_act"]
        return "window_top" if seat["target"] is not None else "sit"

    def facing_available(self):
        with self._lock:
            return self.capabilities is not None and self.capabilities.get('face', False)

    def glance_turn(self, s, yaw):
        """The id of the behavior that turns her body for a glance, or None when it was refused."""
        return self._face(s, yaw, 'glance', GLANCE_LEASE, 'decision', 'facing_decision', probe=True).get('behavior_id')

    def _face(self, s, yaw, reason, hold_seconds, source, event, probe=False):
        """yaw 0 faces the user."""
        if not self.facing_available() or self.forbidden('face', None):
            return {'accepted':False,'reason':'facing_unavailable'}
        if s["fullscreen"] or self.gives_way():
            return {'accepted':False,'reason':'give_way'}
        if self.body_taken() or any(_holds_body(r['behavior']) for r in self.active.values()):
            return {'accepted':False,'reason':'body_busy'}
        exits = ('user_drag','focus_change') if source=='decision' else ('user_drag',)
        spec = _spec('face',None,source,event,0,('full_body',),exits,hold_seconds)
        spec.update(facing_yaw=yaw,decision_reason=reason)
        if probe:
            admitted, refused = self.admit(spec, s)
            if not admitted:
                return {'accepted':False,'reason':refused}
        admitted, refused, behavior_id = self._send(spec,s,self.clock())
        if not admitted:return {'accepted':False,'reason':refused}
        return {'accepted':True,'behavior_id':behavior_id,
                'facing_yaw':yaw,'phase':'requested'}

    def set_capabilities(self, character, capabilities):
        """The shell tells them each time the renderer has loaded her package."""
        with self._lock:
            same = self.capability_character == character and self.capabilities == capabilities
            self.body_state.lost()
            self._unsupported.clear()
            if not same:
                self.capability_character = character
                self.capabilities = dict(capabilities)
                for record in [r for r in self.active.values() if not self.capable(r["behavior"]["type"], r["behavior"]["target"])]:
                    self.cancel(record, "switch_off", "set_capabilities")
            self._expire(self.clock())
            if any(r["phase"] is None for r in self.active.values()):  # the renderer skips one it has and begins one it lost as it loaded
                self.publish("snapshot", self._snapshot())
            if self.chooser is not None:
                self._unplayable(set())
            self.director.forget()
            return dict(self.capabilities)

    def capable(self, kind, target):
        if self.capabilities is None:
            return target is None or target["kind"] != "stage"
        if target is not None and target["kind"] == "stage":
            return self.capabilities.get(_unsupported_key(kind, target), False)
        key = "sit@window" if kind == "sit" and target is not None and target.get("kind") == "window" else kind
        if kind == 'attend_session' and target is not None and target.get('window_id') is None:
            key = 'attend_session@user'
        return self.capabilities.get(key, True)

    def set_interaction(self, interaction):
        with self._lock:
            self.director.set_interaction(interaction)

    def set_switches(self, switches):
        """The others stay as they are: config.json gives some and what the shell shows now the rest."""
        with self._lock:
            self.switches = {**self.switches, **switches}
            self._cancel_each(lambda r: self.forbidden(r["behavior"]["type"], r["behavior"]["target"]),
                              "switch_off", "set_switches")

    def cancel_all(self, reason):
        with self._lock:
            for record in list(self.active.values()):
                self.cancel(record, reason, "cancel_all")
            self.director.forget()
            self._unsupported.clear()
            self._came_free()
            self._drop_deferred("expired")
            if reason == "character_switch":
                self.capabilities = None
                self.capability_character = None
                self.body_report(None)

    def receipt(self, body):
        """(applied, why): why is None, unknown_behavior, after_terminal or stale."""
        # a terminal receipt may free what a deferred offer waits for
        s = self.observe() if body["phase"] == "blocked" or body["phase"] in c1.ENDED and self._deferred \
            else None
        with self._lock:
            self._unheard = 0
            if body.get("reason") == "connection_lost":
                self.body_state.lost(body["at_ms"])
            record = self.records.get(body["behavior_id"])
            if record is None:
                return False, "unknown_behavior"
            if record["phase"] in c1.ENDED:
                return False, "after_terminal"
            if body["turn_generation"] != record["behavior"]["turn_generation"]:
                return False, "stale"
            now, phase = self.clock(), body["phase"]
            record["phase"] = phase
            if phase == "running":
                record.setdefault("running_at", now)
            if "receipt" in record["spec"]:
                record["spec"]["receipt"](phase, body.get("reason"))
            self.last_receipt = {"behavior_id": body["behavior_id"], "phase": phase, "reason": body.get("reason"),
                                 "detail": body.get("detail"), "at": now}
            if phase in c1.ENDED:
                record["outcome"] = "lost" if body.get("reason") == "connection_lost" else OUTCOMES[phase]
                self.active.pop(body["behavior_id"], None)
                self.records.move_to_end(body["behavior_id"])
            if phase == "rejected" and body.get("reason") == "target_gone" and "within" in record["spec"]:
                self.records[record["spec"]["within"]]["leaving_seat"] = True
            play = record.get("play")
            if phase in c1.ENDED and play is not None and record["ended"] is None and play.id == body["behavior_id"]:
                self.chooser.over(play, now)
                if phase == "rejected":
                    self._try_later(now)
            if phase == "rejected" and record["ended"] is None:
                replaced = record["behavior"]["replaces"]
                self._restore(replaced, now)
                if replaced in self.active:
                    for kept in self.active.values():
                        if kept["spec"].get("within") == body["behavior_id"]:
                            kept["spec"]["within"] = kept["behavior"]["within"] = replaced
            if phase == "rejected" and body.get("reason") == "unsupported" \
                    and record["character"] == self.capability_character:
                behavior = record["behavior"]
                self._unsupported[_unsupported_key(behavior["type"], behavior["target"],
                                                   _asked(record["spec"]))] = now
                if play is not None:
                    self._unplayable(self.chooser.unplayable | {record["spec"]["clip"]["id"]})
            spec = record["spec"]
            if phase == "rejected" and body.get("reason") == "busy" \
                    and not (spec["type"] == "perform" and "clip" not in spec):
                self._wait_busy(spec, body.get("detail"))
            elif phase in c1.ENDED and (phase != "rejected"
                                        or record["ended"] is None and body.get("reason") != "busy"):
                # before on_ended, which may send what waited for this end
                self._came_free()
            if phase in c1.ENDED:
                self.director.on_ended(record, body.get("reason"))
            if body.get("reason") == "connection_lost":
                self._unsupported.clear()
            if phase in c1.ENDED and s is not None:
                self._flush_deferred(s, now)
            if phase == "blocked":
                self.director.on_blocked(record, body["reason"], s, now)
            if phase in c1.ENDED:
                self._motion_wake.set()
            return True, None

    def body_action(self, body):
        """The renderer's own whole-body move; one that stands her up ends the gestures of the seat she leaves."""
        if body["kind"] == "give_way_stand" and body["phase"] == "started":
            with self._lock:
                for record in self.active.values():
                    if record["behavior"]["type"] == "sit":
                        record["leaving_seat"] = True
        self.window_scene.body_action(body)

    def unit_state(self, body):
        """(applied, why): why is None, unknown_behavior or after_terminal."""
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
        self._cancel_each(lambda r: r["behavior"]["type"] == "dispatch_unit", "expired", "end_units")

    def _restore(self, behavior_id, now):
        record = self.records.get(behavior_id)
        if record is None or record["ended"] != "replaced" or record["phase"] in c1.ENDED \
                or record["behavior"]["expires_at_ms"] <= now * 1000:
            return
        record["ended"] = None
        self.active[behavior_id] = record
        self._in_order()
        if (play := record.get("play")) is not None:
            self.chooser.back(play)

    def _in_order(self):
        """The renderer takes a motion only after the seat it is within, which may be renewed under it."""
        for key in sorted(self.active, key=lambda i: ("within" in self.active[i]["behavior"], self.active[i]["behavior"]["seq"])):
            self.active.move_to_end(key)

    def trace_link(self, behavior_id, epoch):
        """(trace_id, its dispatched event, trace turn id, type); None when it was not traced in epoch."""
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
            return {"running": running, "switches": dict(self.switches),
                    "last_receipt": self.last_receipt and dict(self.last_receipt),
                    "unsupported": dict(self._unsupported),
                    "capability_character": self.capability_character, "capabilities": self.capabilities,
                    "refused": dict(self._refused), "consumed": len(self.consumed.ids()), **self.director.diag(),
                    "return": self.last_return and {**self.last_return, "played": list(self.last_return["played"])},
                    "motion_package": self.chooser and self.chooser.package_key}

    def admit(self, spec, s, lapsed=()):
        """(True, None), or (False, the first check that fails). Changes nothing. lapsed: records owning no channel."""
        with self._lock:
            kind, target, source = spec["type"], spec["target"], spec["trigger"]["source"]
            follows = spec.get("follows", False)  # the rest of a motion that began plays also while she speaks
            renewal = follows or self.running_key(_key(spec))
            body = bool(set(spec["channels"]) & set(BODY))
            speaking = self.speaking(s)
            if "turn_generation" in spec and spec["turn_generation"] != self.generation():
                return False, "stale"
            if self.unsupported(kind, target, _asked(spec)):
                return False, "unsupported"
            if self.forbidden(kind, target):
                return False, "switch_off"
            if self.dancing():
                return False, "user_play"
            if self._waiting_for_pose(spec):
                return False, "busy"
            if self._user_plays() and _holds_body(spec):
                return False, "user_play"
            if self._table is not None and not self._table_own(spec):
                return False, "table"
            if (spec.get("chosen") or body and kind not in IN_PLACE and not renewal) and self._taken_from_chooser():
                return False, "local"
            if body and kind not in IN_PLACE and self._blocked("body_locked:give_way") \
                    or spec.get("chosen") and spec["layer"] == "base" and not spec.get("rest") and "within" not in spec \
                    and self.gives_way():
                return False, "give_way"
            stage = self.stage()
            edge = target is not None and target["kind"] == "edge"
            if not renewal and (stage == "offstage" and (kind != "idle" or _autonomous(spec)) and not spec.get("rest")
                                or stage == "quiet" and source in TASK and kind != "idle" and body and not edge):
                return False, "stage"
            if self.typing_bars(spec, s):
                return False, "typing"
            if speaking and not renewal and _autonomous(spec):
                return False, "speech"
            if spec.get("chosen") and spec["layer"] == "base" and not spec.get("loop") and not (follows and "within" not in spec) \
                    and (self.asked_acting() or any(d[0].get("asked") for d in self._deferred)):
                return False, "speech"
            if (source == "agent" or speaking and source == "speech") and body and not follows and self.holds_posture():
                return False, "posture"
            if self._contended(spec, lapsed) or self.busy_on(kind, target, _key(spec)):
                return False, "busy"
            return True, None

    def holds_posture(self):
        with self._lock:
            return self.body_state.holder in SEATS or any(r["behavior"]["type"] == "sit" for r in self.active.values())

    def _contended(self, spec, lapsed=()):
        """Under the lock: admit's busy. An expired sit owns its channels until the renderer has stood her up."""
        channels = set(spec["channels"])
        if (self.active.get(spec.get("within")) or {}).get("exiting"):
            return True
        return any(c1.contends(r["behavior"], spec) and channels & set(r["behavior"]["channels"])
                   and (r.get("exiting") or r not in lapsed and (r["behavior"]["priority"] > spec["priority"]
                                                                 or spec.get("chosen") and not r["spec"].get("chosen")
                                                                 or spec["priority"] <= 1 and self._committed(r, spec)
                                                                 and not (_waits(spec) and "play" in r)))
                   for r in self.active.values())

    def _committed(self, record, by=None):
        """Under the lock: whether record plays what priority 1 or less never cuts: a walk (the renderer would skip its
        stop step) or a clip the chooser drew, but for a loop. by: the spec that would; the user's cuts what another program asked."""
        spec = record["spec"]
        if by is not None and _of_user(by) and _outside(spec):
            return False
        if spec["type"] == "short_walk":
            return record["phase"] == "running" or _model_walk(spec)
        if _waits(spec) and "running_at" not in record:
            return True
        if spec["trigger"]["source"] == "agent" and self._steps(record):
            return True
        if not spec.get("chosen") or spec.get("loop") or self.chooser is None:
            return False
        steps = self._steps(record)
        return steps is None or not self.chooser.pack.loop(record.get("step", steps[0]))

    def offer(self, spec):
        """Never call it holding registry.cv: it takes the Spatial lock, then registry.cv. receipt() runs under it."""
        s = self.observe()
        with self._lock:
            now = self.clock()
            if _outside(spec) and (why := "busy" if self._deferred else self._refused_outside(spec)) is not None:
                return False, why
            if self.chooser is not None and "action" in spec and spec["trigger"]["source"] == "agent" and self._table is None:
                chain = self.chooser.action_chain(spec["action"]["id"], spec["action"]["length_s"])
                if chain:
                    clip, length = chain
                    if len(clip.get("chain", ())) > c1.CHAIN_MAX:
                        return False, "unsupported"
                    spec = {**spec, "clip": clip, "layer": "base",
                            "expires_at_ms": int((now + length + ONE_SHOT_WAIT) * 1000)}
                    if "chain" not in clip:
                        spec["loop"] = False  # C1 has no time for a loop without a chain: it plays once
                    del spec["action"]
            refused = self.admit(spec, s)[1]
            if _of_user(spec) and refused in (None, "posture", "busy") and (left := self._take_from_outside()) is not None:
                self._defer(spec, now, left)
                return True, None
            if spec.get("asked") and (refused in (None, "posture") or refused == "busy" and self._held_off(spec)):
                seat = self._deferred[0][2] if self._rising() else self.director.leavable(later=True)
                if seat is not None:
                    if not seat.get("leaving"):
                        self._leave(seat)
                    self._defer(spec, now, seat)
                    return True, None
            self._flush_deferred(s, now)
            refused = self.admit(spec, s)[1]
            if refused == "busy" and (spec.get("asked") or not self._deferred) and self._held_off(spec):
                self._defer(spec, now)
                return True, None
            return self._send(spec, s, now)[:2]

    def offer_outside(self, spec, tell, refused=lambda: None):
        """offer() of what another program asks, each phase of it told by tell(behavior_id, phase, reason): she gets up for it as she
        does for the user, and a line that begins meanwhile does not end it. refused() -> why it may not go out now, or None; it runs
        under the lock."""
        counts = spec.get("receipt", lambda phase, reason: None)

        def receipt(phase, reason):
            counts(phase, reason)
            tell(spec["behavior_id"], phase, reason)
        spec = {key: value for key, value in spec.items() if key != "turn_generation"}
        return self.offer({**spec, "asked": True, "receipt": receipt, "refused": refused, "trigger": {"source": "agent", "event": OUTSIDE}})

    def _refused_outside(self, spec):
        return spec["refused"]() or ("busy" if self.user_asked() else None)

    def user_asked(self):
        """Whether she does, or gets ready for, what the user asked her to do."""
        with self._lock:
            return self.asked_acting() or any(_of_user(spec) for spec in (*(d[0] for d in self._deferred), *(r["spec"] for r in self.active.values())))

    def _take_from_outside(self):
        """Under the lock: what another program asked and still waits, or walks, ends for the user; the seat or walk she leaves for it, or None."""
        left = None
        for waiting in [d for d in self._deferred if _outside(d[0])]:
            self._deferred.remove(waiting)
            self._reject_deferred(waiting[0], "replaced")
            left = waiting[2]
        for record in list(self.active.values()):
            if _outside(record["spec"]) and record["spec"]["type"] == "short_walk" and record["phase"] == "running":
                self.cancel(record, "replaced", "offer")
                record["leaving"], left = True, record
        return left

    def stop_outside(self):
        """Ends what other programs had her do; whether there was any."""
        with self._lock:
            mine = [d for d in self._deferred if _outside(d[0])]
            self._deferred = [d for d in self._deferred if d not in mine]
            for spec, *_ in mine:
                self._reject_deferred(spec, "expired")
            runs = [r for r in self.active.values() if _outside(r["spec"]) and not r.get("exiting")]
            for record in runs:
                self.cancel(record, "expired", "stop_outside")
            return bool(mine or runs)

    def can_rise(self):
        with self._lock:
            return self.director.leavable(later=True) is not None

    def motion_stage(self):
        """motion.stage's stage in metres; None without a body_state."""
        stage = (self.body_state.places or {}).get("stage")
        if stage is None:
            return None
        stage = {k: stage[f"{k}_m"] for k in ("x", "depth", "near", "far", "width", "z0", "least")}
        if self.switches["stay_in_place"]:
            stage["within"] = STAY_WITHIN
        return stage

    def _waiting_for_pose(self, spec):
        return self.body_state.holder == "pose" and spec["trigger"]["source"] == "agent" and _holds_body(spec)

    def _held_off(self, spec):
        if self._waiting_for_pose(spec):
            return True
        return spec["priority"] <= 1 and any(self._committed(r, spec) and c1.contends(r["behavior"], spec)
                                             and set(spec["channels"]) & set(r["behavior"]["channels"])
                                             for r in self.active.values())

    def stage_event(self, name):
        with self._lock:
            self.director.stage_event(name)
            if name == "stage.quiet":
                self.motion({"kind": "quiet"})
            self.publish("snapshot", self._snapshot())  # `consumed`: her face shows none of what ended meanwhile
        self.wake()

    def panel(self, kind, opened, side):
        s = self.observe()
        with self._lock:
            yaw = self.body_state.facing_yaw
            look = None if yaw is None or not opened else "look." + _own_side(side == "right", yaw)
            chooser, now = self.chooser, self.clock()
            if not opened and chooser is not None:
                chooser.look_away()
            if chooser is not None:
                self._drain()
            why = "closed" if not opened else "no_facing" if look is None else "no_motion" if chooser is None \
                else "seated" if self._seated else "not_ready" if not chooser.ready() \
                else "speech" if self.speaking(s) or chooser.speaking else None
            self.lane.write("motion.panel", self.trace_id(), None, {
                "panel": kind, "open": opened, "side": side, "facing_yaw": yaw, "look": look, "why": why}, input=True)
            if why is None:
                chooser.send({"kind": "event", "key": look}, now)
                self._choose(s, now)
                chooser.drop(look)
                self._motion_wake.set()

    def _can_glance(self):
        return self.avatar_visible() and self.stage() not in BLOCKING

    def user_typing(self):
        if not self._can_glance():
            return
        s = self.observe()
        with self._lock:
            self.director.typing(s, self.clock())

    def user_focus(self, window_id):
        if not self._can_glance():
            return
        s = self.observe()
        with self._lock:
            self.director.focus_change(s, self.clock(), window_id)

    def computer_use(self, app, window_id):
        """window_id: app's front window as the latest heartbeat saw it, None when app is not in front."""
        if window_id is None or not plugins.on("screen_reading") or not self._can_glance():
            return
        s = self.observe()
        with self._lock:
            scene = self.window_scene.last
            if scene is None or not any(w["window_id"] == window_id and w["display_id"] == scene["display_id"]
                                        for w in scene["windows"]):
                return
            self.director.computer_use(s, self.clock(), app, window_id)

    def prepare_motion(self, chooser):
        if chooser is None:
            return None
        with self._lock:
            chooser.set_framing(self._framing())
            return _reactions(chooser, True, "stand")

    def use_motion(self, chooser, *, reactions=None):
        with self._lock:
            if chooser is not None and reactions is None:
                reactions = self.prepare_motion(chooser)
            self.chooser, self._told = chooser, None
            for record in self.records.values():
                if "play" in record:
                    record["play"] = None  # of the chooser before: its late reports mean nothing to this one
            self._seated = self._voice = False
            self._user_play_until = self._covered_at = -math.inf
            self._enter, self._act, self._user_clip = chooser is not None, None, None
            self.director.reset()
            self.window_scene.reset()
            self._came_free()
            self._intents.clear()
            self._clauses.clear()
            self._standing, self._body_posture = True, "stand"
            self._reactions = reactions
            self.publish("snapshot", {**(self.shown()[1] or {}), **self._snapshot(self._reactions or {})})
            self._motion_wake.set()

    def reload_motion(self, chooser):
        with self._lock:
            if chooser is None or self.chooser is None:
                self.use_motion(chooser)
            else:
                chooser.set_framing(self._framing())
                self._drain()
                chooser.carry(self.chooser)
                self.chooser = chooser
                self._unsupported.clear()
                self.director.reset()
                self.director.forget()
                self._came_free()
                self._reactions = None
                self._publish_reactions()
                self._seated = self._voice = False
                self._motion_wake.set()

    def keep(self, path):
        try:
            saved = read_json(path)
        except FileNotFoundError:
            saved = None
        except (OSError, ValueError):
            saved = {}
        base = saved.get("base", "") if isinstance(saved, dict) else ""
        whole = isinstance(saved, dict) and (base is None or isinstance(base, dict) and isinstance(base.get("pack"), str)
                                             and isinstance(base.get("clip"), str) and type(base.get("until_ms")) in (int, float))
        if saved is not None and not whole:
            LOG.warning("spatial state unreadable; taken as absent")
            saved = None
        with self._lock:
            self._kept = path
            if saved is not None:
                base = saved["base"]
                if base is not None and self.chooser is not None and base["pack"] == self.chooser.pack.id \
                        and self.clock() * 1000 < base["until_ms"] and self.chooser.pack.loop(base["clip"]):
                    self.chooser.base = base["clip"]
                    self._kept_base, self._enter = base, False
            self._save()

    def _save(self):
        if self._kept is None:
            return
        try:
            atomic_write_json(self._kept, {"base": self._kept_base})
            self._unsaved = False
        except OSError as e:
            self._unsaved = True
            LOG.warning("spatial state not saved: %s", type(e).__name__)

    def set_action_switches(self, switches):
        """What was refused of the whole table, as C3's `action_switches` replies."""
        with self._lock:
            refused = self.chooser.set_action_switches(switches)
            self._publish_reactions()
            self._motion_wake.set()
            return refused

    def set_motion_overrides(self, overrides):
        """What was left out: [{"kind": "pool" or "blend_in", "key", "reason"}]."""
        with self._lock:
            adjusted = self.chooser.set_motion_overrides(**overrides)
            self._publish_reactions()
            return adjusted

    def _unplayable(self, clips):
        if clips != self.chooser.unplayable:
            self.chooser.set_unplayable(clips)
            self._publish_reactions()

    def _publish_reactions(self):
        reactions = _reactions(self.chooser, self._standing, None if self._seated else self._body_posture)
        if reactions != self._reactions:
            self._reactions = reactions
            self.publish("snapshot", self._snapshot(reactions))

    def _snapshot(self, reactions=None):
        return {"character": self.shown()[0], "behaviors": self.running(), **({} if reactions is None else {"reactions": reactions}),
                "consumed": self.consumed.ids(), "turn_generation": self.generation()}

    def snapshot(self, registry):
        """A fresh /events subscriber's first message. Takes the lock, then registry.cv, the order she publishes in."""
        with self._lock, registry.cv:
            snapshot = self._snapshot(self._reactions)
            registry.tick()
            message = {**registry.current_intent, "seq": registry.intent_seq, **snapshot}
            for record in self.active.values():  # a subscriber that was away may have missed the end asked of a loop
                if (play := record.get("play")) is not None and play.released and not play.seated:
                    self._cancel(record, "exit", "snapshot", condition="request_end")
            return message

    def _framing(self):
        return "bust" if self._blocked("framing_fixed") else "full"

    def motion_intent(self, intent, withheld):
        """Runs under registry.cv, so it only queues and wakes the motion clock."""
        if self.chooser is None or self.dancing():
            return
        item = {"kind": "intent", "intent": intent["intent"], "state": intent["state"],
                "display_session": intent["display_session"]}
        if withheld or self.held():
            item.update(intent="idle", state=None)
        self._intents.append(item)  # without the lock: only the drain removes
        if self.avatar_visible():
            self._motion_wake.set()

    def _drain(self):
        while self._intents:
            self.chooser.send(self._intents.popleft(), self.clock())

    def motion(self, item):
        """Never call it holding registry.cv: it takes the Spatial lock, then registry.cv."""
        with self._lock:
            if self.chooser is None or self.dancing() and item["kind"] not in ("voice", "text_line"):
                return
            self._drain()
            if item["kind"] == "voice":
                self._voice = item["on"]
            self.chooser.send(item, self.clock())
            if self._seen is not None:
                self._choose(self._seen, self.clock())
            self._motion_wake.set()

    def motion_clause(self, key, intent, emotion=None):
        with self._lock:
            self._clauses[key] = said = {"intent": intent, "emotion": emotion}
            while len(self._clauses) > KEPT:
                self._clauses.popitem(last=False)
            self.motion({"kind": "clause", **said})

    def gesture(self, intent):
        with self._lock:
            if self.chooser is not None and self.posture() == "stand" and self.chooser.gesture_ready(intent):
                self.motion({"kind": "clause", "intent": intent})

    def motion_clause_end(self, key):
        with self._lock:
            said = self._clauses.pop(key, None)
            if said is not None:
                self.motion({"kind": "clause_end", **said})

    def perform_return(self, decision):
        """decision: Return's {row, away_s, ended, why}; why None: she turns to the user, welcomes and points to the news, or
        looks up and waves from where she sits or holds on. Returns the record diag() shows, which each part joins as it runs."""
        with self._lock:
            record = self.last_return = {**decision, "played": []}
            s, now, chooser = self._seen, self.clock(), self.chooser
            record["why"] = decision["why"] or ("user_play" if self.dancing() else "guide" if self.director.pointing() else "held" if self.held() else
                                                "no_motion" if s is None or chooser is None else None)
            if record["why"] is None:
                def ran(part):
                    def runs():
                        record["played"].append(part)
                        self._log_return()
                    return runs
                chooser.at(now)
                self.miss_entrance()
                if self.posture() in SEATED_POSTURES:
                    look = _spec("listen", {"kind": "user"}, "user", "user_return", 1, EYES, (), RETURN_LOOK)
                    if self._send(look, s, now)[0]:
                        ran("look")()
                    own = self.body_state.holder in SEATS and not any(r["behavior"]["type"] == "sit" for r in self.active.values())
                    wave = chooser.greet_seated() if own or self._open_sit() is not None else None
                    if wave is not None:
                        wave.ask = Ask("intent", "greet", ran=ran("welcome"))
                        self._put(wave, s, now)
                else:
                    look, welcome, report = self.director.return_activity(decision["row"])
                    if look is not None and self._face(s, *look, "user", "user_return")["accepted"]:
                        ran("look")()
                    intents = {"small": ("acknowledge", "greet"), "full": ("greet", "acknowledge"), None: ()}[welcome]
                    if welcome == "full" and chooser.pool("user.greet"):
                        chooser.ask("event", "user.greet", ran("welcome"))
                    elif (greet := next(filter(chooser.has, intents), None)) is not None:
                        chooser.ask("intent", greet, ran("welcome"))
                    if report and chooser.has("explain"):
                        chooser.ask("intent", "explain", ran("report"))
                    if not self.returning() and not record["played"]:
                        record["why"] = "no_clip"
                self._motion_wake.set()
            if record["why"] is not None:
                self._log_return()
            return record

    def _log_return(self):
        r = self.last_return
        LOG.info("return performance row=%s played=%s why=%s", r["row"], ",".join(r["played"]) or "none", r["why"])
        self.lane.write("motion.returned", self.trace_id(), None,
                        {"row": r["row"], "played": list(r["played"]), "why": r["why"]})

    def motion_state(self, body):
        with self._lock:
            record = self.records.get(body["behavior_id"])
            steps = None if record is None or body["origin"] != "agent" else self._steps(record)
            if body["phase"] != "cycle_end":
                trace_id, cause = (record["behavior"]["trace_id"], record.get("dispatched")) if record is not None \
                    else (self.trace_id(), None)
                self.lane.write("motion.state", trace_id, cause,
                                {k: body[k] for k in ("origin", "phase", "clip", "behavior_id", "resting", "busy")},
                                input=body["origin"] != "agent")
            if body["origin"] == "local":
                return
            if body["origin"] == "user":
                if body["phase"] == "started":
                    self._user_clip = body["clip"]
                elif body["phase"] == "ended" or not body["busy"]:
                    self._user_play_over()
                return
            clip = body["clip"]
            if steps is not None and body["phase"] == "started" and clip in steps:
                record["step"] = clip
            if body["phase"] in ("cycle_end", "ended"):
                self._came_free()
            play = record and record.get("play")
            if play is None or clip not in play.steps:
                return
            now = self.clock()
            if body["phase"] == "started":
                self.chooser.started(play, clip, now)
                if play.pool == DEBUT and clip == play.clip:
                    try:
                        self.meet(self.chooser.pack.id)
                    except sqlite3.Error:
                        LOG.exception("the first meeting is not saved: she plays it once more at the next start")
                self._keep_base(record, clip)
                if self._seen is not None and (rest := play.steps[play.steps.index(clip) + 1:]) \
                        and play.one_by_one and clip != play.hold and record["ended"] is None:
                    self._put(play, self._seen, now, rest[0], "after_exit")
            elif body["phase"] == "cycle_end":
                self.chooser.went_round(play, now)
            self._motion_wake.set()

    def body_report(self, state):
        """state None: its renderer is gone."""
        with self._lock:
            self.window_scene.body_report(state)
            if state is None:
                return self.body_state.lost()
            before, danced, taken = self.body_state.holder, self.body_state.user_dances, self._taken_from_chooser()
            if not self.body_state.update(state):
                return
            self.lane.write("body.state", self.trace_id(), None, dict(state), input=True)
            if self.chooser is not None:
                self.chooser.set_framing(self._framing())
                self._publish_reactions()
            if state["user_dances"] and not danced:
                self._stand_down("user_play")
            elif state["holder"] in ("user", "drag", "pose") and before != state["holder"]:
                self.director.user_took_body()
            if state["holder"] in ("user", "pose"):
                self._user_play_until = -math.inf
            elif state["holder"] != "drag" and (before in ("user", "pose") or self._user_clip is not None or danced and not state["user_dances"]):
                self._user_play_over()
            if before == "drag" and state["holder"] != "drag":
                self.director.dropped(self.clock())
            if self._blocked("dragging"):  # holder "drag" is also her fall off a window's top
                self._drop_deferred("user_drag", lambda spec: "user_drag" in spec["exit"] or self._rising())
            freed = taken and not self._taken_from_chooser()
            if freed:
                self._came_free()
            if (freed and before == "pose" or before == "walk") and self._deferred and self._seen is not None:
                self._flush_deferred(self._seen, self.clock())
            self._motion_wake.set()

    def user_play(self, playing):
        with self._lock:
            if not playing:
                if self._user_plays() or self._user_play_until != -math.inf:
                    self._user_play_over()
                return
            self._user_play_until = self.clock() + PLAY_START
            self.director.user_took_body()
            for record in list(self.active.values()):
                if _holds_body(record["behavior"]):
                    self.cancel(record, "replaced", "user_play")

    def dancing(self):
        """A dance of the user's or somebody in their video moves her body."""
        return self.body_state.user_dances or self._follows

    def _stand_down(self, source):
        """Under the lock: a dance or a live follow begins, and nothing of hers goes on or waits for its end."""
        self.director.suspend(self.clock())
        self._drop_deferred("user_play")
        self._cancel_each(lambda r: True, "replaced", source)
        self._intents.clear()
        self._enter = False
        if self.chooser is not None:
            self.chooser.discard_reactions()

    def at_table(self):
        return self._table is not None

    def following(self):
        return self._follows

    def table(self, actions):
        """The card table's seat holds her body (play/seat.py). actions: its performs' action ids, None at its close."""
        with self._lock:
            held, self._table = self._table is not None, None if actions is None else frozenset(actions)
            if self._table is not None and not held:
                self.director.user_took_body()
                self._cancel_each(lambda r: not self._table_own(r["spec"]), "replaced", "table")
            elif self._table is None and held:
                self.director.forget()
                self._came_free()
                self._motion_wake.set()

    def follow(self, on):
        """Somebody in a video moves her body (mocap/service.py), over whatever she would do of her own."""
        with self._lock:
            self._follows = on
            if on:
                self._stand_down("follow")
            else:
                self.director.forget()
                self._came_free()

    def _table_own(self, spec):
        return spec["type"] == "perform" and (spec.get("action") or {}).get("id") in self._table

    def _user_plays(self):
        return self.clock() < self._user_play_until or self._user_clip is not None or self.body_state.holder == "user" or self.dancing()

    def _user_play_over(self):
        self._user_play_until, self._user_clip = -math.inf, None
        self._came_free()
        self.director.forget()
        self._motion_wake.set()

    def motion_step(self):
        """What she does next, when anything changed or was due; the clock time it is due again, None while only the renderer
        or an input can bring it."""
        first = self.observe() if self._seen is None else None
        with self._lock:
            self._seen = self._seen or first
            if self.chooser is None or self.dancing():
                return None
            s, now = self._seen, self.clock()
            self._drain()
            self.director.on_loop(now, s)
            sit = self._sit()
            if (sit is not None) != self._seated:
                self._seated = sit is not None
                self.chooser.send({"kind": "sit", "act": sit.get("seat_act")} if sit else {"kind": "stand"}, now)
            elif sit is not None and sit.get("seat_act") != self._act:
                self.chooser.send({"kind": "sit_act", "act": sit.get("seat_act")}, now)
            self._act = sit and sit.get("seat_act")
            posture = self._body_posture if self._seated else self.chooser.pack.posture(self._user_clip or self.chooser.clip)
            standing = (self._seated or posture == "stand") and self.body_state.holder not in SEATS \
                and not any(r["phase"] == "running" and r["behavior"]["type"] in HELD for r in self.active.values())
            if (standing, posture) != (self._standing, self._body_posture):
                self._standing, self._body_posture = standing, posture
                self._publish_reactions()
            self._choose(s, now)
            due = [self.chooser.due(now), self.director.loop_end, self._renew(s, now),
                   self._retry_at if self._retry_at > now else None, now + POLL if self._enter else None]
            return min((at for at in due if at is not None), default=None)

    def _motion_loop(self, stop):
        due, failures = None, LoopFailures(LOG)
        while True:
            self._motion_wake.wait(None if due is None else max(0.0, due - self.clock()))
            self._motion_wake.clear()
            if stop.is_set():
                return
            due = None
            if self.avatar_visible():
                due = self.clock() + POLL
                with failures("spatial.motion_step"):
                    due = self.motion_step()
            else:
                self.miss_entrance()

    def miss_entrance(self):
        with self._lock:
            self._enter = False
            if self.chooser is not None:
                self.chooser.drop(*ARRIVALS)

    def _yields(self):
        return self._blocked("body_locked:give_way") \
            or self._seen is not None and not self._seated and self.gives_way()

    def _gate(self, s):
        """MotionChooser.choose's gate."""
        if self.stage() == "offstage" or self.body_taken() or self._yields() \
                or (self._open_sit() is None if self._seated else self._held()):
            return "stage"
        return "speech" if self.speaking(s) and not self.chooser.speaking or self.window_scene.leaning() \
            or self.held() and not self.chooser.speaking else None

    def _held(self):
        """Under the lock: whether something else than a clip of the chooser's has her body."""
        return any(c1.contends(r["behavior"], {"type": "perform", "clip": {}}) and "play" not in r
                   and set(r["behavior"]["channels"]) & set(c1.LAYER_CHANNELS["base"]) for r in self.active.values())

    def _open_sit(self):
        """The id of the sit that runs and she does not leave, within which clips play."""
        return next((i for i, r in self.active.items() if r["behavior"]["type"] == "sit" and "running_at" in r
                     and not (r.get("exiting") or r.get("leaving_seat"))), None)

    def _attending(self, s):
        if self._seated or any(r["behavior"]["type"] in HELD for r in self.active.values()):
            return None
        return bool(_speech(s) or self.speaking(s) or _needs_user(s))

    def _choose(self, s, now):
        """Under the lock: sends what the chooser wants next."""
        if self.dancing():
            return
        chooser, gate = self.chooser, self._gate(s)
        if self.stage() != "normal" or s["fullscreen"]:
            self.miss_entrance()
        elif self._enter and not self._seated and s["sensed"]:
            self._enter = False
            if not self.held():
                chooser.send({"kind": "event", "key": chooser.arrival(self.met(chooser.pack.id))}, now)
        if now < self._retry_at or self._seated and self.director.loop_end is not None:  # she is about to stand up
            return
        play = chooser.choose(now, gate, self._attending(s), self.director.calm)
        if play is None:
            return
        if play is chooser.play:
            self._release(play, s, now)
        elif not self._put(play, s, now) and chooser.play is None and play.kind[0] != "rest" and not self._seated:
            self._put(chooser.rest(), s, now)

    def _put(self, play, s, now, clip=None, start=None):
        """Under the lock: sends play, or its step clip where the renderer plays no chain; whether it went out."""
        chooser, first = self.chooser, clip is None
        clip = clip or play.steps[0]
        if clip in chooser.walks:
            self.lane.write("motion.chosen", self.trace_id(), None, {"clip": clip, "why": play.why, "layer": None, "behavior_id": None})
            played = chooser.walks[clip][1](lambda spec: self.submit(spec, s, now)[:2])
            if played and played["accepted"]:
                chooser.ran(play)
                return True
            self._try_later(now)
            return False
        spec = self._play_spec(play, clip, start or play.start)
        spec["follows"] = not first or play.goes_on
        if play.seated and (sit := self._open_sit()) is not None:
            spec["within"] = sit
        elif play.seated and play.layer == "base":  # she is about to leave the seat
            chooser.over(play, now)
            return False
        admitted, _, behavior_id = self._send(spec, s, now, play=play)
        if admitted:
            play.id = behavior_id
            if first:
                chooser.sent(play)
            self._retry, self._retry_at = 0.0, -math.inf
        elif first:
            self._try_later(now)
        else:  # the rest of a play whose next clip is refused
            chooser.over(play, now)
        return admitted

    def _try_later(self, now):
        self._retry = min(max(RETRY[0], 2 * self._retry), RETRY[1])
        self._retry_at = now + self._retry

    def _release(self, play, s, now):
        """Under the lock: the loop play holds ends: a chain goes on with its way out, a seat's loop goes back to the seat's own."""
        play.released, record = True, self.active.get(play.id)
        if record is None:
            self.chooser.over(play, now)
        elif not play.seated:
            self._cancel(record, "exit", "_release", condition="request_end")
        elif play.hold != play.steps[-1]:
            self._put(play, s, now, play.steps[-1], "cycle_end")
        else:
            self._cancel(record, "expired", "_release", mode="fade_out", fade_s=SEAT_FADE)
            self._end(record, "expired")

    def _renew(self, s, now):
        """Under the lock: renews the loop she holds; the clock time that is due next, None without one."""
        play = self.chooser.play
        record = play and self.active.get(play.id)
        if record is None or not (record["spec"].get("loop") or play.hold is not None) or play.released:
            return None
        lead = LOOP_RENEW + (0.0 if play.one_by_one else self._way_out(play))
        due = record["behavior"]["expires_at_ms"] / 1000 - lead
        if now < due:
            return due
        if self.body_taken() or self._blocked("body_locked:give_way") or any(r.get("exiting") for r in self.active.values()):
            return now + RETRY[0]
        spec = {k: v for k, v in record["spec"].items() if k != "start"}
        admitted, _, behavior_id = self._send(spec, s, now, play=play, renews=record)
        if not admitted:
            return now + RETRY[0]
        play.id, renewed = behavior_id, self.active[behavior_id]
        if "step" in record:
            renewed["step"] = record["step"]
        self._keep_base(renewed, play.step)
        return renewed["behavior"]["expires_at_ms"] / 1000 - lead

    def _way_out(self, play):
        """Seconds of the clips after the loop play holds."""
        return sum(self.chooser.pack.lengths[c] for c in play.steps[play.steps.index(play.hold) + 1:]) if play.hold else 0.0

    def _keep_base(self, record, clip):
        """The loop a restart within its time goes on from."""
        kept = {"pack": self.chooser.pack.id, "clip": clip, "until_ms": record["behavior"]["expires_at_ms"]} \
            if self.chooser.pack.loop(clip) and "within" not in record["spec"] and record["spec"]["layer"] == "base" else None
        if record["spec"]["layer"] == "base" and (kept != self._kept_base or self._unsaved):
            self._kept_base = kept
            self._save()

    def _play_spec(self, play, clip, start):
        pack = self.chooser.pack
        source = "user" if play.ask is not None and play.ask.ran is not None else "session" if play.kind[0] == "session" \
            else "speech" if self.chooser.speaking or play.kind[0] == "rest" and self.speaking(self._seen) else "tick"
        spec = _spec("perform", None, source, play.why, 0, c1.LAYER_CHANNELS[play.layer], (), None)
        spec.update(clip={"id": clip}, layer=play.layer, start=start, chosen=True)
        after = [] if play.one_by_one else play.steps[1:]
        if after:
            spec["clip"]["chain"] = after
            if play.timed:
                spec["clip"]["hold_s"] = {c: round(t, 3) for c, t in play.timed.items()}
        if after and play.hold is not None:
            exits = pack.entries.get(play.hold)
            spec["clip"].update(hold=play.hold, release="now" if exits is not None and exits.exits_at_once else "cycle_end")
            lifetime = min(LOOP_TTL + self._way_out(play), REST_TTL)
            spec.update(exit=["request_end"], ttl_s=lifetime, lifetime=lifetime)
        elif not after and play.layer == "base" and pack.loop(clip):
            rest = clip in pack.idle_bases
            spec.update(loop=True, rest=rest, ttl_s=REST_TTL if rest else LOOP_TTL, lifetime=REST_TTL if rest else LOOP_TTL)
        else:
            before = self.chooser.overlay.step if play.layer == "overlay" and self.chooser.overlay is not None else self.chooser.clip
            waits = 0.0 if start == "now" else pack.lengths[before or clip]
            # A loop held for a time ends with a whole cycle.
            held = lambda c: math.ceil(play.timed.get(c, 0.0) / pack.lengths[c]) * pack.lengths[c]  # noqa: E731
            spec["lifetime"] = waits + sum(max(pack.lengths[c], pack.goes_on_at(c) or 0.0, held(c)) for c in [clip, *after]) + ONE_SHOT_WAIT
        return spec

    def _steps(self, record):
        """The clips a chain perform plays, its first one first; None for any other record or none."""
        clip = record and record["spec"].get("clip") or {}
        return [clip["id"]] + clip["chain"] if "chain" in clip else None

    def _exit(self, s):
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
                holds["speech_start"] = bool(s.get("voice_started"))
                holds["session_state"] = not s["speaking"] or s["line_id"] != behavior["turn_id"]
            if behavior["type"] == "sit" and behavior["trigger"]["event"] == "rest":
                holds.update(session_state=s["session"] is not None and s["state"] in ACCOMPANY + ATTEND,
                             user_typing=not self.director.resting(s, self.clock()))
            condition = next((c for c in behavior["exit"] if holds.get(c)), None)
            if condition is not None:
                self.cancel(record, "exit", "_exit", condition=condition)

    def allowed(self):
        """What the user lets her do: (his switches, {action: on}), a copy."""
        return dict(self.switches), dict(self.chooser.switches) if self.chooser is not None else None

    def forbidden(self, kind, target):
        switches = self.switches
        return switches["stay_in_place"] and kind == "short_walk" \
            or not switches["sit_window_top"] and kind == "sit" and target is not None and target["kind"] == "window" \
            or switches.get("bust_framing", False) and kind in ("short_walk", "sit")

    def typing_bars(self, spec, s):
        """While the user types she takes no new seat on a window and walks on her own only clear of the window typed in."""
        kind, target = spec["type"], spec["target"]
        if not s["typing"] or target is None:
            return False
        if kind == "sit":
            return target["kind"] == "window" and not any(
                r["behavior"]["type"] == kind and r["behavior"]["target"] == target for r in self.active.values())
        return kind == "short_walk" and (_autonomous(spec) or spec["trigger"]["source"] == "decision") \
            and self.crosses_front(target)

    def crosses_front(self, target):
        """Whether her walk to target passes the front window; True before an observation. A step's length is not known here."""
        scene, places = self.window_scene.last, self.body_state.places
        if scene is None or places is None:
            return True
        front, body, kind = scene["front"], scene["body"], target["kind"]
        if front is None or target.get("window_id") == front["window_id"]:
            return False
        frame, here = front["frame"], body["x"] + body["w"] / 2
        left, right = places["walk"]["left_pt"], places["walk"]["right_pt"]
        if kind == "window":
            window = next((w["frame"] for w in scene["windows"] if w["window_id"] == target["window_id"]), None)
            if window is None:
                return True
            to = window["x"] + window["w"] / 2
        elif kind == "stage":
            to = (left + right + target["across"] * (right - left)) / 2
        else:
            to = left if (target["side"] == "left" if kind == "step" else here - left < right - here) else right
        return frame["y"] < body["y"] + body["h"] and body["y"] < frame["y"] + frame["h"] \
            and min(here, to) - body["w"] / 2 < frame["x"] + frame["w"] and frame["x"] < max(here, to) + body["w"] / 2

    def running_key(self, key):
        return any(_key(record["spec"]) == key for record in self.active.values())

    def busy_on(self, kind, target, key=None):
        on = (kind, json.dumps(target, sort_keys=True))
        return any(k[:2] == on and key in (None, k) and self._waits(wait) for k, wait in self._busy.items())

    def _waits(self, wait):
        state, changes = self.body_state.read()
        return state is not None and (wait["block"] in state["blocks"] or state["holder"] in TAKEN) \
            or wait["frees"] == self._frees and wait["changes"] == changes

    def _wait_busy(self, spec, detail=None):
        self._busy = {key: wait for key, wait in self._busy.items() if self._waits(wait)}
        self._busy[_key(spec)] = {"frees": self._frees, "changes": self.body_state.read()[1],
                                  "block": detail if detail in c1.BODY_BLOCKS else None}

    def unsupported(self, kind, target, asked=None):
        return not self.capable(kind, target) or _unsupported_key(kind, target, asked) in self._unsupported

    def speaking(self, s):
        return bool(s["speaking"] or s["voicing"])

    def window_state(self, window_id):
        return self.window_scene.state(window_id)

    def body_taken(self):
        return self._user_plays() or self._table is not None or self._taken_from_chooser()

    def trace_level(self, previous, level, reason):
        self.lane.write("director.level", self.trace_id(), None, {"from": previous, "to": level, "reason": reason})

    def _taken_from_chooser(self):
        """Also until the renderer's first body_state: nothing goes out to a body nobody has reported."""
        state = self.body_state.read()[0]
        return state is None or state["holder"] in TAKEN

    def returning(self):
        return self.chooser is not None and self.chooser.welcomes()

    def performing(self):
        return self._rising() or any(self._committed(r) and r["spec"].get("layer") != "overlay"
                                     for r in self.active.values())

    def _came_free(self):
        self._frees += 1
        self._retry_at = -math.inf
        self._motion_wake.set()

    def posture(self):
        if self._sit() is not None:
            return "sit"
        return self.chooser.posture if self.chooser is not None else "stand"

    def stance(self):
        with self._lock:
            holder = self.body_state.holder
            if holder not in SEATS and (holder == "walk" or any(
                    r["behavior"]["type"] == "short_walk" and "running_at" in r for r in self.active.values())):
                return "walk"
            sit = self._sit()
            if holder == "window_seat" or sit is not None and (sit.get("target") or {}).get("kind") == "window":
                return "sit_window"
            return "sit" if self.posture() == "sit" else "stand"

    def clip_played(self, body):
        """Seconds the clip a motion_state ends played; None for any other phase."""
        key = (body["origin"], body["behavior_id"], body["clip"])
        with self._lock:
            if body["phase"] == "started":
                self._clips[key] = self.clock()
                while len(self._clips) > CLIPS_OPEN:
                    del self._clips[next(iter(self._clips))]
                return None
            began = self._clips.pop(key, None) if body["phase"] in ("ended", "expired", "rejected") else None
            return None if began is None or body["phase"] != "ended" else max(0.0, self.clock() - began)

    def _sit(self):
        """The spec of the seat the renderer runs, a plain one while the renderer seats her itself, else None."""
        sit = next((r["spec"] for r in self.active.values() if r["behavior"]["type"] == "sit" and "running_at" in r),
                   None)
        if sit is None and self.body_state.holder in SEATS:
            return {"seat_act": None}
        return sit

    def offers(self, name):
        if name == "guard" and self.switches.get("weapon_hidden"):  # her guard is a stance with the weapon in hand
            return False
        return self.chooser is not None and self.chooser.offers(name)

    def loop_left(self):
        """Seconds; None when unknown."""
        return self.chooser.loop_left(self.clock()) if self.chooser is not None else None

    def seat_act_left(self):
        return self.chooser.seat_act_left(self.clock()) if self.chooser is not None else 0.0

    def set_activity(self, name, mood):
        self.motion({"kind": "activity", "activity": name, "mood": mood})

    def fidget(self, mood):
        with self._lock:
            return self.chooser is not None and self.chooser.fidget(mood)

    def acts(self, name, mood):
        return self.chooser is not None and self.chooser.pack.acts(name, mood)

    def acting(self, name):
        return self.chooser is not None and self.chooser.acting(name)

    def submit(self, spec, s, now, lapsed=(), renews=None):
        admitted, reason, behavior_id = self._send(spec, s, now, lapsed, renews=renews)
        if reason == "busy" and renews is None:
            self._latch_busy(spec)
        return admitted, reason, behavior_id

    def _latch_busy(self, spec):
        if not self.busy_on(spec["type"], spec["target"], _key(spec)):
            self._wait_busy(spec)

    def trace_refused(self, spec, reason):
        self._trace_refused(spec, reason, *self._cause(spec))

    def request_end(self, record, source):
        self._cancel(record, "exit", source, condition="request_end")

    def cancel(self, record, reason, source, **fields):
        self._end(record, reason)
        self._cancel(record, reason, source, **fields)

    def _send(self, spec, s, now, lapsed=(), play=None, renews=None):
        if renews is not None:
            lapsed = [r for r in self.active.values()
                      if r is renews or r["spec"].get("within") == renews["behavior"]["behavior_id"]]
        admitted, reason = self.admit(spec, s, lapsed)
        if not admitted:
            if reason == "busy" and spec.get("chosen") and renews is None:
                self._latch_busy(spec)
            self._refused[reason] = self._refused.get(reason, 0) + 1
            LOG.debug("behavior %s from %s refused: %s", spec["type"], spec["trigger"]["source"], reason)
            if "trace_turn_id" not in spec:
                self._trace_refused(spec, reason, *self._cause(spec, renews))
            return admitted, reason, None
        trace_id, cause = self._cause(spec, renews)
        trace_epoch = spec.get("trace_epoch", self.trace_epoch())
        self._count += 1
        behavior_id = spec.get("behavior_id") or f"b-{self.epoch}-{self._count}"
        gone = [r for r in self.active.values() if c1.contends(r["behavior"], spec) and not r.get("exiting")
                and (r["behavior"]["priority"] <= spec["priority"] or r in lapsed)
                and (set(r["behavior"]["channels"]) & set(spec["channels"])
                     or s["typing"] and "user_typing" in r["behavior"]["exit"])]
        lower = [r for r in gone if r["behavior"]["priority"] <= spec["priority"]]
        seat = next((r for r in lower if spec["type"] == r["behavior"]["type"] == "sit"
                     and r["behavior"]["target"] == spec["target"]), None)
        named = next((r for r in lower if _key(r["spec"]) == _key(spec)), seat or (lower[-1] if lower else None))
        renewal = spec["type"] == "sit" and named is not None and named["spec"] == spec
        kept = [r for r in gone if (renewal or renews is not None) and named is not None
                and r["spec"].get("within") == named["behavior"]["behavior_id"]]
        gone = [r for r in gone if r not in kept]
        behavior = {"behavior_id": behavior_id, "type": spec["type"], "target": spec["target"],
                    "trigger": dict(spec["trigger"]), "display_session": spec["display_session"],
                    "turn_id": spec["turn_id"], "turn_generation": spec.get("turn_generation", self.generation()),
                    "priority": spec["priority"],
                    "expires_at_ms": spec["expires_at_ms"] if "expires_at_ms" in spec
                    else int((now + spec["lifetime"]) * 1000),
                    "channels": list(spec["channels"]), "exit": list(spec["exit"]),
                    "replaces": named and named["behavior"]["behavior_id"], "trace_id": trace_id}
        if 'facing_yaw' in spec:
            behavior.update(facing_yaw=spec['facing_yaw'],decision_reason=spec['decision_reason'])
        if spec["type"] == "short_walk" and _of_user(spec):
            behavior["hurry"] = True
        behavior.update({key: spec[key] for key in c1.PAYLOADS + c1.PLAY_FIELDS + c1.UNIT_FIELDS if key in spec})
        for record in gone:
            if record is not named:
                self._cancel(record, "replaced", "_send")
            self._end(record, "replaced", by=play)
        for record in kept:
            record["spec"]["within"] = record["behavior"]["within"] = behavior_id
        seq = self.publish("behavior", behavior)
        record = {"behavior": {"seq": seq, **behavior}, "spec": spec, "since": now, "phase": None, "outcome": None,
                  "ended": None, "heard": _speech(s), "quiet": not _speech(s),
                  "character": self.capability_character, "trace_epoch": trace_epoch,
                  "window_id": s["window_id"],
                  "session": (spec["display_session"], (spec["trigger"]["event"] or "").removeprefix("session_state:"))}
        if renewal and "running_at" in named:
            record["running_at"] = named["running_at"]
        if play is not None:
            record["play"] = play
        self.active[behavior_id] = self.records[behavior_id] = record
        if kept:
            self._in_order()
        while len(self.records) > KEPT + len(self.active):
            del self.records[next(i for i in self.records if i not in self.active)]
        if play is not None and renews is None:
            cause = self.lane.write("motion.chosen", trace_id, cause, {
                "clip": spec["clip"]["id"], "why": play.why, "layer": play.layer, "behavior_id": behavior_id})
        if "trace_turn_id" not in spec:
            renewed = renews if renews is not None else named if renewal else None
            target = spec["target"] or {}
            record["dispatched"] = self.lane.write("behavior.dispatched", trace_id, cause, {
                "behavior_id": behavior_id, "behavior_type": spec["type"], "target_kind": target.get("kind"),
                "act": spec.get("seat_act"), "window_id": target.get("window_id"),
                **({"renews": renewed["behavior"]["behavior_id"]} if renewed is not None else {})})
        return True, None, behavior_id

    def _cancel(self, record, reason, source, **fields):
        behavior = record["behavior"]
        self.publish("behavior_cancel", {"behavior_id": behavior["behavior_id"], "reason": reason, **fields,
                                         "turn_generation": self.generation()})
        if "trace_turn_id" not in record["spec"]:
            self.lane.write("behavior.cancelled", behavior["trace_id"], record.get("dispatched"), {
                "behavior_id": behavior["behavior_id"], "behavior_type": behavior["type"], "reason": reason,
                **({"condition": fields["condition"]} if "condition" in fields else {}), "source": source})

    def _cause(self, spec, renews=None):
        if renews is not None:
            return renews["behavior"]["trace_id"], renews.get("dispatched")
        if spec.get("trace_id"):
            return spec["trace_id"], None
        if _autonomous(spec):
            return self.trace_id(), None
        return self.lane.newest or (self.trace_id(), None)

    def _trace_refused(self, spec, reason, trace_id, cause):
        self.lane.write("behavior.refused", trace_id, cause, {
            "behavior_type": spec["type"], "trigger_source": spec["trigger"]["source"],
            "trigger_event": spec["trigger"]["event"], "priority": spec["priority"],
            "channels": list(spec["channels"]), "reason": reason})

    def _end(self, record, why, by=None):
        """by: the chooser's play that takes its place."""
        record["ended"] = why
        self.active.pop(record["behavior"]["behavior_id"], None)
        self.records.move_to_end(record["behavior"]["behavior_id"])
        if why != "replaced":
            self._came_free()
        play = record.get("play")
        if play is not None and by is None and play.id == record["behavior"]["behavior_id"]:
            self.chooser.over(play, self.clock(), expired=why == "expired")
        self.director.on_dropped(record, why)
