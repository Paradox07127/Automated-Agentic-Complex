"""POST /motions/try across a restart."""
from pathlib import Path
import sys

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
