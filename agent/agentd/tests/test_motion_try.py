"""POST /motions/try across a restart."""
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import test_motion_performer as base  # noqa: E402


class TryRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def test_a_tried_motion_is_served_by_the_next_performer_on_the_same_state(self):
        self.performer()

        def generate(prompt):
            return self.request("POST", "/motions/try", {"prompt": prompt, "seconds": 3})[1]["motion"]["id"]

        for short, sent in (("向右走。", "向右走。"), ("左に歩く", "左に歩く"), ("looks back?", "A person looks back?")):
            with self.subTest(short):
                keys = self.fetch(f"/motions/{generate(short)}/keys")[2]
                self.assertTrue(keys.endswith(b"NPZ " + sent.encode()))
        prompt = "向右走" * 100  # A full prompt must reach the service intact, without exceeding its limit.
        motion = generate(prompt)
        files = [f"/motions/{motion}/{name}" for name in ("meta", "keys")]
        served = [self.fetch(path) for path in files]
        self.assertTrue(served[1][2].endswith(prompt.encode()))
        self.performer()
        self.assertEqual([self.fetch(path) for path in files], served)
        self.assertEqual([status for status, *_ in served], [200, 200])

    def test_a_motion_that_fails_a_check_says_so_and_only_the_user_plays_it(self):
        performer = self.performer()
        performer._retarget = type("Retarget", (base.FakeRetarget,), {"quality": {**base.FakeRetarget.quality, "toe_min_cm": -9.0}})
        status, answer = self.request("POST", "/motions/try", {"prompt": "waves", "seconds": 3})
        self.assertEqual((status, answer["motion"]["checks"]), (200, ["floor"]))
        kept = f"/motions/library/{answer['motion']['id']}"
        self.assertEqual(self.request("PUT", kept, {"kept": True})[1]["checks"], ["floor"])
        self.assertEqual(performer.library_prompts(), [])
        with patch("motion.performer.random.random", return_value=0.0):
            self.assertFalse(performer.play_favourite(performer.offer))
        performer._retarget, performer._retargets, performer._models = base.FakeRetarget, {}, {}
        self.client.calls.clear()
        performer.start([("waves", 3.0)], 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: self.behaviors()))
        self.assertEqual(len(self.client.calls), 1, "she makes her own")
        self.assertEqual(self.request("POST", kept + "/play"), (200, {"accepted": True}))
