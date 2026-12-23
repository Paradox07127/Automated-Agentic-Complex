"""Spatial behavior on the agentd side: behavior events, behavior switches and execution receipts."""
import functools
import http.client
import json
from pathlib import Path
import random
import shutil
import tempfile
import threading
import time
import unittest
import unittest.mock

import support

import c1  # noqa: E402
import c1_files  # noqa: E402
from character import routine  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.routine import ACTS, FILLER_ACT, Routine  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from character import director  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from infra.store import open_store  # noqa: E402
from traces.motion_lane import MotionLane  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402
from test_motion_chooser import prefs_pack  # noqa: E402

T0 = 1760900000.0
STEP = {"kind": "step", "side": "left", "strides": 2, "returns": False}  # a short walk's target
COMPLETED_BY = ("speech_end", "session_state", "focus_change")  # these exits complete; the rest cancel
SWITCHES = {"stay_in_place": False, "sit_window_top": True, "hold_window_edge": True}


def situation(**over):
    return {"fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
            "typing": False, "session": None, "state": "idle", "needs_user": False, "related": [], "window_id": 101,
            **over}


class Prefer:
    """A scripted RNG: choice() takes the first of `order` among the options (a "window" entry matches any
    window target), else the first option; uniform() returns the point `fraction` of the way from a to b and
    random() returns `fraction`."""

    def __init__(self, *order, fraction=0.5):
        self.order, self.fraction = list(order), fraction

    def choice(self, options):
        for wanted in self.order:
            for option in options:
                if option == wanted or wanted == "window" and isinstance(option, dict) \
                        and option.get("kind") == "window":
                    return option
        return options[0]

    def uniform(self, a, b):
        return a + (b - a) * self.fraction

    def random(self):
        return self.fraction


ROUND = 120.0  # seconds between the polls of a long run: most of her routine activities are over by the next


class Quiet(Routine):
    """Her Routine, which starts nothing until a test names her next activity in `wanted`, or several to try in order:
    the first whose type is free starts, for the longest it may last."""

    def __init__(self):
        super().__init__(rng=random.Random(0))
        self.wanted = None

    def choose(self, now, kinds, context):
        names = (self.wanted,) if isinstance(self.wanted, str) else self.wanted or ()
        name = next((n for n in names if ACTS.get(n, FILLER_ACT).kind in kinds), None)
        if name is None:
            return None
        act = ACTS.get(name, FILLER_ACT)
        with self._lock:
            self.wanted = None
            self._start(name, act._replace(duration=(act.duration[1],) * 2), now)
        return name, act, act.duration[1]


class SpatialCase(unittest.TestCase):
    """Drives a Spatial with an injected clock and RNG; a fake renderer answers each behavior with prepared and
    running, cancels what a newer one replaces or a behavior_cancel names, and expires what runs out."""

    def setUp(self):
        self.now, self.s, self.generation = T0, situation(), 3
        self.registry = Registry(epoch=7)
        self.rng = random.Random(1)
        self.routine = Quiet()
        self.spatial = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: self.generation, 7,
                               clock=lambda: self.now, rng=self.rng, 
                               routine=self.routine)
        self.log, self.seen, self.unity, self.sent = [], 0, {}, []
        # types (or "type@target kind") or perform clips the fake renderer answers with rejected / unsupported
        self.unsupported = set()
        self.busy = set()  # perform clips or types the fake renderer answers with rejected / busy
        self.busy_detail = None  # the body_state block its busy rejections name

    def use(self, rng):
        self.spatial.director.rng = self.rng = rng

    def flush(self):
        while True:
            items = self.registry.intents_since(self.seen)
            if not items:
                return
            message = items[0]
            self.seen = message["seq"]
            if "event" not in message:  # an intent: the fake renderer runs behaviors only
                continue
            self.log.append(message)
            if message["event"] == "behavior":
                self.sent.append(message)
                old = self.unity.get(message["replaces"])
                if old is not None and old["priority"] > message["priority"] \
                        or (message.get("clip") or {}).get("id") in self.busy \
                        or message["type"] in self.busy:  # outranked, or a held body
                    self.receipt(message["behavior_id"], "rejected", "busy", detail=self.busy_detail)
                    continue
                on = message["target"] and f"{message['type']}@{message['target']['kind']}"
                if message["type"] in self.unsupported or on in self.unsupported \
                        or (message.get("clip") or {}).get("id") in self.unsupported:
                    self.receipt(message["behavior_id"], "rejected", "unsupported")
                    continue
                renewal = old is not None and (old["type"], old["target"]) == (message["type"], message["target"])
                if old is not None:
                    self.receipt(message["replaces"], "cancelled")
                self.unity[message["behavior_id"]] = message
                if not renewal:  # a renewal has no entry motion
                    self.receipt(message["behavior_id"], "prepared")
                if (message["target"] or {}).get("kind") == "session" and message["target"]["window_id"] is None:
                    self.receipt(message["behavior_id"], "blocked", "target_gone")  # nowhere to look
                else:
                    self.receipt(message["behavior_id"], "running")
            elif message["event"] == "behavior_cancel" and message["behavior_id"] in self.unity \
                    and message.get("condition") != "request_end":  # a released chain plays on to its end
                done = message["reason"] == "exit" and message["condition"] in COMPLETED_BY
                self.receipt(message["behavior_id"], "completed" if done else "cancelled")

    def receipt(self, behavior_id, phase, reason=None, generation=None, detail=None):
        own = next((m["turn_generation"] for m in self.sent if m["behavior_id"] == behavior_id), self.generation)
        body = {"behavior_id": behavior_id, "phase": phase, "reason": reason, "at_ms": int(self.now * 1000),
                "turn_generation": own if generation is None else generation,
                **({"detail": detail} if detail is not None else {})}
        self.log.append({"event": "receipt", **body})
        if phase in c1.ENDED:
            self.unity.pop(behavior_id, None)
        answer = self.spatial.receipt(body)
        self.flush()  # a blocked receipt retargets at once
        return answer

    def step(self, seconds=1.0, **over):
        self.now += seconds
        self.s.update(over)
        for behavior_id, message in list(self.unity.items()):
            if message["expires_at_ms"] <= self.now * 1000:
                self.receipt(behavior_id, "expired")
        self.spatial.poll()
        self.flush()

    def do(self, wanted, seconds=1.0, **over):
        """A poll `seconds` from now at which her routine starts `wanted` (Quiet.wanted) once its type is free."""
        self.routine.wanted = wanted
        self.spatial.director._waiting = None
        self.step(seconds, **over)

    def live(self, seed, state=None):
        """Her real routine from now on, drawing from seed."""
        self.spatial.director.routine = Routine(state=state, rng=random.Random(seed))

    def user_now(self, **over):
        """The Director's activity layer on, its facts the server's situation() over s: user_now has the user away
        while s has an absence, the focus state is s's state; over (self.user_over) on top."""
        self.user_over = over

        def facts():
            absence = self.s.get("absence")
            away = {"presence": "afk", "presence_s": self.now - absence["since"]} if absence else {}
            return {"focus_state": self.s["state"], "busy_since": None, "tool_since": None, "pending": 0,
                    "presence": "active", "presence_s": 30.0, "focus": False, "own_job": False, "scene": None,
                    "meeting": False, "fullscreen": False, "typing": False, **away, **self.user_over}
        self.spatial.director.facts = facts
        self.spatial.director.behavior = Behavior(self.registry.set_activity, lambda *_: None, clock=lambda: self.now)

    def shape(self, messages=None):
        """Each message's type, target ("step" for a short walk's step, whose strides are drawn), trigger and replaces."""
        return [(m["type"], "step" if m["target"] is not None and m["target"]["kind"] == "step" else m["target"],
                 (m["trigger"]["source"], m["trigger"]["event"]), m["replaces"])
                for m in (self.sent if messages is None else messages)]

    def ids(self):
        return [m["behavior_id"] for m in self.sent]

    def cancels(self):
        return [(m["behavior_id"], m["reason"], m.get("condition")) for m in self.log
                if m["event"] == "behavior_cancel"]

    def receipts(self, behavior_id):
        return [(m["phase"], m["reason"]) for m in self.log if m["event"] == "receipt"
                and m["behavior_id"] == behavior_id]

    def assertValid(self):
        self.flush()
        self.assertEqual(c1_files.check_file({"description": self.id(), "messages": self.log}), [])


def traced(sp):
    """The motion lane's events spatial writes from now on, in a list."""
    written = []

    def emit(kind, trace_id, causation_id=None, attrs=None):
        written.append({"event_id": f"e-{len(written) + 1}", "kind": kind, "trace_id": trace_id,
                        "causation_id": causation_id, "attrs": attrs})
        return written[-1]["event_id"]
    sp.lane = MotionLane(emit)
    return written


def window(window_id, side=None):
    return {"kind": "window", "window_id": window_id, "side": side}


class ScenarioTest(SpatialCase):
    def test_a_window_she_walked_too_far_behind_ends_her_short_walk_once(self):
        self.do("walk")
        walk = self.sent[-1]
        self.assertEqual(walk["type"], "short_walk")
        self.spatial.end_walk_for_cover()
        self.spatial.end_walk_for_cover()
        self.flush()
        self.assertEqual(self.cancels(), [(walk["behavior_id"], "covered", None)])
        self.assertNotIn("short_walk", [b["type"] for b in self.spatial.running()])
        self.assertValid()

    def test_session_thinking_accompany_renewed_before_it_expires(self):
        self.use(Prefer("idle", fraction=1.0))
        self.s.update(window_id=None, session="claude:A", state="thinking")
        self.step()
        first = self.sent[0]
        self.step()
        self.step(state="thinking")  # the same session event again: merged
        self.assertEqual(len(self.sent), 1)
        self.step(first["expires_at_ms"] / 1000 - self.now - director.RENEW - 1)
        self.assertEqual(len(self.sent), 1)
        self.step(2)
        self.assertEqual(self.shape(), [("accompany", None, ("session", "session_state:thinking"), None),
                                        ("accompany", None, ("session", "session_state:thinking"), first["behavior_id"])])
        renewed = self.sent[1]
        self.assertEqual((renewed["display_session"], renewed["priority"], renewed["intensity"], renewed["exit"]),
                         ("claude:A", 1, 0.2, ["session_state"]))
        self.assertEqual(renewed["expires_at_ms"], int((self.now + 600) * 1000))
        self.step(director.RENEW + 5)  # the old one's expiry passes: nothing more
        self.assertEqual(len(self.sent), 2)

    def test_her_climb_onto_a_window_top_counts_as_her_seat_there_and_a_sit_only_once_it_runs(self):
        climb = spatial._spec("climb_window_top", window(101), "tick", None, 0, director.POSTURE, (), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(climb), (True, None))
        self.flush()
        self.spatial.body_report({**BODY, "rev": 1, "holder": "window_seat"})
        self.assertEqual(self.spatial.stance(), "sit_window")
        self.setUp()
        sit = spatial._spec("sit", None, "tick", "routine:test", 0, director.POSTURE, ("user_drag",), 0.3, 600.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))  # the renderer has not answered yet
        self.assertEqual(self.spatial.stance(), "stand")

    def test_session_states_attend_the_right_session(self):
        self.step(session="codex:B", state="awaiting_approval", needs_user=True, related=["codex:B"], window_id=3101)
        self.step(session="claude:A", state="error", needs_user=True, related=["claude:A"], window_id=3202)
        self.step(state="error", needs_user=True)
        b1, b2 = self.ids()
        self.assertEqual(self.shape(), [
            ("attend_session", {"kind": "session", "display_session": "codex:B", "window_id": 3101},
             ("session", "session_state:awaiting_approval"), None),
            ("attend_session", {"kind": "session", "display_session": "claude:A", "window_id": 3202},
             ("session", "session_state:error"), b1)])
        self.assertEqual(self.ids(), [b1, b2], "the same state keeps the same attend pose")
        self.assertEqual([(m["display_session"], m["priority"], m["intensity"]) for m in self.sent],
                         [("codex:B", 1, 0.5), ("claude:A", 1, 0.5)])
        self.assertValid()

    def test_switch_off_cancels_and_fullscreen_gives_way(self):
        self.use(Prefer("sit", "window"))
        self.do("quiet_sit")
        sit = self.sent[0]
        self.assertEqual(sit["target"], window(101))
        self.assertEqual(sit["expires_at_ms"], int((self.now + 240 + director.LOOP_WAIT) * 1000))
        self.spatial.set_switches({**SWITCHES, "sit_window_top": False})
        self.flush()
        cancel = [m for m in self.log if m["event"] == "behavior_cancel"]
        self.assertEqual([(m["behavior_id"], m["reason"], m["turn_generation"]) for m in cancel],
                         [(sit["behavior_id"], "switch_off", 3)])
        self.step(fullscreen=True)
        self.do("idle", ROUND)  # no routine activity while giving way
        self.assertEqual(self.shape()[1:], [("idle", None, ("session", "fullscreen"), None)])
        idle = self.sent[1]
        self.assertEqual((idle["priority"], idle["channels"], idle["exit"]), (3, ["full_body"], ["focus_change"]))
        self.assertValid()


