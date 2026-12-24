"""POST /motions/try across a restart."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import test_motion_performer as base  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()
