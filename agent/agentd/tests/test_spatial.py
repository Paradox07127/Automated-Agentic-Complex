"""Spatial behavior on the agentd side: behavior events, behavior switches and execution receipts."""
import http.client
import json
from pathlib import Path
import random
import shutil
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

import support
from fake_body import Body

import c1  # noqa: E402
import c1_files  # noqa: E402
from character_library import PackageError  # noqa: E402
from character.routine import ACTS, FILLER_ACT, Routine  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra import schema  # noqa: E402
from motion import catalog  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from motion.edits import MotionEdits  # noqa: E402
from motion.performer import _perform_spec  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from support import EVENTS, HOOK, UI  # noqa: E402
from test_motion_chooser import acting_pack, add_clips, edit, prefs_pack  # noqa: E402

T0 = 1760900000.0
COMPLETED_BY = ("speech_end", "session_state", "focus_change")  # these exits complete; the rest cancel
BODY = {"rev": 1, "at_ms": 1, "holder": None, "user_dances": False, "blocks": [], "places": {  # her body free, every place within reach
    "floor_seat": True, "window_tops": [{"window_id": 101, "generation": 1, "sit": True, "why": None}],
    "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}}
MOTION = {"id": "gm-0123456789abcdef", "package": "demo@1.0.0", "length_s": 4.0, "travels": True}
SWITCHES = {"stay_in_place": False, "sit_window_top": True, "lean_on_edges": True}


def situation(**over):
    return {"sensed": True, "fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
            "typing": False, "session": None, "state": "idle", "needs_user": False, "related": [], "window_id": 101,
            "activity": "other", "failed": False,
            **over}


class Prefer:
    """A scripted RNG: choice() takes the first of `order` among the options, else the first option;
    uniform() returns the point `fraction` of the way from a to b and random() returns `fraction`."""

    def __init__(self, *order, fraction=0.5):
        self.order, self.fraction = list(order), fraction

    def choice(self, options):
        for wanted in self.order:
            for option in options:
                if option == wanted:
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
        self.wanted = None
        self._start(name, act._replace(duration=(act.duration[1],) * 2), now)
        return name, act, act.duration[1]


class SpatialCase(unittest.TestCase):
    """Drives a Spatial with an injected clock and RNG; a fake renderer answers each behavior with prepared and
    running, cancels what a newer one replaces or a behavior_cancel names, and expires what runs out. Once she wears a
    package, its clips play as long as they are and it tells each one's start and end."""

    def setUp(self):
        self.now, self.s, self.generation = T0, situation(), 3
        self.registry = Registry(epoch=7)
        self.rng = random.Random(1)
        self.routine = Quiet()
        self.spatial = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: self.generation, 7,
                               clock=lambda: self.now, rng=self.rng,
                               routine=self.routine)
        self.spatial.body_report(BODY)
        self.log, self.seen, self.unity, self.sent = [], 0, {}, []
        # types (or "type@target kind") or perform clips the fake renderer answers with rejected / unsupported
        self.unsupported = set()
        self.sits_off = False  # it answers each sit with rejected / switch_off: the user turned her seat motions off
        self.figure = None

    def connect(self, character, capabilities):
        """A renderer connects: its capabilities, then its first body_state."""
        self.spatial.set_capabilities(character, capabilities)
        self.spatial.body_report(BODY)

    def wear(self, chooser):
        self.spatial.use_motion(chooser)
        self.figure = Body(chooser.pack, self.shown, self.now)

    def shown(self, behavior_id, phase, clip):
        """The figure's word on a behavior's clip."""
        self.now = self.figure.now
        message = self.unity.get(behavior_id)
        if message is not None and "ran" not in message and phase == "started":
            message["ran"] = True
            self.receipt(behavior_id, "running")
        if phase != "over":
            self.spatial.motion_state({"behavior_id": behavior_id, "origin": "agent", "phase": phase, "clip": clip,
                                       "resting": False, "busy": True})
        elif message is not None:
            self.receipt(behavior_id, "completed")
        self.flush()

    def run_clock(self, seconds):
        """Her motions over `seconds`: a step whenever Spatial is woken or due, the figure's clips in between."""
        end = self.now + seconds
        while True:
            self.spatial._motion_wake.clear()
            due = self.spatial.motion_step()
            self.flush()
            if self.spatial._motion_wake.is_set():
                continue
            if self.now >= end - 1e-9:
                return
            at = min(end, self.figure.next_at(), end if due is None else max(due, self.now + 0.01))
            self.figure.run(at)
            self.now = max(self.now, at)

    def performs(self):
        return [m for m in self.sent if m["type"] == "perform"]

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
                if old is not None and old["priority"] > message["priority"]:
                    self.receipt(message["behavior_id"], "rejected", "busy")
                    continue
                on = message["target"] and f"{message['type']}@{message['target']['kind']}"
                if message["type"] in self.unsupported or on in self.unsupported \
                        or (message.get("clip") or {}).get("id") in self.unsupported:
                    self.receipt(message["behavior_id"], "rejected", "unsupported")
                    continue
                if message["type"] == "sit" and self.sits_off:
                    self.receipt(message["behavior_id"], "rejected", "switch_off")
                    continue
                renewal = old is not None and (old["type"], old["target"]) == (message["type"], message["target"])
                if old is not None:
                    self.receipt(message["replaces"], "cancelled")
                self.unity[message["behavior_id"]] = message
                if self.figure is not None and self.wears(message, old):
                    continue
                if not renewal:  # a renewal has no entry motion
                    self.receipt(message["behavior_id"], "prepared")
                if (message["target"] or {}).get("kind") == "session" and message["target"]["window_id"] is None:
                    self.receipt(message["behavior_id"], "blocked", "target_gone")  # nowhere to look
                else:
                    self.receipt(message["behavior_id"], "running")
            elif message["event"] == "behavior_cancel" and message.get("condition") == "request_end":
                if self.figure is not None:  # a released chain plays on to its end
                    self.figure.now = self.now
                    self.figure.release(message["behavior_id"], self.unity[message["behavior_id"]]["clip"].get("release") == "now")
            elif message["event"] == "behavior_cancel" and message["behavior_id"] in self.unity:
                if self.figure is not None:
                    self.undresses(message["behavior_id"])
                done = message["reason"] == "exit" and message["condition"] in COMPLETED_BY
                self.receipt(message["behavior_id"], "completed" if done else "cancelled")

    def wears(self, message, old):
        """Whether the figure plays message, whose clips' starts then say it runs."""
        if message["type"] == "sit":
            use = self.figure.pack.seat_use
            self.figure.hold(use["enter"], use["loop"])
        if message["type"] != "perform" or "clip" not in message:
            return False
        clip = message["clip"]
        if old is not None and (old["type"], old.get("clip"), old.get("loop")) == ("perform", clip, message.get("loop")):
            self.figure.renew(old["behavior_id"], message["behavior_id"])
            message["ran"] = True
            self.receipt(message["behavior_id"], "running")
            return True
        self.receipt(message["behavior_id"], "prepared")
        self.figure.now = self.now
        self.figure.play(message["behavior_id"], [clip["id"], *clip.get("chain", [])], message["layer"], clip.get("hold"),
                         clip.get("hold_s"), message.get("start", "now"), bool(message.get("loop")))
        return True

    def undresses(self, behavior_id):
        self.figure.now = self.now
        if self.unity[behavior_id]["type"] == "sit":
            use = self.figure.pack.seat_use
            self.figure.hold(*([use["exit"]] if use.get("exit") else []), self.figure.pack.normal)
        self.figure.stop(behavior_id)

    def receipt(self, behavior_id, phase, reason=None):
        own = next((m["turn_generation"] for m in self.sent if m["behavior_id"] == behavior_id), self.generation)
        body = {"behavior_id": behavior_id, "phase": phase, "reason": reason, "at_ms": int(self.now * 1000),
                "turn_generation": own}
        self.log.append({"event": "receipt", **body})
        if phase in c1.ENDED:
            self.unity.pop(behavior_id, None)
        answer = self.spatial.receipt(body)
        self.flush()  # a blocked receipt retargets at once
        return answer

    def step(self, seconds=1.0, **over):
        after = self.now + seconds
        if self.figure is not None:
            self.figure.run(after)
        self.now = after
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
        self.assertEqual(c1_files.check_file(self.log), [])


class SwitchTest(SpatialCase):
    def ticks(self, switches):
        self.setUp()
        self.use(random.Random(0))
        self.spatial.director.routine = Routine(rng=random.Random(0))  # her real one
        self.spatial.set_switches(switches)
        for _ in range(300):
            self.step(ROUND)
        self.assertValid()
        return self.sent

    def test_each_switch_rules_out_its_types(self):
        allowed = self.ticks(SWITCHES)
        for switch, banned in (("stay_in_place", lambda m: m["type"] == "short_walk"),
                               ("sit_window_top", lambda m: m["type"] == "sit" and m["target"])):
            with self.subTest(switch):
                self.assertTrue([m for m in allowed if banned(m)])
                sent = self.ticks({**SWITCHES, switch: not SWITCHES[switch]})
                self.assertGreater(len(sent), 100)
                self.assertFalse([m for m in sent if banned(m)])

    def test_a_character_switch_cancels_every_running_behavior(self):
        self.use(Prefer("left"))
        self.do("window_top")
        self.step(user_speaking=True)  # listen runs beside the seat: no shared channel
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


class ReceiptTest(SpatialCase):
    def test_a_character_without_a_seat_is_not_asked_to_sit(self):
        stage = {"kind": "stage", "side": "left"}
        for table, sits, walks in ({"sit": False, "short_walk@stage": True}, False, True), ({"sit": True}, True, False), ({}, True, False):
            self.connect("aster", table)
            self.assertEqual((self.spatial.unsupported("sit", None), self.spatial.unsupported("short_walk", stage)), (not sits, not walks), table)

    def test_a_behavior_no_renderer_answered_goes_to_the_one_that_connects(self):
        self.flush = lambda: None  # no renderer yet, or it died: what goes out reaches none
        self.do("walk")
        [walk] = self.spatial.active
        self.step(30)
        self.assertIn(walk, self.spatial.active)  # its lifetime is minutes
        self.connect("aster", {"short_walk": True})  # a renderer connects
        told = [m for m in self.registry.intents_since(self.seen) if "event" in m]
        self.assertEqual([(m["event"], [b["behavior_id"] for b in m.get("behaviors", [m])]) for m in told], [("behavior", [walk]), ("snapshot", [walk])])
        self.assertEqual(self.receipt(walk, "running"), (True, None))

    def test_what_replaces_a_blocked_activity_plays_on(self):
        for seed in range(6):
            with self.subTest(seed=seed):
                self.setUp()
                self.use(random.Random(seed))
                self.spatial.director.routine = Routine(rng=self.rng)  # her real one
                self.step()
                [first] = self.sent
                self.receipt(first["behavior_id"], "blocked", "target_gone")
                self.assertLessEqual(len(self.sent), 2)
                self.step()
                self.step()
                self.assertEqual(len(self.sent), 2)
                self.assertEqual([i for i, _, _ in self.cancels()], [])

    def test_a_motion_ends_with_its_receipt_however_late_and_without_one_when_it_expires(self):
        self.step()
        self.assertEqual(self.spatial.offer(perform(self.generation)), (True, None))
        self.flush()
        [act] = self.ids()
        self.step(10)  # its 2 seconds are long over
        self.assertEqual((self.cancels(), act in self.spatial.active), ([], True))
        self.now += 60
        self.spatial.poll()
        self.assertNotIn(act, self.spatial.active)

    def test_a_floor_seat_whose_end_the_renderer_never_tells_frees_her_body(self):
        self.do("quiet_sit")
        [seat] = self.spatial.active.values()
        self.unity.clear()
        self.now = seat["behavior"]["expires_at_ms"] / 1000
        self.spatial.poll()
        self.assertTrue(seat["exiting"])  # she is still getting up
        self.now += spatial.EXIT_WAIT
        self.spatial.poll()
        self.assertEqual(self.spatial.active, {})


def perform(generation):
    """A Performer's game action as it hands it to Spatial.offer."""
    return {"behavior_id": "b-ga-0123456789abcdef", "type": "perform", "target": None,
            "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": generation, "priority": 1, "expires_at_ms": int((T0 + 60) * 1000),
            "channels": ["full_body"], "exit": [], "trace_id": "trace-1",
            "action": {"id": "dialog_single_wave1", "length_s": 2.0}}


class OwnWalkTest(SpatialCase):
    def move(self):
        return {**{k: v for k, v in perform(self.generation).items() if k != "action"}, "type": "short_walk",
                "target": {"kind": "stage", "across": -0.6}, "behavior_id": "b-mv-0123456789abcdef"}

    def test_an_act_of_a_line_nobody_asked_for_waits_for_the_end_of_her_own_walk(self):
        move = self.move()
        for act in (perform(self.generation), move):
            with self.subTest(act["type"]):
                self.setUp()
                self.connect("demo", {"short_walk@stage": True})
                self.do("walk")
                moves = lambda: [m["behavior_id"] for m in self.sent if m["type"] in ("short_walk", "perform")]  # noqa: E731
                [walk] = moves()
                self.s.update(speaking=True, line_id="l-1")
                self.assertEqual((self.spatial.holds_posture(), self.spatial.offer(act)), (False, (True, None)))
                self.step()
                self.assertEqual((moves(), self.cancels()), ([walk], []))
                self.receipt(walk, "completed")
                self.assertEqual(moves(), [walk, act["behavior_id"]])
        self.setUp()
        self.connect("demo", {"short_walk@stage": True})
        self.s.update(speaking=True, line_id="l-1")
        self.assertEqual([self.spatial.offer(act) for act in (move, perform(self.generation))], [(True, None)] * 2)
        self.flush()
        self.assertEqual(self.ids(), [move["behavior_id"]], "a motion of the same line plays when she gets there")

    def test_a_motion_that_needs_room_is_measured_where_she_arrived(self):
        """The renderer tells the end of a walk before the place she stands in."""
        self.connect("demo", {"short_walk@stage": True})
        arrived = []
        act = {**perform(self.generation), "fits": lambda: bool(arrived)}
        self.assertEqual([self.spatial.offer(offer) for offer in (self.move(), act)], [(True, None)] * 2)
        self.flush()
        self.spatial.body_report({**BODY, "rev": 2, "holder": "walk"})
        self.receipt(self.move()["behavior_id"], "completed")
        self.step()
        self.assertEqual(self.ids(), [self.move()["behavior_id"]])
        arrived.append(True)
        self.spatial.body_report({**BODY, "rev": 3})
        self.flush()
        self.assertEqual(self.ids(), [self.move()["behavior_id"], act["behavior_id"]])

    def test_a_walk_refused_as_busy_may_go_out_once_the_user_s_play_did_not_come(self):
        for wait in (spatial.PLAY_START - 1, spatial.PLAY_START + 1):
            with self.subTest(wait):
                self.setUp()
                self.connect("demo", {"short_walk@stage": True})
                self.spatial.offer(self.move())
                self.spatial.receipt({"behavior_id": self.move()["behavior_id"], "phase": "rejected", "reason": "busy",
                                      "at_ms": int(self.now * 1000), "turn_generation": self.generation})
                self.spatial.user_play(True)
                self.now += wait
                self.spatial.user_play(False)
                self.assertEqual(self.spatial.offer({**self.move(), "behavior_id": "b-mv-2"}), (True, None))

    def test_a_behavior_goes_out_under_the_turn_that_asked_for_it(self):
        self.connect("demo", {"short_walk@stage": True})
        admit = self.spatial.admit

        def and_the_next_turn_begins(*args):
            answer = admit(*args)
            self.generation += 1
            return answer
        move = self.move()
        with mock.patch.object(self.spatial, "admit", and_the_next_turn_begins):
            self.spatial.submit(move, self.s, self.now)
        self.flush()
        self.assertEqual([m["turn_generation"] for m in self.sent], [move["turn_generation"]])

    def test_what_a_renderer_can_no_longer_do_is_not_in_the_snapshot_it_gets(self):
        self.connect("demo", {"short_walk@stage": True})
        with mock.patch.object(self, "flush"):  # nothing reaches the renderer yet
            self.spatial.offer(self.move())
            self.spatial.set_capabilities("demo", {"short_walk@stage": False})
            self.connect("demo", {"short_walk@stage": True})
            move = {**self.move(), "behavior_id": "b-mv-2"}
            self.assertEqual(self.spatial.offer(move), (True, None))
            self.now = move["expires_at_ms"] / 1000
            self.spatial.set_capabilities("demo", {"short_walk@stage": True})
        self.assertEqual([m["behaviors"] for m in self.registry.intents_since(self.seen) if m.get("event") == "snapshot"
                          and m["behaviors"]], [])

    def test_a_walk_or_motion_while_she_sits_where_she_cannot_rise_is_refused_as_posture_also_while_silent(self):
        self.connect("demo", {"short_walk@stage": True, "perform": True})
        self.spatial.body_report({**BODY, "rev": 2, "holder": "window_seat"})
        for name, act in (("walk", self.move()), ("motion", perform(self.generation))):
            with self.subTest(name):
                self.assertEqual(self.spatial.offer({**act, "asked": True}), (False, "posture"))
                self.assertEqual(self.spatial.offer_outside(act, lambda *phase: None), (False, "posture"))
        self.flush()
        self.assertEqual(self.sent, [])
        # On a leavable routine window seat while silent, an outside walk leaves the seat first and walks once she stands.
        self.setUp()
        self.connect("demo", {"short_walk@stage": True, "sit@window": True})
        self.do("window_top")
        [seat] = [m["behavior_id"] for m in self.sent if m["type"] == "sit"]
        del self.unity[seat]
        self.spatial.body_report({**BODY, "rev": 2, "holder": "window_seat"})
        told = []
        move = self.move()
        self.assertEqual(self.spatial.offer_outside(move, lambda *phase: told.append(phase)), (True, None))
        self.flush()
        self.assertEqual([c[1] for c in self.cancels() if c[0] == seat], ["expired"])
        self.assertEqual([m for m in self.sent if m["type"] == "short_walk"], [])
        self.receipt(seat, "cancelled")
        self.spatial.body_report({**BODY, "rev": 3, "holder": None})
        self.step()
        self.assertEqual([m["behavior_id"] for m in self.sent if m["type"] == "short_walk"], [move["behavior_id"]])
        self.assertEqual(told[-1][:2], (move["behavior_id"], "running"))


class ServerCase(unittest.TestCase):
    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, events_token=EVENTS)
        support.give_stores(self, self.server)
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
    def run_spatial(self):
        """Spatial.run on a thread, its motion steps counted: the event set at each step."""
        stepped, stop = threading.Event(), threading.Event()
        self.server.spatial.motion_step = stepped.set
        loop = threading.Thread(target=self.server.spatial.run, args=(stop,), daemon=True)
        loop.start()
        self.addCleanup(loop.join, 1)
        self.addCleanup(self.server.spatial.wake)
        self.addCleanup(stop.set)
        return stepped

    def test_hidden_she_takes_no_motion_step_until_she_is_shown_and_makes_no_entrance_then(self):
        self.server.spatial.avatar_visible = lambda: self.server.avatar["visible"]
        self.server.spatial._enter = True
        self.server.set_avatar(False, "user")
        stepped = self.run_spatial()
        self.assertFalse(stepped.wait(0.3))
        self.assertFalse(self.server.spatial._enter)
        self.server.set_avatar(True, "user")
        self.assertTrue(stepped.wait(1.0))