class ExitTest(SpatialCase):
    """agentd judges five exit conditions on every poll and ends the behavior with behavior_cancel / exit."""

    def test_a_walk_ends_when_the_user_types(self):
        self.routine.wanted = "walk"
        self.step(typing=True)
        self.step(typing=False)  # the typing accompany keeps running: it ends on focus_change only
        self.step()
        accompany, walk = self.ids()
        self.assertEqual(self.shape(), [("accompany", None, ("user", "typing"), None),
                                        ("short_walk", "step", ("tick", "routine:walk"), None)])
        self.step(typing=True)  # the typing row's behavior already runs: nothing new replaces the walk
        self.assertEqual(self.ids(), [accompany, walk])
        self.assertEqual(self.cancels(), [(walk, "exit", "user_typing")])
        self.assertEqual(self.receipts(walk)[-1], ("cancelled", None))
        self.assertEqual([b["behavior_id"] for b in self.spatial.running()], [accompany])
        self.assertValid()

    def test_a_text_only_turn_ends_think_when_it_settles(self):
        self.step(speaking=True, line_id="l-1")
        [think] = self.ids()
        self.step()
        self.step(speaking=False)
        self.assertEqual(self.cancels(), [(think, "exit", "session_state")])
        self.assertEqual(self.receipts(think)[-1], ("completed", None))
        self.assertValid()

    def test_a_speech_that_fails_or_is_cancelled_before_it_plays_ends_think(self):
        for turn in ("failed", "cancelled"):
            with self.subTest(turn=turn):
                self.step(speaking=True, voicing=False, line_id=turn)
                think = self.ids()[-1]
                self.step(voicing=True)
                self.step(speaking=False, voicing=False)  # it ended with nothing played
                self.assertEqual(self.cancels()[-1], (think, "exit", "session_state"))
                self.step()
        self.assertValid()


class SwitchTest(SpatialCase):
    def ticks(self, switches, count=300, seed=0):
        self.setUp()
        self.use(random.Random(seed))
        self.live(seed)
        self.spatial.set_switches(switches)
        for _ in range(count):
            self.step(ROUND)
        self.assertValid()
        return self.sent

    def test_stay_in_place_never_walks_or_climbs(self):
        sent = self.ticks({**SWITCHES, "stay_in_place": True})
        self.assertGreater(len(sent), 100)
        self.assertFalse({m["type"] for m in sent} & set(c1.MOVING))

    def test_each_switch_off_rules_out_its_type(self):
        sent = self.ticks({**SWITCHES, "sit_window_top": False})
        self.assertFalse([m for m in sent if m["type"] == "climb_window_top" or m["type"] == "sit" and m["target"]])
        self.assertTrue(any(m["type"] == "sit" for m in sent))  # a sit on the ground stays
        sent = self.ticks({**SWITCHES, "hold_window_edge": False})
        self.assertNotIn("hold_window_edge", {m["type"] for m in sent})

    def test_a_character_switch_cancels_every_running_behavior(self):
        self.use(Prefer("left"))
        self.do("window_edge")
        self.step(user_speaking=True)  # listen runs beside the hold: no shared channel
        running = [b["behavior_id"] for b in self.spatial.running()]
        self.assertEqual(len(running), 2)
        self.generation = 4
        self.spatial.cancel_all("character_switch")
        self.flush()
        self.assertEqual([(m["behavior_id"], m["reason"], m["turn_generation"]) for m in self.log
                          if m["event"] == "behavior_cancel"], [(b, "character_switch", 4) for b in running])
        self.assertEqual(self.spatial.running(), [])
        self.step()  # the user still speaks: listen is sent again for the new character
        self.assertEqual(self.sent[-1]["type"], "listen")
        self.assertValid()

    def test_a_blocked_receipt_after_a_character_switch_picks_nothing_new(self):
        self.use(Prefer("hold_window_edge", "left", "idle", fraction=0.0))
        self.do("window_edge")
        [hold] = self.sent
        self.receipt(hold["behavior_id"], "blocked", "target_gone")  # control: one still running retargets at once
        self.assertEqual(self.shape(self.sent[1:]), [("idle", None, ("receipt", "blocked:target_gone"), None)])
        self.setUp()
        self.use(Prefer("hold_window_edge", "left", "idle", fraction=0.0))
        self.do("window_edge")
        [hold] = self.sent
        self.spatial.cancel_all("character_switch")
        self.assertEqual(self.receipt(hold["behavior_id"], "blocked", "target_gone"), (True, None))
        self.assertEqual(self.sent, [hold])
        self.assertEqual(self.spatial.running(), [])
        self.assertEqual(self.spatial.records[hold["behavior_id"]]["phase"], "blocked")


class UnsupportedTest(SpatialCase):
    def tick(self, wanted=("walk", "idle"), **over):
        """Her routine's next activity at this poll, the first of wanted that may start; what runs completes first."""
        for behavior_id, message in list(self.unity.items()):
            if message["expires_at_ms"] > self.now * 1000:
                self.receipt(behavior_id, "completed")
        self.do(wanted, **over)

    def types(self):
        return [m["type"] for m in self.sent]

    def test_a_renderer_that_connects_again_is_asked_afresh(self):
        caps = {"short_walk": None, "idle": None}
        self.spatial.set_capabilities("aster", caps)
        self.unsupported = {"short_walk"}
        self.tick()
        self.tick()  # her idle completes at the next tick: nothing open for a connection_lost
        self.assertEqual(self.types(), ["short_walk", "idle"])
        self.unsupported = set()  # the renderer that connects next runs it
        self.spatial.set_capabilities("aster", caps)  # its report: the same table
        self.tick()
        self.assertEqual(self.types()[-1], "short_walk")
        self.assertValid()


class FocusWalkTest(SpatialCase):
    """A focus that moves to another window and stays FOCUS_SETTLE draws one walk toward it."""

    def setUp(self):
        super().setUp()
        self.use(Prefer("idle", fraction=0.0))  # every draw wins
        self.stay(15, window_id=101)  # the first window agentd sees is no change

    def stay(self, seconds, **over):
        self.step(**over)
        for _ in range(seconds - 1):
            self.step()

    def walks(self):
        return [m for m in self.sent if m["type"] == "short_walk"]

    def test_no_focus_walk_while_hidden_fullscreen_typing_or_busy(self):
        for over in ({"window_id": None}, {"window_id": 202, "fullscreen": True}, {"window_id": 202, "typing": True},
                     {"window_id": 202, "meeting": True},
                     *({"window_id": 202, "activity": a} for a in ("gaming", "switching"))):
            with self.subTest(over=over):
                self.setUp()
                if "meeting" in over:  # user_now's meeting, as the server's situation() carries it
                    self.user_now(meeting=True)
                self.stay(30, **{k: v for k, v in over.items() if k != "meeting"})
                self.assertEqual(self.walks(), [])


def local(hour):
    return time.mktime((2026, 10, 19, hour, 0, 0, 0, 0, -1))


class PostureTest(SpatialCase):
    """user_now's absence lets her rest; the user's return, typing, speech or a session ends it."""

    def setUp(self):
        super().setUp()
        self.user_now()

    def sits(self):
        return [m for m in self.sent if m["type"] == "sit"]

    def away(self):
        """user_now's absence, begun now."""
        return {"absence": {"id": "1-1", "since": self.now}}

    def test_rest_ends_on_input_speech_or_session(self):
        # condition None: the typing accompany replaces it (it ends on user_typing)
        for wake, condition in (({"absence": None}, "user_typing"),
                                ({"typing": True}, None), ({"user_speaking": True}, "speech_start"),
                                ({"session": "codex:A", "state": "thinking"}, "session_state")):
            with self.subTest(wake=wake):
                self.setUp()
                self.now = local(14)
                self.step(0, idle_s=0.0, **self.away())
                self.step(routine.SLEEP_AFTER, idle_s=routine.SLEEP_AFTER)
                [rest] = self.sits()
                self.step(1, **wake)
                if condition is None:
                    self.assertEqual(self.sent[-1]["replaces"], rest["behavior_id"])
                else:
                    self.assertIn((rest["behavior_id"], "exit", condition), self.cancels())
                self.step(1)
                self.assertEqual(self.sits(), [rest])
                self.assertNotIn(rest["behavior_id"], [b["behavior_id"] for b in self.spatial.running()])
                self.assertValid()


class ReceiptTest(SpatialCase):
    def test_a_behavior_no_renderer_answered_ends_when_one_connects_and_her_routine_goes_on(self):
        answer, self.flush = self.flush, lambda: None  # no renderer yet, or it died: what goes out reaches none
        self.do("walk")
        [walk] = self.spatial.active
        self.step(30)
        self.assertIn(walk, self.spatial.active)  # its lifetime is minutes
        self.spatial.set_capabilities("aster", {"short_walk": None})  # a renderer connects
        self.assertNotIn(walk, self.spatial.active)
        unheard = [m for m in self.registry.intents_since(self.seen) if "event" in m]
        self.assertEqual([(m["event"], m["behavior_id"], m.get("reason")) for m in unheard],
                         [("behavior", walk, None), ("behavior_cancel", walk, "expired")])
        self.seen, self.flush = unheard[-1]["seq"], answer  # the new renderer hears only what comes from now on
        self.do("walk")
        self.assertEqual(self.shape()[-1][:3], ("short_walk", "step", ("tick", "routine:walk")))
        self.assertEqual(self.receipts(self.ids()[-1]), [("prepared", None), ("running", None)])


def perform(generation):
    """A Performer's game action as it hands it to Spatial.offer."""
    return {"behavior_id": "b-ga-0123456789abcdef", "type": "perform", "target": None,
            "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": generation, "priority": 1, "expires_at_ms": int((T0 + 60) * 1000), "intensity": 1.0,
            "channels": ["full_body"], "exit": [], "trace_id": "trace-1",
            "action": {"id": "dialog_single_wave1", "length_s": 2.0}}


class AdmitTest(SpatialCase):
    """Every proposal passes Spatial.admit before _send touches a channel; a refused one cancels nothing."""

    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage

    def test_quiet_admits_task_behaviors_on_the_head_only(self):
        self.stage = "quiet"
        self.step(session="claude:A", state="thinking")
        [accompany] = self.sent
        self.assertEqual((accompany["type"], accompany["channels"]), ("accompany", ["eyes", "head"]))
        self.assertEqual(self.spatial.offer(perform(3)), (False, "stage"))  # a task's game action takes the full body
        self.flush()
        self.assertEqual(self.sent, [accompany])
        self.assertEqual(self.spatial.diag()["refused"], {"stage": 1})
        self.assertValid()


EDGE = {"kind": "edge", "side": "nearest"}


class QuietEdgeTest(SpatialCase):
    """Entering the quiet stage walks her once to the nearest free edge, where she stays until quiet ends."""

    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage

    def enter(self, stage="quiet"):
        self.stage = stage
        self.spatial.stage_event(f"stage.{stage}")

    def test_after_the_walk_she_is_parked_until_quiet_ends(self):
        self.use(Prefer(fraction=0.0))
        self.enter()
        self.step()
        [walk] = self.sent
        self.receipt(walk["behavior_id"], "completed")
        self.assertTrue(self.spatial.diag()["parked"])
        for _ in range(3):
            self.do(("walk", "window_top", "window_edge"), ROUND * 2)
        self.assertFalse([m for m in self.sent[1:] if m["type"] in ("short_walk", "climb_window_top",
                                                                    "hold_window_edge")])
        self.enter("normal")
        self.assertFalse(self.spatial.diag()["parked"])
        self.spatial.director._waiting = None
        self.do("walk")
        self.assertEqual(self.sent[-1]["type"], "short_walk")
        self.assertNotEqual(self.sent[-1]["target"], EDGE)  # leaving quiet does not walk her back
        self.assertValid()


