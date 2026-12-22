"""avatar_motions_list and avatar_motion: the character plays one of her own package actions by id, never generated;
avatar_move: she walks to a place on her stage."""
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import c1  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from infra.store import open_store  # noqa: E402
from motion.performer import Performer  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
from support import validate_stream  # noqa: E402
from traces.trace_store import TraceStore, new_trace_id  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402

ROWS = [
    {"id": "wave", "name": "Wave", "description": "waves her hand", "section": "talk", "tags": ["greet"], "clips": ["a"]},
    {"id": "nod", "name": "Nod", "description": "nods", "section": "react", "clips": ["b"]},
    {"id": "gone", "name": "Gone", "section": "idle", "clips": ["a"]},
    {"id": "lost", "name": "Lost", "section": "idle", "clips": ["a", "missing"]},
    {"id": "dance", "name": "Dance", "section": "idle", "clips": ["long"]},
]
CLIPS = [{"name": "a", "length": 2.0}, {"name": "b", "length": 1.5}, {"name": "long", "length": 30.0}]


class NoGenerator:
    def __getattr__(self, name):
        raise AssertionError(f"the motion service was touched: {name}")


class AvatarMotionToolTest(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        package = SimpleNamespace(root=self.root / "pkg", id="t", version="1.0.0", key=("t", "1.0.0", "pkg", None))
        animation = package.root / "animation"
        animation.mkdir(parents=True)
        (animation / "actions.json").write_text(json.dumps({"schema": "x", "actions": ROWS}), encoding="utf-8")
        (animation / "clip-catalog.json").write_text(json.dumps({"schema": "x", "clips": CLIPS}), encoding="utf-8")
        self.server.trace = TraceStore(open_store(self.root / "trace.sqlite"), producer_epoch=self.server.registry.epoch)
        self.server.motion = Performer(MotionSettings(self.root, MemorySecrets()), self.server.registry.publish_event,
                                       lambda: package, self.root / "cache", offer=self.server.spatial.offer,
                                       trace=self.server._trace, client=NoGenerator(), service_url=None)
        self.addCleanup(setattr, self.server.spatial, "chooser", self.server.spatial.chooser)
        self.server.spatial.chooser = SimpleNamespace(pack=SimpleNamespace(missing={"gone"}, seat_use=None, lengths={}),
                                                      switches={"wave": True, "nod": False, "gone": False})
        for name in ("start", "gesture", "_work", "_perform", "request"):
            guard = patch.object(Performer, name, side_effect=AssertionError(f"Performer.{name} was called"))
            guard.start()
            self.addCleanup(guard.stop)

    def native(self, name, args, run_id="turn-motion"):
        return self.controller._native(name, args, run_id=run_id, is_current=lambda: True)

    def behaviors(self):
        return [e for e in self.server.registry.intents if e.get("event") == "behavior"]

    def test_a_listed_id_publishes_one_action_perform_on_the_turn_trace(self):
        trace = self.server._open_trace("turn-motion", self.server.turn_generation, "text", "挥个手")
        result = self.native("avatar_motion", {"action_id": "wave", "reason": "打招呼"})
        self.assertTrue(result["accepted"], result)
        self.assertRegex(result["behavior_id"], r"^b-ga-[0-9a-f]{16}$")
        self.assertEqual(result["length_s"], 2.0)
        [behavior] = self.behaviors()
        self.assertEqual(c1.check_message(behavior), [])
        self.assertEqual((behavior["behavior_id"], behavior["type"], behavior["action"], behavior["trace_id"]),
                         (result["behavior_id"], "perform", {"id": "wave", "length_s": 2.0}, trace["trace_id"]))
        events = self.server.trace.turn(trace["trace_id"])["events"]
        self.assertEqual([e["kind"] for e in events], ["input.received", "motion.matched", "behavior.dispatched"])
        self.assertEqual(events[2]["turn_id"], "turn-motion")
        self.assertEqual(events[2]["attrs"], {"behavior_id": result["behavior_id"], "behavior_type": "perform"})
        self.assertEqual(events[1]["attrs"], {"action_id": "wave", "group": "tool", "length_s": 2.0, "seconds": 2.0,
                                              "prompt": None})
        self.assertEqual(validate_stream(events), [])

    def test_only_a_turn_the_user_began_may_stand_her_up_for_it(self):
        for source, asked in (("text", True), ("voice", True), ("proactive", False)):
            with self.subTest(source), patch.object(self.server.motion, "offer", return_value=(False, "posture")) as offer:
                self.server._open_trace("turn-" + source, self.server.turn_generation, source, "")
                self.native("avatar_motion", {"action_id": "wave", "reason": "打招呼"}, run_id="turn-" + source)
                self.assertEqual(offer.call_args[0][0].get("asked", False), asked)

    def test_an_unlisted_or_switched_off_id_publishes_nothing(self):
        for action_id, reason in (("bow", "unknown_action"), ("dance", "unknown_action"), ("lost", "unknown_action"),
                                  ("gone", "unknown_action"), ("nod", "switched_off")):
            with self.subTest(action_id=action_id):
                self.assertEqual(self.native("avatar_motion", {"action_id": action_id, "reason": "试试"}),
                                 {"accepted": False, "reason": reason})
        self.assertEqual(self.behaviors(), [])

    def test_play_action_never_reaches_the_generator(self):
        self.assertEqual(self.server.motion.play_action("bow", generation=self.server.turn_generation, trace_id=new_trace_id()),
                         {"accepted": False, "reason": "unknown_action"})
        result = self.server.motion.play_action("wave", generation=self.server.turn_generation, trace_id=new_trace_id())
        self.assertTrue(result["accepted"], result)
        self.assertEqual(len(self.behaviors()), 1)

    def on_stage(self, **stage):
        found = {"x": 0.4, "depth": 1.0, "near": -0.6, "far": 4.9, "width": 3.8, "z0": 3.07, "least": 0.12, **stage}
        return patch.object(self.server.spatial, "motion_stage", lambda: found, create=True)

    def test_a_move_is_one_walk_to_that_place_on_the_stage(self):
        offered = []
        with patch.object(self.server.spatial, "offer", lambda spec: offered.append(spec) or (True, None)):
            for where, stage, target in (("left", {}, {"across": -0.6}), ("right", {}, {"across": 0.6}),
                                         ("center", {}, {"across": 0, "depth": 0}), ("closer", {}, {"depth": -0.2}),
                                         ("closer", {"depth": 0.0}, {"depth": -0.6}), ("farther", {}, {"depth": 2.5}),
                                         ("farther", {"depth": 4.0}, {"depth": 4.9}), ("back", {}, {"depth": 3.0}),
                                         ("back", {"far": 2.0}, {"depth": 2.0})):
                with self.subTest(where=where, stage=stage), self.on_stage(**stage):
                    self.assertTrue(self.native("avatar_move", {"where": where, "reason": "去那边"})["accepted"])
                    got = dict(offered[-1]["target"])
                    self.assertEqual(got.pop("kind"), "stage")
                    self.assertEqual({k: round(v, 6) for k, v in got.items()}, target)
        self.server.spatial.set_capabilities(self.server.character, {"short_walk": None, "short_walk@stage": None})
        trace = self.server._open_trace("turn-motion", self.server.turn_generation, "text", "到左边去")
        with self.on_stage():
            result = self.native("avatar_move", {"where": "left", "reason": "去左边"})
        [behavior] = self.behaviors()
        self.assertEqual(c1.check_message(behavior), [])
        self.assertEqual((result, behavior["type"], behavior["trace_id"]),
                         ({"accepted": True, "behavior_id": behavior["behavior_id"]}, "short_walk", trace["trace_id"]))
        events = self.server.trace.turn(trace["trace_id"])["events"]
        self.assertEqual(events[-1]["attrs"], {"behavior_id": result["behavior_id"], "behavior_type": "short_walk"})
        self.assertEqual(validate_stream(events), [])

    def test_a_move_without_a_stage_or_to_no_known_place_walks_nowhere(self):
        with patch.object(self.server.spatial, "motion_stage", lambda: None, create=True):
            self.assertEqual(self.native("avatar_move", {"where": "left", "reason": "去左边"}),
                             {"accepted": False, "reason": "no_stage"})
        with self.on_stage():
            for where, stage in (("closer", {"depth": 0.1, "least": 0.72}), ("closer", {"depth": -0.6}), ("left", {"x": -1.5}), ("back", {"depth": 3.0})):
                with self.subTest(where=where), self.on_stage(**stage):
                    self.assertEqual(self.native("avatar_move", {"where": where, "reason": "x"}), {"accepted": False, "reason": "already_there"})
            for args in ({"where": "up", "reason": "x"}, {"where": ["left"], "reason": "x"}, {"where": "left", "reason": ""}, {"where": "left"}):
                self.assertEqual(self.native("avatar_move", args), {"error": {"code": "invalid_arguments"}})
        self.assertEqual(self.behaviors(), [])


if __name__ == "__main__":
    unittest.main()
