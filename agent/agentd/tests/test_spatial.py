"""Spatial behavior on the agentd side: behavior events, behavior switches and execution receipts."""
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
from character.routine import ACTS, FILLER_ACT, Routine  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from character import director  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402
from test_motion_chooser import prefs_pack  # noqa: E402

T0 = 1760900000.0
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
    def run_spatial(self):
        """Spatial.run on a thread, its motion steps counted: the event set at each step."""
        stepped, stop = threading.Event(), threading.Event()
        self.server.spatial.motion_step = stepped.set
        loop = threading.Thread(target=self.server.spatial.run, args=(stop, lambda: False), daemon=True)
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


HELD_THINK = {  # a held think loop that leaves through its end once the request is over
    "think1_start": (1.0, False, {"next": "think1_loop", "interruptible": True}),
    "think1_loop": (2.0, True, {"hold_policy": "while_requested", "interruptible": True, "exit": "think1_end"}),
    "think1_end": (1.0, False, {"next": None})}


def think_pack(root):
    """The demo pack in root whose session.thinking starts HELD_THINK's chain."""
    pack = Path(root) / "think"
    shutil.copytree(PACK, pack)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        m["clips"].update({name: row[2] for name, row in HELD_THINK.items()})
        m["events"]["session.thinking"]["pool"] = [{"clip": "think1_start"}]
    edit("presentation.json", lambda d: d.update(id="think"))
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in HELD_THINK.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in HELD_THINK.items()))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": "stand", "stance_end": "stand"} for n in HELD_THINK}))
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

    def think(self):
        """Her session thinking on the think pack; the perform of the chain's start."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.set_capabilities("think", {"perform": None, "perform/chain": None})
        self.spatial.use_motion(MotionChooser(think_pack(root)))
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        return self.performs()[-1]

    def state(self, behavior_id, clip, phase, busy=True):
        self.spatial.motion_state({"behavior_id": behavior_id, "origin": "agent", "phase": phase, "clip": clip,
                                   "resting": False, "busy": busy})

    def after(self, message):
        return self.performs()[self.performs().index(message) + 1:]

    def test_a_held_think_chain_is_renewed_released_with_request_end_and_its_completed_ends_the_request(self):
        start = self.think()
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

    def choose(self, clip, why):
        """The chooser's pick of clip from the pool why names, proposed at the next wake."""
        choice = {"clip": clip, "why": why, "t_s": self.spatial.chooser.t_s, "id": None, "kind": "pick", "plan": None,
                  "pool": why}
        with self.spatial._lock:
            self.spatial._chosen.append((choice, None, "event", None, (self.spatial.trace_id(), None)))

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


class BodyHolderTest(SpatialCase):
    """The renderer's body_state against the chooser's performs and the proposals refused busy."""
    PLACES = {"floor_seat": True, "window_tops": [], "edges": [], "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}
    run_clock, performs, flush = ChooserTest.run_clock, ChooserTest.performs, ChooserTest.flush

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


BODY = {"rev": 1, "at_ms": 1, "holder": None, "blocks": [], "places": {
    "floor_seat": False, "window_tops": [], "edges": [], "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 0, "free_right": 0}}}


if __name__ == "__main__":
    unittest.main()