class ServerCase(unittest.TestCase):
    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, events_token=EVENTS)
        self.port = self.server.server_port
        self.thread = support.serve_in_thread(self.server)
        self.server.spatial.observe = lambda: situation()
        self.server.spatial.director.rng = Prefer("idle")
        self.server.spatial.director.routine = Quiet()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    request = support.request

    def snapshot(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/events", headers={"Authorization": f"Bearer {EVENTS}"})
        response = conn.getresponse()
        self.assertEqual(response.fp.readline().decode(), "event: snapshot\n")
        data = json.loads(response.fp.readline().decode()[len("data: "):])
        conn.close()
        return data


class MotionWakeServerTest(ServerCase):
    def run_spatial(self, skip=lambda: False):
        """Spatial.run on a thread, its motion steps counted: the event set at each step."""
        stepped, stop = threading.Event(), threading.Event()
        self.server.spatial.motion_step = stepped.set
        loop = threading.Thread(target=self.server.spatial.run, args=(stop, skip), daemon=True)
        loop.start()
        self.addCleanup(loop.join, 1)
        self.addCleanup(self.server.spatial.wake)
        self.addCleanup(stop.set)
        return stepped

    def test_showing_her_resumes_the_motion_clock_within_one_wake(self):
        self.server.spatial.avatar_visible = lambda: self.server.avatar["visible"]
        self.server.set_avatar(False, "user")
        stepped = self.run_spatial()
        self.assertFalse(stepped.wait(3 * spatial.MOTION_WAKE))
        self.server.set_avatar(True, "user")
        self.assertTrue(stepped.wait(spatial.MOTION_WAKE))


class SwitchServerTest(ServerCase):
    def test_put_switches_stores_and_echoes(self):
        changed = {**SWITCHES, "stay_in_place": True}
        self.assertEqual(self.request("PUT", "/behavior/switches", changed), (200, changed))
        self.assertEqual(self.request("GET", "/diag/state")[1]["behavior"]["switches"], changed)


class ReceiptServerTest(ServerCase):
    def test_the_snapshot_carries_the_stage_and_a_stage_change_sends_it(self):
        self.assertEqual(self.snapshot()["stage"], {"level": "normal", "revision": 0})
        self.server.spatial.stage = lambda: "quiet"
        seq = self.server.registry.intent_seq
        self.server.spatial.stage_event("stage.quiet")
        [sent] = [i for i in self.server.registry.intents_since(seq) if i["event"] == "snapshot"]
        self.assertEqual(sent["stage"], {"level": "quiet", "revision": 1})
        self.assertEqual(c1.check_message(sent), [])
        self.assertEqual(self.snapshot()["stage"], {"level": "quiet", "revision": 1})


class MotionLaneServerTest(ServerCase):
    """The motion lane in the T1 trace: what made her do what, each event pointing at its cause."""

    def setUp(self):
        super().setUp()
        from traces.trace_store import TraceStore
        db = Path(tempfile.mkdtemp()) / "trace.sqlite3"
        self.addCleanup(shutil.rmtree, db.parent)
        self.server.trace = TraceStore(open_store(db), producer_epoch=self.server.registry.epoch)
        self.addCleanup(self.server.trace.db.close)

    def events(self, *kinds):
        rows = self.server.trace.db.execute("SELECT event FROM trace_events ORDER BY id").fetchall()
        return [e for e in map(lambda row: json.loads(row[0]), rows) if not kinds or e["kind"] in kinds]

    def test_the_lane_s_events_are_stored_valid_from_the_user_s_signal_to_the_renderer_s_answer(self):
        from support import validate_stream
        self.server.user_now.coarse({"ts": time.time(), "idle_s": 0, "mic_active": True})
        self.server.spatial.use_motion(MotionChooser(PACK))
        self.server.spatial.motion_step()
        [loop] = [r["behavior"] for r in self.server.spatial.active.values()]
        self.server.spatial.motion({"kind": "clause", "intent": "explain"})
        self.server.spatial.motion_state({"behavior_id": loop["behavior_id"], "origin": "agent", "phase": "started",
                                          "resting": True, "busy": False, "clip": "base_loop"})
        self.server.spatial.motion_state({"behavior_id": None, "origin": "local", "phase": "started",
                                          "resting": False, "busy": True, "clip": "wave"})
        events = self.events()
        self.assertEqual(self.server.trace_errors, 0)
        self.assertEqual(validate_stream(events), [])
        self.assertEqual({e["kind"] for e in events},
                         {"signal.changed", "stage.changed", "motion.chosen", "behavior.dispatched", "motion.state"})
        stage = next(e for e in events if e["kind"] == "stage.changed")
        self.assertEqual(stage["attrs"], {"from": "normal", "to": "quiet", "revision": 1})

    def test_a_loop_s_identical_cycle_ends_are_counted_on_its_next_state_instead_of_stored_each(self):
        self.server.spatial.use_motion(MotionChooser(PACK))
        self.server.spatial.motion_step()
        [loop] = [r["behavior"] for r in self.server.spatial.active.values()]
        body = {"behavior_id": loop["behavior_id"], "origin": "agent", "resting": True, "busy": False,
                "clip": "base_loop"}
        for phase, busy, times in (("started", False, 1), ("cycle_end", False, 20), ("cycle_end", True, 6),
                                   ("ended", True, 1)):
            for _ in range(times):
                self.server.spatial.motion_state({**body, "phase": phase, "busy": busy})
        states = [(e["attrs"]["phase"], e["attrs"]["busy"], e["attrs"].get("repeats"))
                  for e in self.events("motion.state")]
        self.assertEqual(states, [("started", False, None), ("cycle_end", False, None), ("cycle_end", True, 19),
                                  ("ended", True, 5)])
        # every turn of the loop is still there to count: a stored cycle end, or a repeat on the next state
        self.assertEqual(sum(phase == "cycle_end" for phase, _, _ in states) + sum(r or 0 for *_, r in states), 26)

    def test_an_ended_clip_is_traced_with_its_length_and_tallied_for_the_daily_brief(self):
        from datetime import date
        from infra import plugins
        from observation.attention import AttentionStore
        from observation.blacklist import Blacklist
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp)
        # Screen awareness is off: the brief's own store takes the tallies.
        self.server.her_tally = AttentionStore(tmp / "attention.sqlite", Blacklist(support.deny_blacklist(tmp / "b.json")))
        self.addCleanup(self.server.her_tally.close)
        switches = unittest.mock.patch.dict(plugins.resolved, daily_brief=True)
        switches.start()
        self.addCleanup(switches.stop)
        clock = [time.time()]
        self.server.spatial.clock = lambda: clock[0]
        wave = {"behavior_id": None, "origin": "local", "phase": "started", "resting": False, "busy": True,
                "clip": "wave"}
        for phase, seconds in (("started", 0), ("cycle_end", 1.0), ("ended", 0.5), ("ended", 1.0),
                               ("started", 3.0), ("rejected", 1.0)):
            clock[0] += seconds
            self.assertEqual(self.request("POST", "/behavior/motion_state", {**wave, "phase": phase}), (204, None))
        [ended] = self.events("motion.ended")
        self.assertEqual((ended["attrs"], ended["duration_ms"]), ({"behavior_id": None, "clip": "wave"}, 1500))
        self.assertEqual(self.server.trace_errors, 0)
        day = date.fromtimestamp(clock[0]).isoformat()
        hours, clips = self.server.tally.rollup(day, day)
        self.assertEqual(clips, {(day, "wave"): (1, 1.5)})
        self.assertEqual(sum(v for (_, _, key), v in hours.items() if key == "her:stand"), 6.5)


class HostCapabilityTest(SpatialCase):
    def test_a_room_report_rules_out_her_walks_and_the_ground_sit_whatever_the_places(self):
        # hc_capability_room_keys: in a room the renderer gives short_walk and sit a reason, here with a floor seat and free sides.
        self.use(random.Random(0))
        self.live(0)
        room = '房间场景下不可用'
        self.spatial.set_capabilities('aster', {key: room for key in ('short_walk', 'sit', 'sit@window', 'hold_window_edge', 'climb_window_top')})
        self.spatial.body_report({**BODY, 'places': {**BODY['places'], 'floor_seat': True,
                                                     'walk': {'left_pt': 0, 'right_pt': 1000, 'free_left': 400, 'free_right': 400}}})
        for _ in range(200):
            self.step(ROUND)
        stage = ['quiet']
        self.spatial.stage = lambda: stage[0]
        self.spatial.stage_event('stage.quiet')
        self.step()
        self.assertTrue(self.sent)
        self.assertFalse([m for m in self.sent if m['type'] in ('short_walk', 'sit', 'hold_window_edge', 'climb_window_top')])
        self.assertTrue(self.spatial.diag()['parked'])  # the quiet stage's edge walk: unsupported, not sent
        self.assertEqual(self.spatial.diag()['unsupported'], {})
        self.assertValid()


class CapabilityServerTest(ServerCase):
    def test_loaded_character_report_auth_validation_and_scope(self):
        path = '/behavior/capabilities'
        body = {'character_id': self.server.character, 'capabilities': {'short_walk': None, 'sit@window': 'no window_top'}}
        self.assertEqual(self.request('PUT', path, body, token=HOOK)[0], 401)
        self.assertEqual(self.request('PUT', path, body)[0], 200)
        self.assertEqual(self.server.spatial.diag()['capabilities'], body['capabilities'])
        status, state = self.request('GET', '/diag/state')
        self.assertEqual(status, 200)
        self.assertEqual(state['behavior']['capabilities'], body['capabilities'])
        self.assertEqual(state['behavior']['capability_character'], self.server.character)
        recorded = []
        self.server.errors = ErrorLog(recorded.append)
        self.assertEqual(self.request('PUT', path, {**body, 'character_id': 'old-character'}),
                         (409, {'error': 'character_changed'}))
        self.assertEqual(recorded, [], 'a report for another character is no agentd error')
        for caps in ({'short_walk': False}, {'unknown': None}, {'short_walk': ''}, {'short_walk': 'a' * 513}):
            self.assertEqual(self.request('PUT', path, {**body, 'capabilities': caps})[0], 400)

    def test_a_report_that_races_a_switch_does_not_outlive_it(self):
        spatial, committed, replies = self.server.spatial, threading.Event(), []
        body = {'character_id': self.server.character, 'capabilities': {'perform': None, 'perform/chain': None}}
        real = spatial.set_capabilities
        def late(character, caps):
            committed.wait(5)
            return real(character, caps)
        with unittest.mock.patch.object(spatial, 'set_capabilities', side_effect=late):
            with self.server._switch_lock:  # a switch commits under it
                worker = threading.Thread(target=lambda: replies.append(self.request('PUT', '/behavior/capabilities', body)[0]))
                worker.start(); worker.join(0.3)
                self.server.character = 'other'; spatial.cancel_all('character_switch')
            committed.set(); worker.join(5)
        self.assertEqual(replies, [409])
        self.assertIsNone(spatial.diag()['capabilities'])


PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"  # a runtime character directory


def role(state):
    """A role focus row in `state`, as the character agent sets it."""
    done = state == "done"
    return {"display_session": "role:r1", "state": state, "priority": 7 if done else 4, "tool_name": None,
            "tool_category": None, "expires_at": time.time() + 600, "run_id": "r1", "conversation_id": "c",
            "run_generation": 1, "phase": "completed" if done else "running",
            **({"outcome": "succeeded"} if done else {})}


