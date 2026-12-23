"""The motions the user tried on the character page outlive agentd."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import test_motion_performer as base  # noqa: E402


class TriedStoreTest(base.MotionCase):
    def test_a_tried_motion_is_served_by_the_next_performer_on_the_same_state(self):
        self.settings.update(base.SERVICE)
        self.performer()
        status, reply = self.request("POST", "/motions/try", {"prompt": "a person waves", "seconds": 3})
        self.assertEqual(status, 200)
        motion = reply["motion"]
        self.assertEqual(motion["package"], "pkg@1.0.0")
        served = {name: self.fetch(f"/motions/{motion['id']}/{name}")[2] for name in ("meta", "keys")}
        self.performer()
        for name in ("meta", "keys"):
            status, _, data = self.fetch(f"/motions/{motion['id']}/{name}")
            self.assertEqual((status, data), (200, served[name]), name)
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/tracks")[::2], (404, b'{"error": "unknown_tracks"}'))


if __name__ == "__main__":
    unittest.main()
