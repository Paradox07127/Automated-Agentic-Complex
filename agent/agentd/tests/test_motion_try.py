"""POST /motions/try across a restart and a reset."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import test_motion_performer as base  # noqa: E402
from test_motion_library import PACKAGE  # noqa: E402


class TryRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def test_a_tried_motion_is_served_by_the_next_performer_on_the_same_state(self):
        self.performer()
        motion = self.request("POST", "/motions/try", {"prompt": "a person waves", "seconds": 3})[1]["motion"]
        files = [f"/motions/{motion['id']}/{name}" for name in ("meta", "keys")]
        served = [self.fetch(path) for path in files]
        self.performer()
        self.assertEqual([self.fetch(path) for path in files], served)
        self.assertEqual([status for status, *_ in served], [200, 200])

    def test_a_reset_leaves_no_try_to_fetch_and_one_it_cuts_short_keeps_nothing(self):
        performer = self.performer()
        motion = self.request("POST", "/motions/try", {"prompt": "a person waves"})[1]["motion"]
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/meta")[0], 200)
        performer.clear_library()
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/meta")[0], 404)
        generate = self.client.generate

        def reset_meanwhile(*args, **kwargs):
            performer.clear_library()
            return generate(*args, **kwargs)
        self.client.generate = reset_meanwhile
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "a person bows"}), (502, {"error": "reset"}))
        self.assertEqual((performer.tried.rows(PACKAGE), len(performer.store._motions)), ([], 0))


if __name__ == "__main__":
    unittest.main()