class ChooserTest(SpatialCase):
    """Spatial owns the demo pack's chooser: each choice reaches the fake renderer as a perform through admit."""

    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.at = {}  # behavior_id -> clock time the fake renderer got it
        self.spatial.use_motion(MotionChooser(PACK))

    def flush(self):
        SpatialCase.flush(self)
        for message in self.sent:
            self.at.setdefault(message["behavior_id"], self.now)

    def run_clock(self, seconds):
        """The motion clock's wakes over `seconds`."""
        for _ in range(round(seconds / spatial.MOTION_WAKE)):
            self.now += spatial.MOTION_WAKE
            self.spatial.motion_step()
            self.flush()

    def performs(self):
        return [m for m in self.sent if m["type"] == "perform"]

    def renewal(self, message):
        old = next((m for m in self.sent if m["behavior_id"] == message["replaces"]), None)
        return old is not None and old.get("loop") is True and old["clip"] == message["clip"]

    def test_a_character_starts_on_its_idle_loop_and_the_base_layer_never_lapses(self):
        self.run_clock(spatial.MOTION_WAKE)
        [loop] = self.performs()
        self.assertEqual({k: loop[k] for k in ("clip", "layer", "loop", "ttl_s", "channels", "priority")},
                         {"clip": {"id": "base_loop"}, "layer": "base", "loop": True, "ttl_s": spatial.REST_TTL,
                          "channels": ["full_body"], "priority": 0})
        self.run_clock(120)
        base = [m for m in self.performs() if m["layer"] == "base"]
        self.assertGreaterEqual(len(base), 3)
        for a, b in zip(base, base[1:]):  # the base layer never lapses
            if a.get("loop"):
                self.assertLess(self.at[b["behavior_id"]] - self.at[a["behavior_id"]], a["ttl_s"], (a, b))
        self.assertLess(self.now - self.at[base[-1]["behavior_id"]], spatial.REST_TTL)
        self.assertValid()

    def test_the_chooser_runs_on_after_the_wall_clock_steps_back(self):
        self.run_clock(5)
        before = self.spatial.chooser.t_s
        self.now -= 60  # a manual change or an NTP step
        self.run_clock(30)
        self.assertGreater(self.spatial.chooser.t_s, before + 25)

    def test_chosen_clips_play_under_her_idle_and_gaze_and_give_way_to_walks(self):
        self.run_clock(spatial.MOTION_WAKE)
        [loop] = self.performs()
        for kind, channels in (("idle", ("full_body",)), ("observe", director.EYES)):  # neither owns the clip layer
            self.assertTrue(self.spatial.offer(spatial._spec(kind, None, "tick", None, 0, channels, (), 0.5, 600.0))[0],
                            kind)
        self.flush()
        self.assertEqual(self.cancels(), [])
        self.assertIn(loop["behavior_id"], self.spatial.active)
        self.run_clock(120)
        self.assertNotIn("busy", self.spatial.diag()["refused"])
        # a walk drives the whole body: the chosen loop ends, and none starts under it
        self.assertTrue(self.spatial.offer(spatial._spec("short_walk", STEP, "tick", None, 0, ("full_body",), (),
                                                         0.5, 60.0))[0])
        self.flush()
        self.assertEqual([m for m in self.performs() if m["layer"] == "base" and m["behavior_id"] in self.spatial.active],
                         [])
        self.run_clock(30)
        self.assertGreater(self.spatial.diag()["refused"].get("busy", 0), 0)
        self.assertValid()

    def test_offstage_keeps_only_the_rest_loop_and_the_chooser_draws_nothing(self):
        self.stage = "offstage"
        chooser, made = self.spatial.chooser, []
        for name in ("send", "tick"):
            call = getattr(chooser, name)
            setattr(chooser, name, lambda *args, call=call, **kwargs: made.extend(out := call(*args, **kwargs)) or out)
        self.run_clock(spatial.REST_TTL)
        self.assertEqual({m["clip"]["id"] for m in self.performs()}, {"base_loop"})
        self.assertTrue(any(self.renewal(m) for m in self.performs()))
        self.assertEqual([c for c in made if c["why"] == "idle.t1"], [])  # nothing drawn to hold back
        self.assertEqual(self.spatial.diag()["refused"], {})
        self.assertEqual(chooser.playhead()[0], "base_loop")
        self.assertValid()

    USER = {"behavior_id": None, "origin": "user", "resting": False, "busy": True, "clip": "wave"}

    def user_play(self, phase, busy=None):
        """A user-play motion_state; busy by default only when it starts, as its last clip's end is free."""
        self.spatial.motion_state({**self.USER, "phase": phase, "busy": phase == "started" if busy is None else busy})

    def base_performs(self):
        return [m for m in self.performs() if m["layer"] == "base"]

    def test_a_user_play_whose_last_clip_ends_busy_gives_her_base_clips_back(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.user_play("started")
        self.user_play("ended", busy=True)
        self.sent.clear()
        self.run_clock(spatial.HOLD_RETRY)  # her loop's retry is due
        self.assertEqual([m["clip"] for m in self.base_performs()], [{"id": "base_loop"}])
        self.assertValid()

    def test_a_lost_renderer_ends_the_hold(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.user_play("started")
        self.assertTrue(self.spatial.offer(spatial._spec("observe", None, "tick", None, 0, director.EYES, (), 0.5,
                                                         600.0))[0])
        self.flush()
        observe = self.sent[-1]["behavior_id"]
        self.run_clock(10)
        self.assertEqual(self.performs(), [loop])
        self.receipt(observe, "cancelled", "connection_lost")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}] * 2)
        self.assertValid()

    def test_her_sit_owns_the_body_and_the_chooser_stands_again_after_it(self):
        self.run_clock(1)
        [loop] = self.performs()
        sit = spatial._spec("sit", None, "tick", "routine:test", 0, ("full_body", "contact"), ("user_drag",), 0.3, 600.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))
        self.flush()
        self.assertEqual(self.cancels(), [])  # the sit replaces the idle loop
        self.assertEqual(self.sent[-1]["replaces"], loop["behavior_id"])
        self.run_clock(20)
        self.assertEqual(self.performs(), [loop])  # the chooser plays its seat, the sit its own clips
        self.assertEqual(self.spatial.chooser.playhead()[0], "sit_loop")
        self.receipt(self.sent[-1]["behavior_id"], "completed")
        self.run_clock(1)
        self.assertEqual(self.performs()[-1]["clip"], {"id": "base_loop"})
        self.assertEqual(self.spatial.chooser.playhead()[0], "base_loop")
        self.run_clock(20)
        self.assertIn("idle.t1", [m["trigger"]["event"] for m in self.performs()])  # standing tiers again
        self.assertValid()


class RestartTest(SpatialCase):
    """agentd restarts while the renderer plays on; the next agentd keeps the state-dir file of the last."""
    run_clock, performs, flush = ChooserTest.run_clock, ChooserTest.performs, ChooserTest.flush

    def setUp(self):
        super().setUp()
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        self.path = Path(tmp) / "spatial.json"
        self.stage, self.at = "normal", {}
        self.start(7)

    def start(self, epoch):
        """An agentd's Spatial on the demo pack and the file."""
        self.registry, self.seen, self.sent, self.log = Registry(epoch=epoch), 0, [], []
        self.spatial = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: self.generation, epoch,
                               clock=lambda: self.now, rng=self.rng,
                               routine=Quiet())
        self.spatial.stage = lambda: self.stage
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial.keep(self.path)

    def restart(self, after):
        """A new agentd `after` seconds later; the fake renderer plays on."""
        self.now += after
        self.start(8)

    def test_a_restart_takes_up_the_loop_the_renderer_still_plays(self):
        self.spatial.chooser.report_playhead("relax_loop", 0.0)  # a loop of hers other than the pack's overview
        self.run_clock(4)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "relax_loop"}])
        self.restart(3)
        self.run_clock(spatial.MOTION_WAKE)
        [first] = self.performs()
        self.assertEqual((first["clip"], first.get("start")), ({"id": "relax_loop"}, "sync"))
        self.assertValid()

    def test_a_damaged_file_reads_as_a_first_start(self):
        base = {"pack": "demo", "clip": "relax_loop", "until_ms": 10 ** 12}
        for saved in ('{"revision": 4, "lev', '[]', {"level": "normal", "base": None},
                      {"revision": "4", "level": "normal", "base": None}, {"revision": 4, "level": None, "base": None},
                      {"revision": 4, "level": "normal"}, {"revision": 4, "level": "normal", "base": "relax_loop"},
                      {"revision": 4, "level": "normal", "base": {**base, "clip": None}},
                      {"revision": 4, "level": "normal", "base": {"pack": "demo", "clip": "relax_loop"}}):
            with self.subTest(saved=saved):
                self.path.write_text(saved if isinstance(saved, str) else json.dumps(saved), encoding="utf-8")
                with self.assertLogs("observation.spatial", "WARNING"):
                    self.restart(1)
                self.assertEqual(self.spatial.stage_level(), {"level": "normal", "revision": 0})


def whole_body(*clips):
    return [{"clip": c, "weight": 1, "layer": "base"} for c in clips]


NO_OVERRIDES = {"chains": {}, "pools": {}, "blend_in": {}}


class MotionPrefsTest(SpatialCase):
    """The user's motion settings reach the chooser Spatial owns, and its reaction table follows them."""

    def setUp(self):
        super().setUp()
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.stage = lambda: "normal"
        self.pack = prefs_pack(root)
        self.spatial.use_motion(MotionChooser(self.pack))
        self.flush()

    def snapshots(self, seq):
        return [i for i in self.registry.intents_since(seq) if i.get("event") == "snapshot"]

    def test_a_setting_that_turns_a_clip_off_publishes_the_table_without_it(self):
        before = self.spatial._reactions
        self.assertEqual((before["click"], before["hover"]), (whole_body("tap", "nod"), whole_body("glance")))
        seq = self.registry.intent_seq
        reply = self.spatial.set_motion_prefs({"touch_tap": False}, {**NO_OVERRIDES, "blend_in": {"ghost": 1.0}})
        chooser = self.spatial.chooser
        self.assertEqual(reply, {"action_switches": {"switches": chooser.switches, "adjusted": []},
                                 "motion_overrides": {"applied": {"chains": 0, "pools": 0, "blend_in": 0},
                                                      "adjusted": [{"kind": "blend_in", "key": "ghost",
                                                                    "reason": "unknown_clip"}]}})
        self.assertFalse(chooser.switches["touch_tap"])
        [snapshot] = self.snapshots(seq)
        self.assertEqual(snapshot["reactions"], {**before, "click": whole_body("nod")})
        self.assertEqual(self.spatial._reactions, snapshot["reactions"])
        self.assertEqual(c1.check_message(snapshot), [])
        # The same table again publishes nothing.
        seq = self.registry.intent_seq
        self.spatial.set_motion_prefs({"touch_tap": False}, NO_OVERRIDES)
        self.assertEqual(self.snapshots(seq), [])


class MotionPrefsServerTest(ServerCase):
    PATH = "/behavior/motion_prefs"
    EXAMPLE = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "fixtures" / "behavior-motion-prefs.json"

    def setUp(self):
        super().setUp()
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.pack = prefs_pack(root)
        self.server.spatial.use_motion(MotionChooser(self.pack))
        self.body = {**json.loads(self.EXAMPLE.read_text(encoding="utf-8")), "character_id": self.server.character}

    def test_the_route_stores_the_settings_for_the_committed_character_and_a_switch_clears_them(self):
        status, reply = self.request("PUT", self.PATH, self.body)
        self.assertEqual(status, 200, reply)
        chooser = self.server.spatial.chooser
        self.assertEqual(reply, {"character_id": self.server.character,
                                 "action_switches": {"switches": chooser.switches,
                                                     "adjusted": [{"id": "react_wave", "reason": "last_in_section"}]},
                                 "motion_overrides": {"applied": {"chains": 1, "pools": 1, "blend_in": 1},
                                                      "adjusted": []}})
        self.assertEqual((chooser.switches["touch_tap"], chooser.disabled_chains), (False, {"shrug"}))
        reactions = self.snapshot()["reactions"]
        self.assertEqual((reactions["click"], reactions["hover"]), (whole_body("nod"), whole_body("glance")))
        recorded = []
        self.server.errors = ErrorLog(recorded.append)
        self.assertEqual(self.request("PUT", self.PATH, {**self.body, "character_id": "aster"}),
                         (409, {"error": "character_changed"}))
        self.assertEqual(recorded, [], "prefs for another character are no agentd error")
        self.server.motion_chooser = lambda cid: MotionChooser(self.pack)
        status, body = self.request("POST", "/character/prepare", {"id": "aster"})
        self.assertEqual(status, 200)
        self.assertEqual(self.request("POST", "/character/commit", {"switch_id": body["switch_id"]})[0], 200)
        chooser = self.server.spatial.chooser
        self.assertEqual((chooser.switches["touch_tap"], chooser.disabled_chains), (True, set()))
        self.assertEqual(self.snapshot()["reactions"]["click"], whole_body("tap", "nod"))
        self.assertEqual(self.request("PUT", self.PATH, {**self.body, "character_id": "aster"})[0], 200)


