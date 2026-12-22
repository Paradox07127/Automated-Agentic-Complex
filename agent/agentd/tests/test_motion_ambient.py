"""Ambient motions: while the user is there and idle, the generated backend pre-generates one library motion now and
then; a restless fidget plays one of them in place of the pack's fidget; a turn she starts asks for a motion marker."""
import json
from pathlib import Path
import random
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.secrets import MemorySecrets  # noqa: E402
from motion.ambient import AMBIENT_MAX, AMBIENT_PROMPTS, Ambient  # noqa: E402
from motion.performer import Performer  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402
import support  # noqa: E402
from support import wait_for  # noqa: E402
import test_motion_performer as base  # noqa: E402
from test_motion_library import PACKAGE, seed  # noqa: E402
from test_routine import facts, local, situation  # noqa: E402
from test_spatial import Quiet  # noqa: E402


def observed(**over):
    """Spatial's observe() as the tick reads it: the user idle at a window, no turn, no fullscreen."""
    return situation(activity=None, **over)


def known(**over):
    """The server's situation() as the tick reads it: the user there, at an ordinary app."""
    return facts(**{"category": "other", **over})


class TickTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)
        self.performer()
        self.driver, self.power, self.stage = "generated", True, "normal"
        self.ambient = self.made()

    def tearDown(self):
        # A generation still writing its clip, tried row or end trace holds files in the temp dir and the trace store.
        self.assertTrue(wait_for(lambda: not self.server.motion.generating() and sum("started" in a for a in self.ambient_traces())
                                 == sum("motion_id" in a or "failed" in a for a in self.ambient_traces())))
        super().tearDown()

    def made(self):
        return Ambient(self.server.motion, lambda: self.driver, lambda: 4, lambda: self.stage, power=lambda: self.power,
                       clock=self.clock, rng=random.Random(0))

    def tick(self, level="routine", s=None, f=None):
        self.ambient.tick(observed(**(s or {})), known(**(f or {})), level)

    def ambient_traces(self):
        return [attrs for kind, _, attrs in self.traced if kind == "motion.ambient"]

    def rows(self):
        return [row for row in self.server.motion.tried.rows(PACKAGE) if row["source"] == "ambient"]

    def test_one_motion_is_generated_and_kept_unplayed_when_every_condition_holds(self):
        self.tick()
        self.assertTrue(wait_for(lambda: len(self.ambient_traces()) == 2))
        [row] = self.rows()
        self.assertEqual((row["prompt"], row["plays"], row["played"]), (AMBIENT_PROMPTS[0], 0, None))
        [(_, _, [(prompt, seconds)])] = self.client.calls
        self.assertEqual(prompt, AMBIENT_PROMPTS[0])
        self.assertTrue(3.0 <= seconds <= 4.0)
        started, done = self.ambient_traces()
        self.assertEqual(started, {"started": True})
        self.assertEqual(done["motion_id"], row["id"])
        self.assertIn("ms", done)
        self.assertEqual(self.behaviors(), [])
        self.assertFalse(self.server.motion.generating())

    def test_ambient_motions_she_keeps_leave_room_for_new_ones(self):
        ids = seed(self.server.motion.tried, AMBIENT_PROMPTS[0], count=AMBIENT_MAX, source="ambient")
        self.tick()
        self.assertEqual(self.ambient_traces(), [{"skipped": "library_full"}])
        for motion_id in ids:
            self.server.motion.tried.keep(PACKAGE, motion_id, True)
        self.tick()
        self.assertTrue(wait_for(lambda: len(self.rows()) == AMBIENT_MAX + 1))

    def test_offstage_nothing_happens_at_all(self):
        self.tick(level="offstage")  # a tick that starts work traces it and marks the motion busy before it returns
        self.assertEqual((self.server.motion.generating(), self.client.calls, self.traced), (False, [], []))

    def test_hiding_her_while_the_service_starts_drops_the_motion_with_no_poll_after(self):
        class Starting:
            def __init__(self): self.entered, self.go = threading.Event(), threading.Event()
            def request(self, owner=None): pass
            def cancel(self, owner): pass
            def wait_ready(self, timeout): self.entered.set(); return self.go.wait(5)
        starting = self.server.motion.ensurer = Starting()
        self.tick()
        self.assertTrue(starting.entered.wait(5))
        self.stage = "offstage"  # Spatial's polls stop while she is hidden: no tick says so
        starting.go.set()
        self.assertTrue(wait_for(lambda: not self.server.motion.generating()))
        self.assertEqual((self.client.calls, self.rows()), ([], []))