class SwitchServerTest(ServerCase):
    def test_no_guard_while_her_weapon_is_hidden(self):
        spatial = self.server.spatial
        spatial.chooser = SimpleNamespace(offers=lambda name: True)
        for hidden in (True, False):
            self.assertEqual(self.request("PUT", "/avatar/visibility", {"visible": True, "reason": None, "weapon_hidden": hidden})[0], 200)
            self.assertEqual((spatial.offers("guard"), spatial.offers("fly")), (not hidden, True))

    def test_her_open_buttons_and_her_hidden_weapon_leave_the_saved_switches_as_they_are(self):
        shown = {"visible": True, "reason": None}
        switches = lambda: {k for k, on in self.request("GET", "/diag/state")[1]["behavior"]["switches"].items() if on}  # noqa: E731
        self.server.spatial.set_switches({"stay_in_place": True})
        saved = {"stay_in_place", "sit_window_top", "lean_on_edges"}
        self.assertEqual(self.request("PUT", "/avatar/visibility", {**shown, "dock_open": True, "weapon_hidden": True})[0], 200)
        self.assertEqual(switches(), saved | {"hold_free_walks", "weapon_hidden"})
        self.server.spatial.set_switches({"stay_in_place": False})
        self.assertEqual(switches(), {"sit_window_top", "lean_on_edges", "hold_free_walks", "weapon_hidden"})
        self.assertEqual(self.request("PUT", "/avatar/visibility", shown)[0], 200)
        self.assertEqual(switches(), {"sit_window_top", "lean_on_edges"})

    def test_her_body_is_known_right_after_her_capabilities_and_unknown_when_the_renderer_has_not_said(self):
        body = {"character_id": self.server.character, "body_id": self.server.character, "capabilities": {"sit": True}}
        for state, holder in ({**BODY, "holder": "seat"}, "seat"), (None, None):
            self.assertEqual(self.request("PUT", "/behavior/capabilities", {**body, "body_state": state})[0], 200)
            self.assertEqual((self.server.spatial.body_state.read()[0] is not None, self.server.spatial.body_state.holder), (state is not None, holder))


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
        self.wear(MotionChooser(PACK))

    def test_a_character_starts_on_its_idle_loop_and_the_base_layer_never_lapses(self):
        self.run_clock(0)
        [loop] = self.performs()
        self.assertEqual({k: loop[k] for k in ("clip", "layer", "loop", "ttl_s", "channels", "priority")},
                         {"clip": {"id": "base_loop"}, "layer": "base", "loop": True, "ttl_s": spatial.REST_TTL,
                          "channels": ["full_body"], "priority": 0})
        self.run_clock(600)
        self.assertGreater(len(self.performs()), 10)
        self.assertNotIn("expired", {p for m in self.sent for p, _ in self.receipts(m["behavior_id"])})
        self.assertTrue(self.unity)
        self.assertValid()

    def test_while_she_leans_out_from_a_window_or_a_program_holds_her_she_starts_no_idle_motion_and_still_reacts(self):
        for name in ("leaning", "held"):
            with self.subTest(name):
                self.setUp()
                self.keeps_still(self.spatial if name == "held" else self.spatial.window_scene, name)

    def keeps_still(self, owner, name):
        self.run_clock(1)
        setattr(owner, name, lambda: True)
        self.run_clock(120)
        self.assertEqual({m["clip"]["id"] for m in self.performs()}, {"base_loop"})
        self.spatial.motion({"kind": "event", "key": "session.done"})
        self.run_clock(5)
        self.assertNotEqual({m["clip"]["id"] for m in self.performs()}, {"base_loop"})
        played = len(self.performs())
        setattr(owner, name, lambda: False)
        self.run_clock(120)
        self.assertGreater(len(self.performs()), played + 1)

    def test_a_new_character_does_not_make_way_for_the_window_that_covered_the_last_one(self):
        self.spatial.window_scene.covering = lambda: True
        self.spatial.poll()
        del self.spatial.window_scene.covering
        self.assertTrue(self.spatial.gave_way(self.now))
        self.spatial.use_motion(MotionChooser(PACK))
        self.assertFalse(self.spatial.gave_way(self.now))

    def test_a_clip_no_renderer_answers_makes_way_for_the_next_once_it_lapses(self):
        self.spatial.poll()
        self.spatial.motion_step()
        self.now += spatial.REST_TTL + 1
        self.spatial._motion_wake.clear()
        self.spatial.poll()
        self.assertTrue(self.spatial._motion_wake.is_set())
        self.spatial.motion_step()
        self.assertEqual(len([m for m in self.registry.intents_since(0) if m.get("type") == "perform"]), 2)

    def test_a_motion_that_walks_her_is_drawn_only_where_it_fits_and_plays_from_her_library(self):
        chooser, room, played = self.spatial.chooser, [False], []
        pool = [c for c, _ in chooser.pack.base_pool("idle.t1")]
        chooser.set_motion_overrides({"idle.t1": [{"clip": pool[0], "weight": 1}]}, {})

        def play(offer):
            played.append(self.now)
            return {"accepted": offer(_perform_spec("b-ml-1", "motion", MOTION, 0, "trace-1", source="tick"))[0]}
        chooser.walks = {pool[0]: (lambda: room[0], play)}
        self.run_clock(120)
        self.assertFalse(played or [m for m in self.performs() if m.get("clip", {}).get("id") == pool[0]])
        room[0] = True
        self.run_clock(120)
        self.assertTrue(played)
        self.assertFalse([m for m in self.performs() if m.get("clip", {}).get("id") == pool[0]])
        self.assertEqual(self.performs()[-1].get("motion", MOTION), MOTION)
        chooser.set_framing("bust")
        played.clear()
        self.run_clock(120)
        self.assertFalse(played)

    def test_the_chooser_runs_on_after_the_wall_clock_steps_back(self):
        self.run_clock(5)
        self.now -= 3600  # a manual change
        self.figure = Body(self.figure.pack, self.shown, self.now)
        self.sent.clear()
        self.run_clock(60)
        self.assertTrue({"nod", "shrug", "stretch"} & {m["clip"]["id"] for m in self.performs()})