LOCAL_CLIPS = {  # name -> (length, loop, stance start, stance end, its intent-motion-map row)
    "pat_start": (1.0, False, "stand", "stand", {"next": "pat_loop", "exit": "pat_end", "interruptible": True}),
    "pat_loop": (2.0, True, "stand", "stand", {"next": "pat_end", "exit": "pat_end", "interruptible": True}),
    "pat_end": (1.0, False, "stand", "stand", {}),
    "look_start": (0.5, False, "stand", "stand", {"next": "look_loop"}),
    "look_loop": (1.0, True, "stand", "stand", {"next": "look_end", "exit": "look_end", "hold_seconds": 3}),
    "look_end": (0.5, False, "stand", "stand", {}),
    "snap_start": (3.0, False, "stand", "stand", {"next": "snap_loop", "stroke_s": 2.45}),
    "snap_loop": (1.0, True, "stand", "stand", {"hold_policy": "while_requested", "exit": "snap_end"}),
    "snap_end": (1.5, False, "stand", "stand", {"stroke_s": 1.18}),
    "lift_start": (0.5, False, "stand", "stand", {"next": "lift_loop"}),
    "lift_loop": (1.0, True, "stand", "stand", {"exit": "lift_end"}),
    "lift_end": (0.5, False, "stand", "stand", {}),
    "land": (1.0, False, "stand", "stand", {}),
    "slam": (2.0, False, "stand", "stand", {"hold_seconds": 0.8}),
    "angry_start": (1.0, False, "stand", "stand", {"next": "angry_loop"}),
    "angry_loop": (1.0, True, "stand", "stand", {"next": "angry_end", "hold_seconds": 4}),
    "angry_end": (1.0, False, "stand", "stand", {}),
    "sit_nod": (1.0, False, "sit", "sit", {}),
    "sit_think": (2.0, True, "sit", "sit", {}),
    "sit_doze": (3.0, True, "sit", "sit", {}),
    "fly_start": (1.0, False, "stand", "air", {"next": "fly_loop"}),
    "fly_loop": (2.0, True, "air", "air", {"hold_policy": "while_requested"}),
}
LOCAL_EVENTS = {"pat.head": ["pat_start"], "look.left": ["look_start"], "present.snap": ["snap_start"],
                "click.head": ["nod"], "click.face": ["tap"], "click.repeat": ["shrug"], "pinch.annoyed": ["angry_start"],
                "drag.lift": ["lift_start"], "drag.land": ["land"], "character.enter": ["wave"],
                "session.thinking@sit": ["sit_think"], "rest.sleep@sit": ["sit_doze"]}


def edit_json(pack, name, change):
    """change() the JSON file name under pack in place."""
    path = pack / name
    doc = json.loads(path.read_text(encoding="utf-8"))
    change(doc)
    path.write_text(json.dumps(doc), encoding="utf-8")


def local_pack(root, roles=None):
    """The demo pack in root with the pools of her reactions, entrance, seated clips and air activity: held pat, look
    and present chains, region and repeated clicks, the annoyed pinch's chain with a timed loop, the lift and its
    landing, the entrance, a seated idle tier, a seated session pool, rest dozing and a `fly` activity that holds her in
    the air.
    roles: motion-bindings.json's lift_start / lift_end, None for none."""
    pack = Path(root) / "local"
    shutil.copytree(PACK, pack)
    edit = functools.partial(edit_json, pack)

    def motion_map(m):
        m["clips"].update({name: row[4] for name, row in LOCAL_CLIPS.items()})
        for key, clips in LOCAL_EVENTS.items():
            interrupt = "low" if key == "rest.sleep@sit" else "mid" if "@" in key or key == "character.enter" else "user"
            m["events"][key] = {"pool": [{"clip": c} for c in clips], "interrupt": interrupt}
        m["idle_tiers"].append({"after_s": [2, 3], "interval_s": [2, 3], "stance": "sit", "pool": [{"clip": "sit_nod"}]})
        m["activities"] = {"fly": {"*": ["fly_start"]}}
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in LOCAL_CLIPS.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in LOCAL_CLIPS.items()))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": r[2], "stance_end": r[3]} for n, r in LOCAL_CLIPS.items()}))
    if roles is not None:
        edit("animation/motion-bindings.json", lambda d: d.update(roles=roles))
    return pack


class LocalMotionsTest(SpatialCase):
    """The chooser's reactions, entrance and seated clips: held reaction chains, the region, repeated-click, pinch and
    drag triggers, the entrance, her seated clips within the sit, and an air activity that keeps her standing."""
    run_clock, performs, flush = ChooserTest.run_clock, ChooserTest.performs, ChooserTest.flush

    def setUp(self):
        super().setUp()
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.stage, self.at = "normal", {}
        self.spatial.stage = lambda: self.stage
        self.pack = local_pack(self.root)

    def start(self, pack=None, enter=True):
        self.spatial.use_motion(MotionChooser(pack or self.pack))
        self.flush()
        if not enter:
            self.spatial._enter = False  # no entrance
            self.run_clock(1)

    def within(self):
        return [m for m in self.performs() if "within" in m]

    def sit(self, variant=None):
        spec = spatial._spec("sit", None, "tick", "routine:test", 0, director.POSTURE, ("user_drag",), 0.3, 600.0,
                             variant=variant)
        answer = self.spatial.offer(spec)
        self.flush()
        return answer

    def test_with_land_start_the_lift_ends_at_its_hold_so_she_lands_once(self):
        # The renderer starts the drop in place of the lift's list, so a lift_end left in that list never plays.
        roles = {"lift_start": "pat_start", "lift_end": "land", "land_start": "land"}
        self.start(local_pack(Path(self.root) / "roles", roles))
        table = self.spatial._reactions
        self.assertEqual(table["drag_lift"], [{"clip": "pat_start", "weight": 1, "layer": "base",
                                               "chain": ["pat_loop"], "hold": "pat_loop"}])
        self.assertEqual([r["clip"] for r in table["drop"]], ["land"])

    def test_she_enters_on_launch_and_after_a_switch_but_not_after_a_quick_restart(self):
        self.start()
        self.run_clock(spatial.MOTION_WAKE)
        first = self.performs()[0]
        self.assertEqual((first["clip"], first["layer"], first["trigger"]["event"]),
                         ({"id": "wave"}, "base", "character.enter"))
        self.run_clock(10)
        self.assertEqual([m["clip"]["id"] for m in self.performs()].count("wave"), 1)
        self.start()  # a character switch commits
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.performs()[-1]["trigger"]["event"], "character.enter")
        self.stage = "offstage"
        self.start()
        count = len(self.performs())
        self.run_clock(1)
        self.assertNotIn("character.enter", [m["trigger"]["event"] for m in self.performs()[count:]])
        self.stage = "normal"
        path = Path(self.root) / "spatial.json"
        self.start()
        self.spatial.keep(path)
        self.run_clock(4)  # the loop after the entrance is kept for the next agentd
        self.start()
        self.spatial.keep(path)  # a quick restart: the renderer still plays that loop
        count = len(self.performs())
        self.run_clock(1)
        self.assertNotIn("character.enter", [m["trigger"]["event"] for m in self.performs()[count:]])
        self.assertValid()

    def test_a_one_shot_base_leaves_the_kept_file_alone_and_a_loop_rewrites_it(self):
        self.start()
        self.spatial.keep(Path(self.root) / "spatial.json")
        with unittest.mock.patch.object(spatial, "atomic_write_json", wraps=spatial.atomic_write_json) as write:
            self.run_clock(spatial.MOTION_WAKE)
            self.assertEqual(self.performs()[0]["clip"], {"id": "wave"})
            self.assertEqual(write.call_count, 0)
            self.run_clock(4)  # control: the loop after the entrance is kept
            self.assertGreater(write.call_count, 0)

    def test_a_kept_file_that_failed_to_save_is_written_at_the_next_base_even_when_nothing_changed(self):
        path = Path(self.root) / "spatial.json"
        # an older package's loop: not taken up, and the file keeps naming it while the save fails
        stale = {"pack": "older-pack", "clip": "base_loop", "until_ms": int((self.now + 3600) * 1000)}
        path.write_text(json.dumps({"revision": 0, "level": "normal", "base": stale}), encoding="utf-8")
        self.start()
        calls, write = [], spatial.atomic_write_json

        def failing_once(*args):
            calls.append(args)
            if len(calls) == 1:
                raise OSError("disk full")
            return write(*args)
        with unittest.mock.patch.object(spatial, "atomic_write_json", failing_once):
            self.spatial.keep(path)
            self.run_clock(spatial.MOTION_WAKE)
            self.assertEqual(self.performs()[0]["clip"], {"id": "wave"})
        self.assertEqual(len(calls), 2)
        self.assertIsNone(json.loads(path.read_text(encoding="utf-8"))["base"])

    def run_expiring(self, seconds, **over):
        """run_clock, with the renderer's expired receipts and a poll each second."""
        for _ in range(round(seconds)):
            self.run_clock(1)
            self.step(0, **over)

    def test_a_seated_move_and_its_destination_play_within_one_sit(self):
        for name, row in (("interaction/motion-metadata.json", {"transition_from": "sit_loop"}),
                          ("animation/intent-motion-map.json", {"next": "sit_think", "interruptible": False})):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            doc["clips"]["sit_nod"].update(row)
            path.write_text(json.dumps(doc), encoding="utf-8")
        self.start(enter=False)
        self.assertEqual(self.sit(), (True, None))
        seat = self.sent[-1]["behavior_id"]
        self.run_clock(2)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        self.run_expiring(12)
        self.assertEqual([(m["clip"]["id"], m["within"]) for m in self.within()][:2],
                         [("sit_nod", seat), ("sit_think", seat)])
        self.assertIn(seat, self.spatial.active)
        self.assertValid()

    def test_the_fullscreen_give_way_leaves_what_plays_within_her_sit_and_her_seated_playhead(self):
        self.spatial.set_capabilities("local", {"sit": None, "perform": None, "idle": "off"})  # no fullscreen idle
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        self.run_clock(2)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        for _ in range(200):
            if any(m["behavior_id"] in self.spatial.active for m in self.within()):
                break
            self.run_clock(spatial.MOTION_WAKE)
        [within] = [m for m in self.within() if m["behavior_id"] in self.spatial.active]
        chooser = self.spatial.chooser
        clip = chooser.playhead()[0]
        self.step(0, fullscreen=True)
        self.assertEqual(self.cancels(), [])
        self.assertIn(within["behavior_id"], self.spatial.active)
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual(chooser.playhead()[0], clip)
        self.assertValid()

    def test_a_chain_start_the_renderer_rejects_is_drawn_again_from_its_start(self):
        """The renderer holds her body while she stands up from a sit: the chooser does not go on to the rejected
        start's next clip, and the base loop that still plays is not sent again."""
        self.start(enter=False)
        self.spatial.set_motion_prefs({}, {**NO_OVERRIDES, "pools": {
            "idle.t1": [{"clip": "angry_start", "weight": 1}, {"clip": "nod", "weight": 1}]}})
        self.busy = {"angry_start"}
        while not [m for m in self.performs() if m["clip"] == {"id": "angry_start"}]:
            self.run_clock(spatial.MOTION_WAKE)
        start = self.performs()[-1]
        self.assertEqual(self.receipts(start["behavior_id"]), [("rejected", "busy")])
        self.assertEqual(self.spatial.chooser.playhead()[0], "base_loop")
        self.run_clock(2)
        clips = [m["clip"]["id"] for m in self.performs()]
        self.assertNotIn("angry_loop", clips, "the rejected start's loop played without it")
        self.assertEqual(clips[-2:], ["base_loop", "angry_start"])  # the loop the renderer plays on is not sent again
        self.assertEqual(self.spatial.active[start["replaces"]]["spec"]["clip"], {"id": "base_loop"})
        self.busy = set()
        self.run_clock(80)
        clips = [m["clip"]["id"] for m in self.performs()]
        self.assertIn("angry_loop", clips)
        self.assertEqual(clips[clips.index("angry_loop") - 1], "angry_start")
        self.assertValid()

    def test_a_seat_the_renderer_takes_on_its_own_keeps_her_seated_until_it_ends(self):
        for holder in ("window_seat", "seat"):  # dropped on a window top, or on the floor's seat
            with self.subTest(holder=holder):
                self.setUp()
                self.start(enter=False)
                [loop] = self.performs()
                self.spatial.body_report({**BODY, "rev": 1, "holder": "drag"})
                self.receipt(loop["behavior_id"], "cancelled", "user_drag")
                self.spatial.body_report({**BODY, "rev": 2, "holder": holder})
                self.run_clock(30)
                self.assertEqual([m["clip"]["id"] for m in self.performs()[1:] if "within" not in m], [])
                self.assertEqual(self.spatial.posture(), "sit")
                self.spatial.body_report({**BODY, "rev": 3})
                self.run_clock(1)
                self.assertEqual(self.spatial.posture(), "stand")
                stood = self.performs()[1:2]  # her standing loop on the base layer again
                self.assertEqual([(m["clip"], m["layer"], m.get("loop")) for m in stood], [(loop["clip"], "base", True)])
                self.assertValid()

    def test_a_sit_plays_nothing_within_it_until_she_is_seated(self):
        edit = functools.partial(edit_json, self.pack)
        edit("actor/manifest.json", lambda d: d["clips"].append({"name": "think_end", "length": 1.0, "loop": False}))
        edit("animation/palette-contract.json", lambda d: d["clips"].append({"name": "think_end", "loop": False}))
        edit("animation/intent-motion-map.json", lambda d: d["clips"].update(
            think_loop={"hold_policy": "while_requested", "interruptible": False, "exit": "think_end"},
            think_end={"interruptible": True}))
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            think_end={"stance_start": "stand", "stance_end": "stand"}))
        self.start(enter=False)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        self.run_clock(3)
        self.assertEqual(self.performs()[-1]["clip"], {"id": "think_loop"})
        self.sit()
        sit = self.sent[-1]
        self.run_clock(14)  # her think loop plays out its exit, then the sit's enter clip
        self.assertEqual(self.within(), [])
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        self.run_clock(14)
        self.assertEqual([(m["clip"]["id"], m["within"]) for m in self.within()][:1],
                         [("sit_think", sit["behavior_id"])])
        self.assertValid()

    def test_while_she_is_hidden_only_the_newest_session_intent_waits_for_her_show(self):
        self.start(enter=False)
        written = traced(self.spatial)
        self.spatial.begin()
        self.spatial.avatar_visible = lambda: False
        for intent, state in (("think", "thinking"), ("work", "working"), ("think", "thinking")):
            self.spatial.motion_intent({"intent": intent, "state": state, "activity": None, "mood": None,
                                        "display_session": "claude:A"}, False)
        self.assertEqual([(item["intent"], item["state"]) for _, item in self.spatial._hidden_intent],
                         [("think", "thinking")])
        self.assertNotIn("intent", [item["kind"] for _, item in self.spatial._intents])
        self.assertNotIn("motion.intent", [e["kind"] for e in written])

    def test_over_a_fullscreen_give_way_only_the_newest_of_each_kind_waits_and_goes_in_at_its_end(self):
        self.start(enter=False)
        self.step(0, fullscreen=True)
        for n in range(500):
            intent, state = ("think", "thinking") if n % 2 else ("work", "working")
            self.spatial.motion_intent({"intent": intent, "state": state, "activity": None, "mood": None,
                                        "display_session": "claude:A"}, False)
            if n == 250:
                self.spatial._motion({"kind": "quiet"})
            if n % 50 == 49:
                self.run_clock(spatial.MOTION_WAKE)
                self.assertLessEqual(len(self.spatial._intents), 2)
        given, give = [], self.spatial._input
        with unittest.mock.patch.object(self.spatial, "_input", lambda item, source: (
                given.append((item["kind"], item.get("intent"))), give(item, source))):
            self.step(0, fullscreen=False)
            self.run_clock(1)
        self.assertEqual([g for g in given if g[0] in ("intent", "quiet")], [("quiet", None), ("intent", "think")])

    def test_an_intent_that_comes_while_she_hides_takes_no_queued_input_s_turn(self):
        self.start(enter=False)
        intent = {"intent": "think", "state": "thinking", "activity": None, "mood": None, "display_session": "claude:A"}
        self.spatial.motion_intent(intent, False)
        quiet_at = self.now + 5
        self.spatial._intents.append((quiet_at, {"kind": "quiet"}))
        taken, due, give = [], self.spatial._due, self.spatial._input

        def racing(at):  # the registry hands on a newer intent as she hides, between _advance's look and its pop
            answer = due(at)
            if answer and not taken:
                self.spatial.avatar_visible = lambda: False
                self.spatial.motion_intent({**intent, "intent": "work", "state": "working"}, False)
                self.spatial.avatar_visible = lambda: True
            return answer

        def give_logged(item, source):
            taken.append((item["kind"], item.get("intent"), self.spatial._motion_at))
            give(item, source)
        with unittest.mock.patch.object(self.spatial, "_due", racing), \
                unittest.mock.patch.object(self.spatial, "_input", give_logged):
            self.run_clock(6)
        self.assertEqual([t[:2] for t in taken], [("intent", "think"), ("intent", "work"), ("quiet", None)])
        self.assertGreaterEqual(taken[-1][2], quiet_at)

    def test_reactions_play_on_her_whole_body_while_she_stands_and_on_her_upper_body_while_she_sits(self):
        self.start(enter=False)
        layers = lambda: {t: {e["layer"] for e in rows} for t, rows in self.spatial._reactions.items()}  # noqa: E731
        self.assertEqual(set().union(*layers().values()), {"base"})
        self.sit()
        sit = self.sent[-1]
        self.run_clock(1)
        for trigger, used in layers().items():
            self.assertEqual(used, {"base" if trigger in spatial.BASE_REACTIONS else "overlay"}, trigger)
        self.receipt(sit["behavior_id"], "completed")
        self.run_clock(1)
        self.assertEqual(set().union(*layers().values()), {"base"})
        self.assertValid()

    def directed(self, **over):
        """The Director's activity layer on: her facts are self.facts, her Behavior publishes to the registry."""
        self.facts = {"focus_state": "idle", "busy_since": None, "tool_since": None, "pending": 0,
                      "presence": "active", "presence_s": 30.0, "focus": False, "own_job": False, "scene": None,
                      "meeting": False, "fullscreen": False, "typing": False, **over}
        self.spatial.director.facts = lambda: dict(self.facts)
        self.behavior = Behavior(self.registry.set_activity, lambda *_: None, clock=lambda: self.now)
        self.spatial.director.behavior = self.behavior

    def poll_for(self, seconds, check=lambda: None):
        """A poll each second, the motion clock's wakes between them; check() after each poll."""
        for _ in range(round(seconds)):
            self.run_clock(1)
            self.step(0)
            check()

    def test_seated_with_a_long_busy_session_she_thinks_in_her_seat_and_never_flies(self):
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        self.directed(focus_state="thinking", busy_since=self.now - 200)
        self.poll_for(30)
        self.assertNotIn(sit["behavior_id"], [c[0] for c in self.cancels()])
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual((self.registry.activity, self.spatial.chooser.directed), ("think", "think"))
        self.assertNotIn({"id": "fly_start"}, [m["clip"] for m in self.performs()])
        self.assertIn("session.thinking@sit seat posturePick", [m["trigger"]["event"] for m in self.within()])
        self.assertValid()

    def activity(self, name):
        self.spatial.motion({"kind": "activity", "activity": name, "mood": None})

    def test_an_air_activity_lands_on_the_graph_s_authored_edge_down_with_its_blend_and_says_so(self):
        """The pack authors an exit from her air loop down to her base over a 54 cm blend: that edge is her way down."""
        (self.pack / "animation" / "motion-graph.json").write_text(json.dumps({"chains": {}, "edges": [
            {"from": "fly_loop", "to": "base_loop", "kind": "exit", "blend_s": 0.9, "runtime_gap_cm": 54.0}]}),
            encoding="utf-8")
        path = self.pack / "presentation.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["animation"]["data"].append({"file": "animation/motion-graph.json"})
        path.write_text(json.dumps(doc), encoding="utf-8")
        written = traced(self.spatial)
        self.start(enter=False)
        self.activity("fly")
        self.run_clock(4)
        self.assertEqual(self.spatial.chooser.posture, "air")
        count = len(self.performs())
        self.activity(None)
        self.run_clock(4)
        self.assertEqual(self.spatial.chooser.posture, "stand")
        [down] = [m for m in self.performs()[count:] if m["clip"] == {"id": "base_loop"}][:1]
        self.assertEqual(down["blend_s"], 0.9)
        [blend] = [e["attrs"] for e in written if e["kind"] == "motion.blend"]
        self.assertEqual(blend, {"from": "air", "to": "stand", "from_clip": "fly_loop", "to_clip": "base_loop",
                                 "gap_cm": 54.0, "blend_s": 0.9, "skipped": False})
        self.assertValid()