class Restless(Quiet):
    """Quiet, whose next urges are scripted."""

    def __init__(self, *urges):
        super().__init__()
        self.urges = list(urges)

    def urge(self, relaxing):
        return self.urges.pop(0) if self.urges and relaxing else None


class FidgetTest(unittest.TestCase):
    """The Director's restless fidget on a Spatial without a chooser, with a library and a fake service off."""

    def setUp(self):
        support.enable_plugins(self, "motion_generation")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        state = Path(tmp.name)
        self.registry, self.now, self.s, self.facts = Registry(epoch=7), local(15), observed(), known()
        self.sp = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                          rng=random.Random(3), routine=Restless("fidget"))
        self.sp.begin()
        from character.behavior import Behavior
        self.sp.director.behavior = Behavior(self.registry.set_activity, lambda *_: None, clock=lambda: self.now)
        self.sp.director.facts = lambda: dict(self.facts)
        settings = MotionSettings(state, MemorySecrets())
        settings.update({"backend": "generated"})
        self.performer = Performer(settings, self.registry.publish_event,
                                   lambda: base.fixture_package(state / "pkg"), state / "cache",
                                   offer=self.sp.offer, retarget=base.FakeRetarget)
        self.share = 0.2
        self.generation = 1
        self.sp.director.ambient = Ambient(self.performer, lambda: "generated", lambda: self.generation, lambda: "normal",
                                           power=lambda: True, rng=SimpleNamespace(random=lambda: self.share,
                                                                                   uniform=lambda a, b: a))

    def poll(self):
        self.now += 1.0
        self.sp.poll()
        return self.registry.activity

    def performs(self):
        return [e for e in self.registry.intents if e.get("event") == "behavior" and e["type"] == "perform"]

    def receipt(self, behavior, phase, reason=None):
        self.sp.receipt({"behavior_id": behavior["behavior_id"], "phase": phase, "reason": reason,
                         "at_ms": int(self.now * 1000), "turn_generation": behavior["turn_generation"]})

    def test_a_library_motion_the_renderer_rejects_gives_way_to_the_pack_fidget(self):
        [motion_id] = seed(self.performer.tried, AMBIENT_PROMPTS[0], source="ambient")
        self.assertEqual(self.poll(), "relax")
        [behavior] = self.performs()
        self.receipt(behavior, "rejected", "busy")
        self.assertEqual(self.poll(), "fidget")
        self.assertEqual(len(self.performs()), 1)
        self.assertEqual(self.performer.tried.rows(PACKAGE)[0]["plays"], 0)

    def test_a_motion_that_would_leave_the_stage_from_where_she_stands_is_not_played(self):
        seed(self.performer.tried, AMBIENT_PROMPTS[0], source="ambient")
        rows, walk = self.performer.library_rows(), [[0.0, 0.0], [-1.0, 0.0]]
        self.performer.library_rows = lambda: [{**row, "path": walk} for row in rows]
        stage = {"x": 1.5, "depth": 0.0, "near": -0.6, "far": 4.9, "width": 3.8, "z0": 3.07}
        self.performer.stage = lambda: stage
        self.assertEqual(self.poll(), "fidget")
        self.assertEqual(self.performs(), [])

    def test_a_kept_motion_that_fails_the_checks_is_not_played(self):
        folder = self.performer.tried.root / "pkg" / "1.0.0"
        (folder / "gm-00000000000000aa").mkdir(parents=True)
        (folder / "gm-00000000000000aa" / "meta.json").write_text(json.dumps({"length": 2.5}), encoding="utf-8")
        (folder / "gm-00000000000000aa" / "keys.bin").write_bytes(b"EFKEY001")
        (folder / "index.json").write_text(json.dumps([
            {"id": "gm-00000000000000aa", "prompt": "A person waves.", "key": "waves", "source": "try",
             "length_s": 2.5, "checks": ["travel"], "created": 12.0, "played": None, "plays": 0, "kept": True}]),
            encoding="utf-8")
        self.assertEqual(self.poll(), "fidget")
        self.assertEqual(self.performs(), [])


if __name__ == "__main__":
    unittest.main()