class RestartTest(SpatialCase):
    def test_a_late_report_of_a_clip_from_before_a_switch_is_dropped(self):
        for chooser in (None, MotionChooser(PACK)):
            with self.subTest(chooser=chooser):
                self.wear(MotionChooser(PACK))
                self.run_clock(5)
                play = self.performs()[-1]
                self.spatial.use_motion(chooser)
                for phase in ("started", "cycle_end", "ended"):
                    self.spatial.motion_state({"behavior_id": play["behavior_id"], "origin": "agent", "phase": phase,
                                               "clip": play["clip"]["id"], "resting": False, "busy": phase != "ended"})
                self.receipt(play["behavior_id"], "completed")

    def test_a_damaged_file_reads_as_a_first_start(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        path = Path(tmp) / "spatial.json"
        for saved in ('{"ba', '[]', '{}', '{"base": {"pack": "demo", "clip": "relax_loop"}}'):
            with self.subTest(saved=saved):
                self.setUp()
                path.write_text(saved, encoding="utf-8")
                self.spatial.use_motion(MotionChooser(PACK))
                with self.assertLogs("observation.spatial", "WARNING"):
                    self.spatial.keep(path)
                self.assertEqual(path.read_text(encoding="utf-8").strip(), '{"base": null}')


def whole_body(*clips):
    return [{"clip": c, "weight": 1, "layer": "base"} for c in clips]


class MotionReloadTest(unittest.TestCase):
    def test_a_failed_reload_retries_the_same_package(self):
        with mock.patch('daemon.agentd_server.LocalServer.__init__', return_value=None):
            server = AgentdServer(("127.0.0.1", 0), HOOK, UI, tick_interval=1000)
        support.give_bindings(server, self.enterContext(tempfile.TemporaryDirectory()))
        self.addCleanup(server.shutdown_cleanly)
        package = SimpleNamespace(root=PACK, key="updated", key_text="demo@2")
        with mock.patch.object(server.characters, "body", return_value=package):
            with mock.patch("motion.chooser._read", side_effect=OSError), self.assertRaises(OSError):
                server._motion_package_due()
            server._motion_package_due()
            installed = server.spatial.chooser
            self.assertIsNotNone(installed)
            self.assertEqual(installed.package_key, "demo@2")
            server._motion_package_due()
            self.assertIs(server.spatial.chooser, installed)
        with mock.patch.object(server.spatial, "reload_motion", side_effect=OSError), self.assertRaises(OSError):
            server._motion_package_due()
        server._motion_package_due()
        self.assertIsNone(server.spatial.chooser)
        seq = server.registry.intent_seq
        server._motion_package_due()
        self.assertEqual(server.registry.intents_since(seq), [])


class MotionEditsServerTest(ServerCase):
    PATH = "/behavior/motion_edits"
    REPLY = schema.load(Path(__file__).resolve().parents[3] / "protocol/C6-agentd-api/schemas/behavior-motion-edits.json")
    OVERRIDES = {"pools": {"idle.t1": [{"clip": "stretch", "weight": 2.5}, {"clip": "wave", "weight": 1}], "user.hover": []}, "blend_in": {"wave": 1.5}}

    def setUp(self):
        super().setUp()
        self.server.character_agent = support.KernelLines(self.server)
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        self.pack = prefs_pack(root)
        self.server.motion_edits = MotionEdits(root / "edits")
        self.server.motion_chooser = self.chooser
        real = self.server.characters.package
        self.package = lambda cid: SimpleNamespace(**{**vars(real(cid)), "root": self.pack, "key_text": "demo@1"})
        self.server.spatial.use_motion(self.chooser(self.server.character))

    def chooser(self, cid, package=None):
        chooser = MotionChooser(self.pack, links=self.server.motion_edits.links(cid))
        self.server.motion_edits.apply(cid, chooser)
        return chooser

    def become(self, cid):
        self.assertEqual(self.request("POST", "/character", {"id": cid})[0], 200)

    def put(self, character=None, **change):
        if "motion_overrides" in change:
            change["motion_overrides"] = {"package_key": self.server.characters.body(self.server.character).key_text, **change["motion_overrides"]}
        status, reply = self.request("PUT", self.PATH, {"character_id": character or self.server.character, **change})
        if status == 200:
            self.assertEqual(list(schema.problems(self.REPLY, reply)), [])
        return status, reply

    def test_the_lists_are_in_effect_at_once_and_kept_for_their_character(self):
        me, spatial = self.server.character, self.server.spatial
        status, reply = self.put(motion_overrides={**self.OVERRIDES, "pools": {**self.OVERRIDES["pools"], "no.such": []}})
        self.assertEqual((status, reply["adjusted"]), (200, [{"kind": "pool", "key": "no.such", "reason": "unknown_pool"}]))
        self.assertEqual(reply["motion_overrides"], self.OVERRIDES)
        self.assertEqual(dict(spatial.chooser.pool_overrides["idle.t1"]), {"stretch": 2.5, "wave": 1})
        seated = {**self.OVERRIDES, "pools": {"idle.t1": [*self.OVERRIDES["pools"]["idle.t1"], {"clip": "sit_loop", "weight": 3}]}}
        self.assertEqual(self.put(motion_overrides=seated)[1]["adjusted"],
                         [{"kind": "pool", "key": "idle.t1", "clip": "sit_loop", "reason": "stance_mismatch"}])
        self.assertEqual(dict(spatial.chooser.pool_overrides["idle.t1"]), {"stretch": 2.5, "wave": 1})
        self.put(motion_overrides=self.OVERRIDES)
        self.assertEqual(spatial.chooser.pool_overrides["user.hover"], [], "an emptied list draws nothing")
        self.assertEqual(self.put("aster", motion_overrides=self.OVERRIDES), (409, {"error": "character_changed"}))
        other = {"package_key": "demo@0", "pools": {"idle.t1": [{"clip": "wave", "weight": 1}]}, "blend_in": {}}
        self.assertEqual(self.put(switches={"touch_tap": False}, motion_overrides=other), (409, {"error": "stale"}), "made on another package")
        self.assertTrue(spatial.chooser.switches["touch_tap"])
        self.become("aster")
        self.assertFalse(spatial.chooser.pool_overrides)
        self.become(me)
        self.assertEqual(dict(spatial.chooser.pool_overrides["idle.t1"]), {"stretch": 2.5, "wave": 1})

    def test_a_switch_is_in_effect_at_once_and_kept_for_its_character(self):
        me, spatial = self.server.character, self.server.spatial
        status, reply = self.put(switches={"touch_tap": False, "idle_stretch": False})
        self.assertEqual((status, reply["adjusted"]), (200, [{"kind": "switch", "key": "idle_stretch", "reason": "required"}]))
        self.assertEqual((reply["switches"]["touch_tap"], reply["switches"]["idle_stretch"]), (False, True))
        self.assertEqual(self.snapshot()["reactions"]["click"], whole_body("nod"))
        self.assertEqual(self.put(switches={"no_such": False}), (400, {"error": "unknown_action"}))
        self.assertFalse(self.put(switches={"crouch": False})[1]["switches"]["crouch"])  # a chain that no action holds
        spatial.reload_motion(self.chooser(me))
        self.assertFalse(spatial.chooser.switches["touch_tap"])
        status, reply = self.request("GET", self.PATH + "?character_id=" + me)
        self.assertEqual((status, reply["switches"], reply["clips"]["touch_tap"]), (200, spatial.chooser.switches, ["tap"]))
        self.become("aster")
        self.assertTrue(spatial.chooser.switches["touch_tap"])
        self.assertEqual(self.request("GET", self.PATH + "?character_id=" + me), (409, {"error": "character_changed"}))
        self.become(me)
        self.assertFalse(spatial.chooser.switches["touch_tap"])
        self.assertTrue(self.put(switches={"touch_tap": True})[1]["switches"]["touch_tap"])

    def test_a_chain_change_is_played_by_at_once_with_the_switches_and_lists_kept(self):
        spatial = self.server.spatial
        self.put(switches={"touch_tap": False}, motion_overrides=self.OVERRIDES)
        asked = []
        def changed(package, links, edits):  # test_motion_graph_edges has what an edit does and which are refused
            asked.append((links, edits))
            if len(asked) == 2:
                error = PackageError("chain_refused")
                error.problems = [{"edit": 0, "reason": "cycle:shrug"}]
                raise error
            return {"shrug": {"next": "stretch"}}
        chain = {"package_key": "demo@1", "edits": [{"op": "replace", "chain": "crouch", "index": 1, "clip": "shrug"}]}
        with mock.patch("api.character.changed_links", changed), mock.patch.object(self.server.characters, "package", self.package):
            status, reply = self.put(chain=chain)
            self.assertEqual((status, reply["links"], reply["chain_links"]), (200, {"shrug": {"next": "stretch"}}, {"shrug": {"next": "stretch"}}))
            self.assertEqual(spatial.chooser.pack.chain("shrug"), ["shrug", "stretch"])
            action = next(r["id"] for r in spatial.chooser.pack.actions if r["clips"] == ["shrug"])
            self.assertAlmostEqual(reply["durations"][action], sum(spatial.chooser.pack.lengths[c] for c in ("shrug", "stretch")))
            self.assertFalse(spatial.chooser.switches["touch_tap"])
            self.assertEqual(reply["motion_overrides"], self.OVERRIDES)
            self.assertEqual(self.put(chain=chain), (409, {"error": "chain_refused", "detail": '[{"edit": 0, "reason": "cycle:shrug"}]'}))
            self.assertEqual(self.put(chain={**chain, "package_key": "demo@2"}), (409, {"error": "stale"}))
            undone = self.put(chain={"package_key": "demo@1", "links": {}, "edits": []})[1]
            self.assertEqual((undone["chain_links"], spatial.chooser.pack.chain("shrug")), ({}, ["shrug"]))
        self.assertEqual(asked, [({}, chain["edits"]), ({"shrug": {"next": "stretch"}}, chain["edits"])])
        self.assertEqual(self.put(chain={**chain, "edits": [{"op": "set", "clip": "shrug", "hold": -1}]})[0], 400)

    def test_a_change_her_file_does_not_take_is_refused_and_not_in_effect(self):
        me, chooser = self.server.character, self.server.spatial.chooser
        (self.server.motion_edits.folder / f"{me}.json").mkdir(parents=True)  # reads as an OSError
        with self.assertLogs("motion.edits", "WARNING"):
            for change in ({"switches": {"touch_tap": False}}, {"motion_overrides": self.OVERRIDES}):
                status, reply = self.put(**change)
                self.assertEqual((status, reply["error"]), (500, "not_stored"))
        self.assertTrue(chooser.switches["touch_tap"])
        self.assertFalse(chooser.pool_overrides)

    def test_a_reloaded_motion_package_is_asked_for_the_running_session_s_motion_again(self):
        self.server.registry.set_role_focus(role("thinking"), generation=self.server.turn_generation)
        asked = []
        self.server.registry.on_intent = lambda intent, withheld: asked.append(intent["state"])
        self.server.motion_chooser = lambda cid, package: MotionChooser(self.pack)
        self.server._motion_key = "before the edit"
        self.server._motion_package_due()
        self.assertEqual(asked, ["thinking"])


HELD_THINK = {  # a held think loop that leaves through its end once the request is over
    "think1_start": (1.0, False, "stand", "stand", {"next": "think1_loop", "interruptible": True}),
    "think1_loop": (2.0, True, "stand", "stand", {"hold_policy": "while_requested", "interruptible": True, "exit": "think1_end"}),
    "think1_end": (1.0, False, "stand", "stand", {"next": None})}


def think_pack(root):
    """The demo pack in root whose session.thinking starts HELD_THINK's chain."""
    pack = Path(root) / "think"
    shutil.copytree(PACK, pack)
    add_clips(pack, HELD_THINK)
    edit(pack, "presentation.json", lambda d: d.update(id="think"))
    edit(pack, "animation/intent-motion-map.json",
         lambda m: m["events"]["session.thinking"].update(pool=[{"clip": "think1_start"}]))
    return pack


class HandoverTest(SpatialCase):
    """The chooser's performs hand the body over: a chain's next clip, the end of a sit."""

    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage
        self.registry.on_intent = self.spatial.motion_intent
        self.wear(MotionChooser(PACK))

    def think(self):
        """Her session thinking on the think pack; the perform of the chain's start."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.connect("think", {"perform": True})
        self.wear(MotionChooser(think_pack(root)))
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(0)
        return self.performs()[-1] if self.performs() else None

    def after(self, message):
        return self.performs()[self.performs().index(message) + 1:]

    def test_her_session_s_loop_comes_back_after_the_user_s_own_play_without_a_new_intent(self):
        start = self.think()
        self.run_clock(3)
        self.spatial.user_play(True)
        self.receipt(start["behavior_id"], "cancelled", "user_play")
        play = {"behavior_id": None, "origin": "user", "clip": "wave"}
        self.spatial.motion_state({**play, "phase": "started", "resting": False, "busy": True})
        self.run_clock(5)
        self.assertEqual(self.after(start), [])
        self.spatial.motion_state({**play, "phase": "ended", "resting": True, "busy": False})
        self.run_clock(5)
        self.assertIn("think1_start", [m["clip"]["id"] for m in self.after(start)])

    def test_while_a_program_holds_her_no_session_moves_her_and_its_motion_comes_after(self):
        self.spatial.held = lambda: True
        self.think()
        self.run_clock(5)
        self.assertNotIn("think1_start", [clip for _, clip in self.figure.shown])
        self.spatial.held = lambda: False
        self.registry.feed_again()
        self.run_clock(5)
        self.assertIn("think1_start", [clip for _, clip in self.figure.shown])

    def test_a_held_think_chain_is_renewed_released_with_request_end_and_ends_through_its_end_clip(self):
        start = self.think()
        self.assertEqual((start["clip"], start["exit"], start["ttl_s"]),
                         ({"id": "think1_start", "chain": ["think1_loop", "think1_end"], "hold": "think1_loop",
                           "release": "now"}, ["request_end"], spatial.LOOP_TTL + 1.0))
        written = []
        self.spatial.lane.emit = lambda kind, trace_id, **fields: written.append((kind, fields["attrs"].get("phase")))
        self.run_clock(25)
        [renewal] = self.after(start)
        self.assertEqual((renewal["clip"], renewal["replaces"]), (start["clip"], start["behavior_id"]))
        self.assertEqual({p for kind, p in written if kind == "motion.state"}, {"started", "ended"})  # no cycle of a loop
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(0)
        self.assertEqual(self.cancels(), [(renewal["behavior_id"], "exit", "request_end")])
        self.assertEqual(self.after(renewal), [])  # the renderer plays the end clip itself
        self.run_clock(2)
        self.assertEqual([c for _, c in self.figure.shown][-4:], ["think1_loop", "think1_end", "base_loop", "cheer"])
        self.assertValid()

    def test_the_way_out_of_a_loop_that_is_longer_than_one_chain_ends_the_motion_before_what_was_asked_for(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack, out = think_pack(root), ["think1_end", *(f"out{n}" for n in range(8))]
        add_clips(pack, {c: (1.0, False, "stand", "stand", {"next": then}) for c, then in zip(out, [*out[1:], None]) if c != "think1_end"})
        edit(pack, "animation/intent-motion-map.json", lambda m: m["clips"]["think1_end"].update(next="out0"))
        self.connect("think", {"perform": True})
        self.wear(MotionChooser(pack))
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(5)
        self.assertEqual(self.figure.clip(), "think1_loop")
        with mock.patch.object(self.spatial, "asked_acting", return_value=True):
            self.registry.set_role_focus(role("done"), generation=self.generation)
            self.run_clock(12)
        shown = [clip for _, clip in self.figure.shown]
        self.assertEqual([clip for clip in shown if clip in out], out)
        self.assertValid()

    def test_a_renderer_that_missed_the_end_of_a_loop_hears_it_after_its_snapshot(self):
        start = self.think()["behavior_id"]
        self.run_clock(3)
        with mock.patch.object(self.figure, "release"):  # the line goes out while its stream is down
            self.registry.set_role_focus(role("done"), generation=self.generation)
            self.run_clock(0)
        snapshot = self.spatial.snapshot(self.registry)
        self.assertEqual([b["behavior_id"] for b in snapshot["behaviors"]], [start])
        self.assertEqual([(m["event"], m["behavior_id"], m["condition"]) for m in self.registry.intents_since(snapshot["seq"])],
                         [("behavior_cancel", start, "request_end")])
        self.run_clock(2)
        self.assertIn("think1_end", [clip for _, clip in self.figure.shown])
        self.assertValid()

    def test_a_motion_on_its_way_as_the_renderer_tells_what_it_can_do_is_neither_withdrawn_nor_chosen_anew(self):
        """Its body_state came a moment before, and she was sent her entrance on it."""
        with mock.patch.object(self, "flush"):  # nothing reaches the renderer yet
            self.spatial.motion_step()
            [sent] = [b["behavior_id"] for b in self.spatial.running() if b["type"] == "perform"]
            self.spatial.set_capabilities("demo", {"perform": True})
            self.spatial.body_report(BODY)
            self.spatial.motion_step()
        events = [m for m in self.registry.intents_since(self.seen) if "event" in m]
        self.assertEqual([(m["event"], m.get("behavior_id") or [b["behavior_id"] for b in m["behaviors"]]) for m in events][-2:],
                         [("behavior", sent), ("snapshot", [sent])])
        self.run_clock(1)
        self.assertEqual([m["behavior_id"] for m in self.performs()], [sent])

    def test_a_renderer_that_answers_no_motion_is_warned_of_once_and_sent_the_snapshot_again(self):
        def silent(rounds):
            with mock.patch.object(self, "flush"):
                for _ in range(rounds):
                    self.spatial.motion_step()
                    self.now += spatial.REST_TTL + 1
                    self.spatial.poll()
        self.spatial.motion_step()
        before = self.registry.intent_seq
        with self.assertLogs("observation.spatial", "WARNING") as logs:
            silent(8)
        self.assertEqual(len(logs.output), 1, logs.output)
        self.assertEqual([m["event"] for m in self.registry.intents_since(before) if "event" in m].count("snapshot"), 1)
        self.flush()
        self.run_clock(1)  # it answers again
        with self.assertNoLogs("observation.spatial", "WARNING"):
            silent(2)

    def test_what_she_does_is_told_only_while_the_renderer_plays_it(self):
        answer, held = self.receipt, []
        self.receipt = lambda i, phase, *why, **more: held.append(i) if phase == "running" and self.unity[i]["type"] == "sit" \
            else answer(i, phase, *why, **more)
        self.do("tea")
        self.assertIsNone(self.spatial.doing(), "she is not seated yet")
        answer(held[0], "running")
        self.assertEqual(self.spatial.doing(), "tea")
        self.step(activity="watching", window_id=101)
        self.assertEqual(self.spatial.doing(), "observe", "a look at the window shows over her tea")
        self.step(activity="other")
        self.assertEqual(self.spatial.doing(), "tea")
        self.spatial.cancel_all("expired")
        for rev, holder, doing in ((2, "seat", "sit"), (3, "window_seat", "window_top"), (4, None, None)):  # where the user put her
            self.spatial.body_report({**BODY, "rev": rev, "holder": holder})
            self.assertEqual(self.spatial.doing(), doing)

    def test_what_happens_while_she_sits_down_plays_once_she_sits(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        edit(pack, "animation/intent-motion-map.json", lambda m: m["events"].update({"session.done@sit": {"pool": [{"clip": "sit_sp"}], "interrupt": "mid"}}))
        self.wear(MotionChooser(pack))
        self.connect("demo", {"sit": True, "perform": True})
        answer, held = self.receipt, []
        self.receipt = lambda i, phase, *why, **more: held.append(i) if phase == "running" and self.unity[i]["type"] == "sit" \
            else answer(i, phase, *why, **more)
        self.do("quiet_sit")
        [sit] = held
        self.spatial.body_report({**BODY, "rev": 2, "holder": "seat"})
        self.run_clock(0.1)
        self.spatial.motion({"kind": "intent", "intent": "idle", "state": "done", "display_session": "s1"})
        self.run_clock(5)
        within = lambda: [m["clip"]["id"] for m in self.sent if m.get("within") == sit]  # noqa: E731
        self.assertEqual(within(), [], "she is not seated yet")
        answer(sit, "running")
        self.run_clock(1)
        self.assertEqual(within(), ["sit_sp"])
        [record] = [r for r in self.spatial.active.values() if r["behavior"]["type"] == "sit"]
        self.assertTrue(self.spatial.submit(record["spec"], self.s, self.now, renews=record)[0])
        told = [b for b in self.spatial.running() if b["type"] == "sit" or "within" in b]
        self.assertEqual([b["type"] for b in told], ["sit", "perform"], "the renderer takes a motion only after its seat")
        self.assertEqual(told[1]["within"], told[0]["behavior_id"])

    def test_a_gesture_plays_to_its_end_also_when_her_speech_ends_before_it(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.connect("think", {"perform": True})
        self.wear(MotionChooser(think_pack(root)))
        self.spatial.chooser.pack.contexts["intent.explain"] = ["think1_start"]
        self.run_clock(1)
        self.step(speaking=True, voicing=True)
        self.spatial.motion({"kind": "voice", "on": True})
        self.spatial.motion_clause(("u", "c"), "explain")
        self.run_clock(0.5)
        self.spatial.motion({"kind": "voice", "on": False})  # what she observes says so a poll later
        self.run_clock(8)
        self.assertEqual([clip for _, clip in self.figure.shown][-4:], ["think1_start", "think1_loop", "think1_end", "base_loop"])
        self.assertValid()

    def test_what_she_does_in_her_seat_ends_through_its_own_clips_also_when_she_begins_to_speak(self):
        pack = self.spatial.chooser.pack
        pack.seat_clips, pack.moves = {"still": "nod"}, {("sit_loop", "nod"): "shrug", ("nod", "sit_loop"): "stretch"}
        self.connect("demo", {"sit": True})
        self.do("quiet_sit")
        for _ in range(40):
            if self.figure.clip() != "shrug":
                self.run_clock(0.5)
        self.step(0.1, speaking=True, voicing=True)
        self.spatial.motion({"kind": "voice", "on": True})
        self.run_clock(8)
        self.assertEqual([clip for _, clip in self.figure.shown][-4:], ["shrug", "nod", "stretch", "sit_loop"])

    def test_a_character_who_comes_in_shows_her_entrance_before_what_she_does_next(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        edit(pack, "animation/intent-motion-map.json",
             lambda d: d["events"].update({"character.enter": {"pool": [{"clip": "wave"}], "interrupt": "mid"}}))
        self.wear(MotionChooser(pack))
        self.step()
        self.spatial.motion({"kind": "activity", "activity": "relax"})
        self.run_clock(1)
        self.assertEqual(self.performs()[0]["clip"]["id"], "wave")

    def test_a_motion_the_renderer_cannot_play_is_let_alone_until_it_loads_her_package_again(self):
        """A clip with a damaged file must not keep her still while she asks for it again and again."""
        def asked(key):
            before = len(self.performs())
            self.spatial.motion({"kind": "event", "key": key})
            self.run_clock(4)
            return [m["clip"]["id"] for m in self.performs()[before:]]
        self.connect("demo", {"perform": True})
        self.run_clock(1)
        self.unsupported.add("wave")
        self.assertEqual(asked("user.greet"), ["wave"])
        self.assertIn("cheer", asked("session.done"))
        self.spatial.reload_motion(MotionChooser(PACK))  # the user edited a chain, or the renderer still holds the old package
        self.assertNotIn("wave", asked("user.greet"))
        self.unsupported.clear()
        self.connect("demo", {"perform": True})
        self.run_clock(1)
        self.assertIn("wave", asked("user.greet"))

    def test_she_sends_no_step_a_second_while_nothing_changes(self):
        """An idle hour of her rest loop wakes her daemon for its cycles, its renewals and her idle motions only."""
        self.run_clock(1)
        steps, step = [], self.spatial.motion_step
        self.spatial.motion_step = lambda: steps.append(self.now) or step()
        self.run_clock(600)
        self.assertLess(len(steps), 600)


class BodyHolderTest(SpatialCase):
    """The renderer's body_state against the chooser's performs and the proposals refused busy."""
    PLACES = {"floor_seat": True, "window_tops": [], "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}

    def setUp(self):
        super().setUp()
        self.spatial.stage = lambda: "normal"
        self.wear(MotionChooser(PACK))

    def body(self, holder, blocks=()):
        self.rev = getattr(self, "rev", 0) + 1
        self.spatial.body_report({"rev": self.rev, "at_ms": int(self.now * 1000), "holder": holder, "user_dances": False,
                                  "blocks": list(blocks), "places": self.PLACES})

    def test_a_renderer_whose_body_state_has_not_come_yet_is_sent_no_clip(self):
        self.spatial.set_capabilities("demo", {"perform": True})
        self.run_clock(5)
        self.assertEqual(self.performs(), [])
        self.spatial.body_report(BODY)
        self.run_clock(0)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}])

    def test_a_named_action_waits_for_a_pose_then_plays_its_entry_loop_and_exit(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = think_pack(root)
        act = perform(self.generation)
        edit(pack, "animation/actions.json", lambda d: d["actions"].append(
            {"id": act["action"]["id"], "clips": ["think1_start"]}))
        self.wear(MotionChooser(pack))
        self.body("pose", ["user_plays"])
        self.spatial.motion_state({"behavior_id": None, "origin": "user", "clip": "wave",
                                   "phase": "started", "resting": True, "busy": False})
        self.assertEqual(self.spatial.offer(act), (True, None))
        self.step(2)
        self.assertEqual(self.performs(), [])
        self.body(None)
        self.run_clock(5)
        self.assertEqual([c for _, c in self.figure.shown if c.startswith("think1")], list(HELD_THINK))
        self.assertEqual(self.receipts(act["behavior_id"])[-1], ("completed", None))
        self.assertValid()

    def test_the_motion_of_the_first_meeting_can_be_asked_for_however_long_it_is(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        rows = [{"id": n, "name": n, "section": "react", "clips": [n], "events": e} for n, e in (("cheer", ["character.debut"]), ("wave", []))]
        edit(pack, "animation/actions.json", lambda d: d.update(actions=rows))
        catalogued = {"clips": [{"name": n, "length": 12.6} for n in ("cheer", "wave")]}
        (pack / "animation/clip-catalog.json").write_text(json.dumps(catalogued), encoding="utf-8")
        edit(pack, "actor/manifest.json", lambda d: [c.update(length=12.6) for c in d["clips"] if c["name"] in ("cheer", "wave")])
        edit(pack, "animation/intent-motion-map.json", lambda d: d["events"].update({"character.debut": {"pool": [{"clip": "cheer"}], "interrupt": "mid"}}))
        self.assertEqual([(row["id"], length) for row, length in catalog.playable(pack)], [("cheer", 12.6)], "the others keep the limit")
        for loops in (False, True):
            with self.subTest(loops=loops):
                edit(pack, "animation/palette-contract.json", lambda d: [c.update(loop=loops) for c in d["clips"] if c["name"] in ("cheer", "wave")])
                self.setUp()
                self.wear(MotionChooser(pack))
                self.step()
                act = perform(self.generation)
                self.assertEqual(self.spatial.offer({**act, "action": {"id": "cheer", "length_s": 12.6}}), (True, None))
                self.run_clock(20)
                self.assertEqual([c for _, c in self.figure.shown].count("cheer"), 1)
                self.assertEqual(self.receipts(act["behavior_id"])[-1], ("completed", None))
                short = {**perform(self.generation), "action": {"id": "wave", "length_s": 8}, "behavior_id": "b-short"}
                self.assertEqual(self.spatial.offer(short), (True, None))
                self.run_clock(5)
                [sent] = [m for m in self.sent if m["behavior_id"] == "b-short"]
                self.assertEqual((sent.get("action"), sent.get("clip")), (short["action"], None), "as it was asked for")
                self.assertValid()

    def test_while_something_else_has_her_body_nothing_of_hers_is_on_it_and_all_goes_on_once_that_ends(self):
        def played():
            self.spatial.user_play(True)
            self.body("user")
            self.spatial.motion_state({"behavior_id": None, "origin": "user", "clip": "wave", "phase": "started", "resting": False, "busy": True})
        free = lambda: self.body(None)  # noqa: E731
        for name, take, end in (("drag", lambda: self.body("drag", ["dragging"]), free),
                                ("her own reaction", lambda: self.body("local"), free), ("the user's play", played, free),
                                ("a play asked for", lambda: self.spatial.user_play(True), lambda: self.spatial.user_play(False)),
                                ("the card table", lambda: self.spatial.table({"deal"}), lambda: self.spatial.table(None)),
                                ("a live follow", lambda: self.spatial.follow(True), lambda: self.spatial.follow(False)),
                                ("a cover", lambda: self.body("give_way", ["body_locked:give_way"]), free)):
            with self.subTest(name):
                self.setUp()
                self.run_clock(1)
                self.assertEqual(self.spatial.offer(perform(self.generation)), (True, None))
                self.flush()
                take()
                self.flush()
                if name not in ("the user's play", "a play asked for", "the card table", "a live follow"):  # the renderer ends it
                    self.receipt(*self.unity, "cancelled", "user_drag")
                self.assertEqual(self.unity, {})
                self.sent.clear()
                self.run_clock(5)
                self.assertFalse(self.spatial.offer(perform(self.generation))[0])
                self.assertEqual(self.performs(), [])
                end()
                self.run_clock(1)
                self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}])
                self.assertEqual(self.spatial.offer(perform(self.generation)), (True, None))
                self.assertValid()