THINK = {"think1_start": (1.0, False, {"next": "think1_loop", "interruptible": True}),
         "think1_loop": (2.0, True, {"hold_policy": "while_requested", "interruptible": True})}
# the think chain of a real pack: its loop plays hold_seconds, then its end
TIMED_THINK = {"think1_start": (1.0, False, {"next": "think1_loop", "exit": "think1_end"}),
               "think1_loop": (2.0, True, {"hold_seconds": 10, "next": "think1_end", "exit": "think1_end",
                                           "interruptible": True}),
               "think1_end": (1.0, False, {"next": None})}
# a held think loop that leaves through its end once the request is over
HELD_THINK = {**THINK, "think1_loop": (2.0, True, {"hold_policy": "while_requested", "interruptible": True,
                                                   "exit": "think1_end"}),
              "think1_end": (1.0, False, {"next": None})}


def think_pack(root, clips=THINK):
    """The demo pack in root whose session.thinking starts a chain: think1_start, then its loop think1_loop."""
    pack = Path(root) / "think"
    shutil.copytree(PACK, pack)
    edit = functools.partial(edit_json, pack)

    def motion_map(m):
        m["clips"].update({name: row[2] for name, row in clips.items()})
        m["events"]["session.thinking"]["pool"] = [{"clip": "think1_start"}]
    edit("presentation.json", lambda d: d.update(id="think"))
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in clips.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in clips.items()))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": "stand", "stance_end": "stand"} for n in clips}))
    return pack


class HandoverTest(SpatialCase):
    """The chooser's performs hand the body over: a chain's next clip, her local reaction, the end of a sit."""
    run_clock, performs, flush = ChooserTest.run_clock, ChooserTest.performs, ChooserTest.flush
    LOCAL = {"behavior_id": None, "origin": "local", "resting": False, "clip": "tap"}

    def setUp(self):
        super().setUp()
        self.stage, self.at = "normal", {}
        self.spatial.stage = lambda: self.stage
        self.registry.on_intent = self.spatial.motion_intent
        self.spatial.use_motion(MotionChooser(PACK))

    def local(self, phase, busy):
        self.spatial.motion_state({**self.LOCAL, "phase": phase, "busy": busy})

    CHAINS = {"perform": None, "perform/chain": None}

    def think(self, clips, capabilities=CHAINS, unsupported=()):
        """The think pack with clips, the renderer's capabilities (None: no report), and her session thinking, which
        the fake renderer answers rejected / unsupported for the types in unsupported; the perform of the chain's
        start."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        if capabilities is not None:
            self.spatial.set_capabilities("think", capabilities)
        self.spatial.use_motion(MotionChooser(think_pack(root, clips)))
        self.run_clock(1)
        self.unsupported = set(unsupported)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        self.unsupported = set()
        return self.performs()[-1]

    def state(self, behavior_id, clip, phase, busy=True):
        self.spatial.motion_state({"behavior_id": behavior_id, "origin": "agent", "phase": phase, "clip": clip,
                                   "resting": False, "busy": busy})

    def after(self, message):
        return self.performs()[self.performs().index(message) + 1:]

    def test_a_held_think_chain_is_renewed_released_with_request_end_and_its_completed_ends_the_request(self):
        start = self.think(HELD_THINK)
        self.assertEqual((start["clip"], start["exit"], start["ttl_s"]),
                         ({"id": "think1_start", "chain": ["think1_loop", "think1_end"], "hold": "think1_loop",
                           "release": "now"}, ["request_end"], spatial.LOOP_TTL))
        self.run_clock(25)
        [renewal] = self.after(start)
        self.assertEqual((renewal["clip"], renewal["replaces"]), (start["clip"], start["behavior_id"]))
        chain, chooser = renewal["behavior_id"], self.spatial.chooser
        self.state(chain, "think1_loop", "cycle_end")
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.cancels(), [(chain, "exit", "request_end")])
        self.assertEqual(self.after(renewal), [])  # the renderer plays the end clip itself
        self.state(chain, "think1_loop", "ended")
        self.state(chain, "think1_end", "started")
        self.receipt(chain, "completed")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertIsNone(chooser.requested)
        self.run_clock(1)
        self.assertEqual([m["clip"] for m in self.after(renewal)], [{"id": "relax_loop"}, {"id": "cheer"}])
        self.assertValid()

    def chains_again(self):
        """Whether her session's next thinking, after a done, goes out as a chain perform."""
        count = len(self.performs())
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(3)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(30)
        return any("chain" in m["clip"] for m in self.performs()[count:])

    def test_a_rejected_unsupported_of_the_last_character_s_perform_leaves_the_new_character_s_report(self):
        start = self.think(TIMED_THINK)
        self.unity.pop(start["behavior_id"])  # the old renderer answers it later
        self.spatial.cancel_all("character_switch")
        self.flush()
        self.spatial.set_capabilities("next", {**self.CHAINS, "observe": None})
        self.assertEqual(self.receipt(start["behavior_id"], "rejected", "unsupported"), (True, None))
        self.assertEqual(self.spatial.diag()["unsupported"], {})
        self.assertTrue(self.chains_again())

    def choose(self, clip, why, kind="pick", **fields):
        """The chooser's choice of clip, proposed at the next wake: a pick from the pool why names, else of kind with
        fields."""
        choice = {"clip": clip, "why": why, "t_s": self.spatial.chooser.t_s, "id": None, "kind": kind, "plan": None,
                  **({"pool": why} if kind == "pick" else {}), **fields}
        with self.spatial._lock:
            self.spatial._chosen.append((choice, None, "event", None, (self.spatial.trace_id(), None)))

    def test_a_late_state_of_a_chain_that_ended_moves_nothing(self):
        start = self.think(TIMED_THINK)
        old, chooser = start["behavior_id"], self.spatial.chooser
        self.run_clock(0.3)
        self.choose("think1_start", "session.thinking")
        self.run_clock(spatial.MOTION_WAKE)
        [again] = self.after(start)
        self.state(again["behavior_id"], "think1_start", "started")
        before = chooser.playhead()
        self.state(old, "think1_end", "started")
        self.state(old, "think1_start", "ended")
        self.assertEqual(chooser.playhead(), before)
        self.assertValid()

    def play_timed_think_to_its_end(self):
        """A timed think chain the renderer has played to its end clip, which it still plays; its perform."""
        start = self.think(TIMED_THINK)
        chain = start["behavior_id"]
        self.state(chain, "think1_start", "started")
        self.run_clock(0.3)
        self.state(chain, "think1_start", "ended")
        self.state(chain, "think1_loop", "started")
        self.run_clock(9.5)
        self.state(chain, "think1_loop", "ended")
        self.state(chain, "think1_end", "started")
        return start

    def test_the_latest_choice_that_waits_for_a_chain_s_end_goes_out_at_its_end(self):
        start = self.play_timed_think_to_its_end()
        self.run_clock(2)
        self.assertEqual(self.spatial.chooser.playhead()[0], "relax_loop")
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        self.assertEqual(self.spatial.chooser.playhead()[0], "wave")
        self.assertEqual(self.after(start), [])
        self.state(start["behavior_id"], "think1_end", "ended", busy=False)
        self.receipt(start["behavior_id"], "completed")
        [wave] = self.after(start)
        self.assertEqual((wave["clip"], wave["layer"]), ({"id": "wave"}, "base"))
        self.assertIn(wave["behavior_id"], self.spatial.active)
        self.assertValid()

    def sit_think(self):
        """The held think pack whose start sits her down onto its loop, one perform per clip as efw plays them, and her
        session thinking; the perform of the chain's start."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = think_pack(root, HELD_THINK)
        path = pack / "interaction" / "motion-metadata.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["clips"].update({"think1_start": {"stance_start": "stand", "stance_end": "sit"},
                             "think1_loop": {"stance_start": "sit", "stance_end": "sit"},
                             "think1_end": {"stance_start": "sit", "stance_end": "stand"}})
        path.write_text(json.dumps(doc), encoding="utf-8")
        self.spatial.use_motion(MotionChooser(pack))
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        return self.performs()[-1]

    def thinks_after(self, message):
        return [m["clip"]["id"] for m in self.after(message) if m["clip"]["id"].startswith("think1_")]

    def test_a_sitting_loop_the_renderer_cancels_sits_her_down_again_from_its_chain_s_start(self):
        self.sit_think()
        self.run_clock(2)
        loop = self.performs()[-1]
        self.assertEqual(loop["clip"], {"id": "think1_loop"})
        self.assertEqual(self.spatial.chooser.posture, "sit")
        self.receipt(loop["behavior_id"], "cancelled", "replaced")  # a give-way walk stood her up
        self.run_clock(12)
        self.assertEqual(self.thinks_after(loop)[:1], ["think1_start"])
        self.assertValid()

    def test_an_interrupted_request_that_stops_is_over_and_what_it_left_pending_goes_on(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        chooser = MotionChooser(think_pack(root, HELD_THINK))
        for _ in range(60):
            chooser.tick()
        chooser.send({"kind": "event", "key": "session.thinking"})
        for _ in range(30):
            chooser.tick()
        self.assertEqual(chooser.requested.start, "think1_start")
        chooser.interrupt("think1_loop", 0.5)  # a clip of the request: nothing changes
        self.assertEqual(chooser.requested.start, "think1_start")
        chooser.send({"kind": "event", "key": "user.greet"})
        self.assertTrue(chooser.requested.stopping)
        chooser.interrupt("base_loop", 0.0)
        self.assertEqual((chooser.requested, chooser.pending), (None, ("event", "user.greet")))
        choices = [c for _ in range(130) for c in chooser.tick()]
        self.assertIn("wave", [c["clip"] for c in choices])

    def greeting(self):
        """Her greeting, a chosen one-shot on her base layer, as it starts to play; its perform."""
        self.run_clock(1)
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        wave = self.performs()[-1]
        self.assertEqual(wave["clip"], {"id": "wave"})
        self.assertTrue(self.spatial.performing())
        return wave

    def test_no_proposal_of_priority_1_cuts_her_chosen_one_shot(self):
        wave = self.greeting()
        walk = spatial._spec("short_walk", STEP, "user", "focus_change", 1, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (False, "busy"))  # it waits for the greeting to play out
        self.assertIn(wave["behavior_id"], self.spatial.active)
        self.assertEqual(self.spatial.offer(perform(self.generation)), (True, None))
        self.flush()
        self.assertEqual(self.sent[-1]["behavior_id"], wave["behavior_id"])  # it waits for the greeting to play out
        self.assertNotIn(wave["behavior_id"], [c[0] for c in self.cancels()])
        self.step(self.spatial.chooser.pack.lengths["wave"] + spatial.POLL)
        action = self.sent[-1]
        self.assertEqual((action["type"], action["action"]["id"], "start" in action), ("perform", "dialog_single_wave1", False))
        self.assertValid()

    def test_a_reply_perform_waits_for_her_walk_and_goes_out_once_it_is_over(self):
        written = traced(self.spatial)
        walk = spatial._spec("short_walk", STEP, "user", "focus_change", 0, ("full_body",),
                             ("user_typing", "user_drag", "speech_start"), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        walk = self.sent[-1]
        self.assertEqual(self.spatial.offer(perform(self.generation)), (True, None))
        self.flush()
        for _ in range(3):
            self.step(1)
        self.assertEqual(self.sent[-1]["behavior_id"], walk["behavior_id"])
        self.assertIn(walk["behavior_id"], self.spatial.active)
        self.assertNotIn(walk["behavior_id"], [c[0] for c in self.cancels()])
        self.assertTrue(self.spatial.performing())  # the Director proposes nothing over it meanwhile
        self.receipt(walk["behavior_id"], "completed")  # she arrived
        self.step(1)
        action = self.sent[-1]
        self.assertEqual((action["type"], action["action"]["id"], action["replaces"]),
                         ("perform", "dialog_single_wave1", None))
        self.assertEqual([e for e in written if e["kind"].startswith("behavior.refused")], [])  # it waited, unrefused
        self.assertValid()

    def walking(self):
        """Her walk as it runs; its message."""
        walk = spatial._spec("short_walk", STEP, "user", "focus_change", 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        return self.sent[-1]

    def test_a_deferred_perform_ends_expired_at_the_end_of_its_own_lifetime_or_with_everything_cancelled(self):
        for end in ("walked_past_it", "cancel_all"):
            with self.subTest(end=end):
                self.setUp()
                walk = self.walking()
                heard, action = [], perform(self.generation)
                action["expires_at_ms"] = int((self.now + 2.0) * 1000)
                action["receipt"] = lambda phase, reason: heard.append((phase, reason))
                self.assertEqual(self.spatial.offer(action), (True, None))
                if end == "cancel_all":
                    self.spatial.cancel_all("hidden")
                    self.flush()
                else:
                    self.step(3)
                    self.receipt(walk["behavior_id"], "completed")
                for _ in range(3):
                    self.step(1)
                self.assertEqual(heard, [("rejected", "expired")])
                self.assertNotIn(action["behavior_id"], [m["behavior_id"] for m in self.sent])

    def test_a_deferred_perform_of_an_older_turn_ends_stale_at_the_next_poll_while_her_walk_runs_on(self):
        for moved in (True, False):
            with self.subTest(moved=moved):
                self.setUp()
                walk = self.walking()
                heard, action = [], {**perform(self.generation), "asked": True}
                action["receipt"] = lambda phase, reason: heard.append((phase, reason))
                self.assertEqual(self.spatial.offer(action), (True, None))
                if moved:
                    self.generation += 1
                self.step(1)
                self.assertIn(walk["behavior_id"], self.spatial.active)
                self.assertEqual(heard, [("rejected", "stale")] if moved else [])
                self.assertEqual(bool(self.spatial._deferred), not moved)

    def test_a_deferred_perform_whose_path_no_longer_fits_where_her_walk_ended_is_rejected(self):
        for fits in (False, True):
            with self.subTest(fits=fits):
                self.setUp()
                walk = self.walking()
                heard, action, where = [], perform(self.generation), [True]
                action["receipt"] = lambda phase, reason: heard.append((phase, reason))
                action["fits"] = lambda: where[0]
                self.assertEqual(self.spatial.offer(action), (True, None))
                where[0] = fits  # her walk took her elsewhere on the stage
                self.receipt(walk["behavior_id"], "completed")
                self.step(1)
                self.assertEqual([h for h in heard if h[0] == "rejected"], [] if fits else [("rejected", "stage")])
                self.assertEqual(action["behavior_id"] in [m["behavior_id"] for m in self.sent], fits)

    def test_a_perform_counts_its_length_from_the_running_receipt_else_the_watchdog(self):
        action = perform(self.generation)
        action["expires_at_ms"] = int((self.now + 2.0 + spatial.ONE_SHOT_WAIT) * 1000)
        self.assertEqual(self.spatial.offer(action), (True, None))
        self.now += 3.0  # the renderer starts it late, as once a generated motion's files came, and never completes it
        self.flush()
        self.step(1.9 + spatial.POLL)
        self.assertIn(action["behavior_id"], self.spatial.active)
        self.step(0.2)
        self.assertNotIn(action["behavior_id"], self.spatial.active)
        self.assertIn((action["behavior_id"], "expired", None), self.cancels())
        self.setUp()
        action = perform(self.generation)
        action["expires_at_ms"] = int((self.now + 2.0 + spatial.ONE_SHOT_WAIT) * 1000)
        self.spatial.offer(action)  # no receipt at all: only the watchdog ends it
        self.now += 2.0 + spatial.ONE_SHOT_WAIT - 0.1
        self.spatial.poll()
        self.assertIn(action["behavior_id"], self.spatial.active)
        self.now += 0.2
        self.spatial.poll()
        self.assertNotIn(action["behavior_id"], self.spatial.active)

    def test_the_fullscreen_give_way_leaves_her_chosen_performs_to_the_renderer_s_walk_until_it_is_over(self):
        start = self.think(HELD_THINK)
        chain = start["behavior_id"]
        self.run_clock(2)
        self.step(0, fullscreen=True)
        self.assertEqual(self.cancels(), [])
        self.spatial.body_report({**BODY, "holder": "give_way", "blocks": ["body_locked:give_way"]})  # its walk starts
        self.receipt(chain, "cancelled", "replaced")  # and takes the base layer from her chain
        self.assertNotIn(chain, self.spatial.active)
        count = len(self.performs())
        for _ in range(30):
            self.step(0)
            self.run_clock(1)
        during = [m for m in self.performs()[count:] if m["layer"] == "base"]
        self.assertEqual({m["clip"]["id"] for m in during} - {"base_loop"}, set())
        self.assertEqual(self.spatial.diag()["refused"], {})  # the chooser chose nothing to refuse meanwhile
        self.assertEqual(self.spatial.chooser.pending[:2], ("held", "think1_start"))  # her session still thinks
        self.step(0, fullscreen=False)
        self.spatial.body_report({**BODY, "rev": 2})  # the renderer's give-way ends after the fullscreen app does
        self.run_clock(spatial.GIVE_WAY_CLEAR + 2 * spatial.POLL)  # its give_way holder keeps gives_way on that long after, seen at a poll
        again = self.performs()[-1]  # from its start, not into its loop
        self.assertEqual((again["clip"]["id"], again["clip"].get("hold"), again["layer"]),
                         ("think1_start", "think1_loop", "base"))
        self.assertIn(again["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_a_request_s_loop_her_local_reaction_cut_starts_again_from_its_start_once_the_reaction_ends(self):
        start = self.think(HELD_THINK, capabilities={"perform": None})
        self.state(start["behavior_id"], "think1_start", "started")
        self.run_clock(1.5)
        loop = self.performs()[-1]
        self.assertEqual(loop["clip"]["id"], "think1_loop")
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        count = len(self.performs())
        self.run_clock(3)
        self.local("ended", False)
        self.run_clock(0.5)
        again = [m["clip"]["id"] for m in self.performs()[count:] if m["clip"]["id"].startswith("think1_")]
        self.assertEqual(again[:1], ["think1_start"])
        self.assertValid()

    def test_a_body_state_without_her_local_reaction_ends_its_hold_on_the_chosen_performs(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.spatial.body_report({**BODY, "rev": 1, "holder": "local", "blocks": ["local_holds"]})
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        self.sent.clear()
        self.run_clock(1)
        self.spatial.body_report({**BODY, "rev": 2})  # her reaction's last motion_state got lost
        self.flush()
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertIn({"id": "wave"}, [m["clip"] for m in self.performs()])
        self.assertNotIn("local", self.spatial.diag()["refused"])
        self.assertValid()

    def test_a_package_update_without_a_step_of_the_chain_she_plays_hands_the_base_layer_to_the_new_chooser(self):
        start = self.think(HELD_THINK)
        chain = start["behavior_id"]
        self.run_clock(2)
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.reload_motion(MotionChooser(think_pack(root)))  # no think1_end
        self.run_clock(2)
        after = self.after(start)
        self.assertTrue(after)
        self.assertEqual(after[0]["replaces"], chain)
        self.assertNotIn("chain", after[0]["clip"])
        self.assertNotIn(chain, self.spatial.active)
        self.assertValid()

    def test_a_choice_the_renderer_rejected_busy_is_not_proposed_again_while_it_waits(self):
        self.run_clock(1)
        self.busy = {"wave"}
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        waves = [m for m in self.performs() if m["clip"] == {"id": "wave"}]
        self.assertEqual(len(waves), 1)
        self.assertEqual(self.spatial.diag()["refused"], {})
        self.assertValid()

    def test_a_lost_release_of_her_local_reaction_ends_after_busy_for_a_report_or_a_cancel_all(self):
        self.spatial.set_capabilities("demo", {"perform": None})
        self.run_clock(1)
        [loop] = self.performs()
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        self.sent.clear()
        self.run_clock(10)
        self.local("ended", True)  # a step of the chain that still holds her; its last step's state gets lost
        self.run_clock(spatial.BUSY_FOR - 0.5)
        self.assertEqual(self.performs(), [])
        self.run_clock(5)
        self.assertTrue(self.performs())
        self.assertValid()
        for reset in (lambda: self.spatial.set_capabilities("demo", {"perform": None}),
                      lambda: self.spatial.cancel_all("character_switch")):
            self.local("started", True)
            reset()
            self.sent.clear()
            self.choose("wave", "user.greet")
            self.run_clock(spatial.MOTION_WAKE)
            self.assertTrue(self.performs())

    def test_an_hour_of_fullscreen_with_a_held_think_request_proposes_nothing_and_it_starts_again_after(self):
        self.think(HELD_THINK)
        chooser = self.spatial.chooser
        self.run_clock(2)
        self.step(0, fullscreen=True)
        self.spatial.body_report({**BODY, "holder": "give_way", "blocks": ["body_locked:give_way"]})
        self.run_clock(5)
        refused, count = dict(self.spatial.diag()["refused"]), len(self.performs())
        for _ in range(60):
            self.step(60)
            self.spatial.motion_step()
            self.flush()
        self.assertEqual(self.spatial.diag()["refused"], refused)
        self.assertEqual(self.performs()[count:], [])  # not even her rest loop: the give-way locks her body
        self.assertEqual(chooser.pending[:2], ("held", "think1_start"))
        count = len(self.performs())
        self.step(0, fullscreen=False)
        self.spatial.body_report({**BODY, "rev": 2})  # the renderer's give-way ends after the fullscreen app does
        self.run_clock(spatial.GIVE_WAY_CLEAR + 2 * spatial.POLL)  # its give_way holder keeps gives_way on that long after, seen at a poll
        # her rest loop may come back first; her request's loop goes on from its start, not cut in
        start = next(m for m in self.performs()[count:] if m["clip"]["id"] != "base_loop")
        self.assertEqual((start["clip"]["id"], start["layer"]), ("think1_start", "base"))
        self.assertIn(start["behavior_id"], self.spatial.active)
        self.assertValid()


class BodyHolderTest(SpatialCase):
    """The renderer's body_state against the chooser's performs and the proposals refused busy."""
    PLACES = {"floor_seat": True, "window_tops": [], "edges": [], "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}
    run_clock, performs, choose = HandoverTest.run_clock, HandoverTest.performs, HandoverTest.choose
    flush = HandoverTest.flush

    def setUp(self):
        super().setUp()
        self.stage, self.at = "normal", {}
        self.spatial.stage = lambda: self.stage
        self.spatial.use_motion(MotionChooser(PACK))

    def body(self, holder, blocks=()):
        self.rev = getattr(self, "rev", 0) + 1
        self.spatial.body_state.update({"rev": self.rev, "at_ms": int(self.now * 1000), "holder": holder,
                                        "blocks": list(blocks), "places": self.PLACES})

    def test_while_the_user_drags_her_the_chooser_sends_nothing_on_her_body(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.body("drag", ["dragging"])
        self.receipt(loop["behavior_id"], "cancelled", "user_drag")
        self.sent.clear()
        self.run_clock(5)
        self.assertEqual(self.performs(), [])
        self.body(None)
        self.run_clock(spatial.HOLD_RETRY + spatial.MOTION_WAKE)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}])
        self.assertValid()

    def test_while_the_renderer_s_give_way_locks_her_body_nothing_that_needs_it_goes_out(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.body("give_way", ["body_locked:give_way"])
        self.receipt(loop["behavior_id"], "cancelled")
        self.sent.clear()
        self.assertEqual(self.spatial.offer(perform(self.generation)), (False, "give_way"))
        walk = spatial._spec("short_walk", STEP, "tick", None, 0, ("full_body",), (), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (False, "give_way"))
        self.choose("wave", "user.greet")
        self.run_clock(5)
        self.assertEqual(self.performs(), [])  # neither her pick nor her loop held again
        self.body(None)
        self.run_clock(spatial.HOLD_RETRY + spatial.MOTION_WAKE)
        self.assertTrue(self.performs())
        self.assertValid()

    def test_the_chooser_frames_as_the_renderer_s_framing_fixed_block_says(self):
        chooser = self.spatial.chooser
        self.spatial.set_switches({**SWITCHES, "bust_framing": True})
        self.assertEqual(chooser.framing, "full")  # no body_state: the renderer has fixed no framing
        self.spatial.body_report({**BODY, "blocks": ["framing_fixed"]})
        self.assertEqual(chooser.framing, "bust")
        self.spatial.body_report({**BODY, "rev": 2})
        self.assertEqual(chooser.framing, "full")

    def test_her_in_place_turn_leaves_the_chooser_s_picks_going_out(self):
        self.run_clock(1)
        self.body("turn")
        self.sent.clear()
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertIn({"id": "wave"}, [m["clip"] for m in self.performs()])
        self.assertNotIn("local", self.spatial.diag()["refused"])
        self.assertValid()


def blank(x):
    """x but its trace ids and its triggers' events."""
    if isinstance(x, list):
        return [blank(v) for v in x]
    if isinstance(x, dict):
        return {k: {"source": v["source"]} if k == "trigger" else blank(v) for k, v in x.items() if k != "trace_id"}
    return x


class ExitingSitTest(SpatialCase):
    """A floor sit past its time holds her body while the renderer stands her up: until its terminal receipt, or
    EXIT_WAIT without one."""

    def exiting(self, within=False):
        """A floor sit past its time that the renderer still stands her up from, with a perform within it when within;
        the sit's message."""
        sit = spatial._spec("sit", None, "tick", "routine:tea", 0, director.POSTURE, ("user_drag",), 0.3, 5.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))
        self.flush()
        sit = self.sent[-1]
        if within:
            perform = spatial._spec("perform", None, "tick", "idle.t1", 0, ("full_body",), (), 0.5, 60.0)
            perform.update(clip={"id": "nod"}, layer="base", within=sit["behavior_id"])
            self.assertEqual(self.spatial.offer(perform), (True, None))
            self.flush()
        self.unity.pop(sit["behavior_id"])  # its terminal receipt comes once she stands
        self.step(6)
        self.assertNotIn(sit["behavior_id"], [b["behavior_id"] for b in self.spatial.running()])
        self.assertIn(sit["behavior_id"], self.spatial.active)
        return sit

    def test_an_exiting_sit_without_a_terminal_receipt_ends_after_exit_wait(self):
        sit = self.exiting()
        walk = spatial._spec("short_walk", STEP, "user", "test", 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.step(spatial.EXIT_WAIT - 1.5)
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual(self.spatial.offer(walk), (False, "busy"))
        self.step(1.5)
        self.assertNotIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        self.assertEqual(self.receipt(sit["behavior_id"], "expired"), (True, None))  # its late receipt still counts


BODY = {"rev": 1, "at_ms": 1, "holder": None, "blocks": [], "places": {
    "floor_seat": False, "window_tops": [], "edges": [], "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 0, "free_right": 0}}}


def look_pack(root):
    """local_pack with a look pool on each of her sides: look.left the held look chain, look.right a nod."""
    pack = local_pack(root)
    path = pack / "animation" / "intent-motion-map.json"
    doc = json.loads(path.read_text(encoding="utf-8"))
    doc["events"]["look.right"] = {"pool": [{"clip": "nod"}], "interrupt": "user"}
    path.write_text(json.dumps(doc), encoding="utf-8")
    return pack


class PanelLookTest(SpatialCase):
    """A panel the user opens beside her: agentd turns the screen side into her own by her facing and asks the chooser for
    one look of that side, which admit lets run or refuses as any of the chooser's picks; motion.panel says why none was
    asked for."""
    run_clock, performs = ChooserTest.run_clock, ChooserTest.performs

    def setUp(self):
        super().setUp()
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.spatial.stage = lambda: "normal"
        self.written = traced(self.spatial)
        self.spatial.use_motion(MotionChooser(look_pack(self.root)))
        self.spatial._enter = False
        self.run_clock(1)

    def facing(self, yaw):
        state = dict(BODY)
        if yaw is not None:
            state["facing_yaw"] = yaw
        self.spatial.body_report(state)

    def looks(self):
        return [m["trigger"]["event"] for m in self.performs() if m["trigger"]["event"] in ("look.left", "look.right")]

    def panels(self):
        return [(e["attrs"]["look"], e["attrs"]["why"]) for e in self.written if e["kind"] == "motion.panel"]

    def test_an_opened_panel_draws_one_look_of_her_own_side_for_either_facing(self):
        self.facing(0)
        self.spatial.panel("comm", True, "right")
        self.flush()
        self.assertEqual(self.looks(), ["look.left"], "facing the camera, screen right is her left")
        self.run_clock(10)
        self.facing(180)
        self.spatial.panel("comm", True, "right")
        self.flush()
        self.assertEqual(self.looks(), ["look.left", "look.right"], "turned away, screen right is her right")
        self.run_clock(10)
        self.spatial.panel("comm", False, "right")
        self.run_clock(1)
        self.assertEqual(self.looks(), ["look.left", "look.right"], "a close draws none")
        self.assertEqual(self.panels(), [("look.left", None), ("look.right", None), (None, "closed")])
        panel = next(e for e in self.written if e["kind"] == "motion.panel")
        self.assertEqual({k: panel["attrs"][k] for k in ("panel", "open", "side", "facing_yaw")},
                         {"panel": "comm", "open": True, "side": "right", "facing_yaw": 0})
        self.assertValid()


class TypingGlanceTest(SpatialCase):
    """The user starts typing: one glance of her eyes and head at the window the user types in."""

    def test_a_glance_while_she_is_shown_and_none_while_she_is_hidden(self):
        for visible in (True, False):
            with self.subTest(visible=visible):
                self.setUp()
                self.s.update(window_id=101)
                self.spatial.avatar_visible = lambda: visible
                self.spatial.user_typing()
                self.flush()
                self.assertEqual(self.shape(), [("observe", window(101), ("user", "typing"), None)] if visible else [])


if __name__ == "__main__":
    unittest.main()
