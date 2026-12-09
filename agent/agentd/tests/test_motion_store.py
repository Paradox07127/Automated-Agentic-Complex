"""The motions the user tried on the character page outlive agentd, kept per character and package version."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.performer import LIBRARY_LOOSE  # noqa: E402
import test_motion_performer as base  # noqa: E402


class TriedStoreTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)
        self.version = "1.0.0"

    def performer(self, package=None, **kwargs):
        return super().performer(package or (lambda: base.fixture_package(self.state / "aster", self.version)), **kwargs)

    def tried(self):
        status, reply = self.request("POST", "/motions/try", {"prompt": "a person waves", "seconds": 3})
        self.assertEqual(status, 200)
        return reply["motion"]

    def test_a_tried_motion_is_served_by_the_next_performer_on_the_same_state(self):
        self.performer()
        motion = self.tried()
        self.assertEqual(motion["package"], "aster@1.0.0")
        served = {name: self.fetch(f"/motions/{motion['id']}/{name}")[2] for name in ("meta", "keys")}
        self.performer()
        for name in ("meta", "keys"):
            status, _, data = self.fetch(f"/motions/{motion['id']}/{name}")
            self.assertEqual((status, data), (200, served[name]), name)
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/tracks")[::2], (404, b'{"error": "unknown_tracks"}'))

    def test_another_package_version_neither_lists_nor_serves_it_and_it_stays_on_disk(self):
        self.performer()
        motion = self.tried()
        self.version = "1.1.0"
        self.performer()
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/meta")[0], 404)
        self.version = "1.0.0"
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/meta")[0], 200)

    def test_each_package_keeps_its_last_tried_motions(self):
        self.performer()
        ids = [self.tried()["id"] for _ in range(LIBRARY_LOOSE + 1)]
        self.performer()
        self.assertEqual(self.fetch(f"/motions/{ids[0]}/meta")[0], 404)
        self.assertEqual(self.fetch(f"/motions/{ids[-1]}/keys")[0], 200)
        [version] = (self.state / "motion-tried" / "aster").iterdir()
        self.assertEqual({p.name for p in version.iterdir() if p.is_dir()}, set(ids[1:]))

    def test_an_unknown_motion_without_a_current_package_is_404(self):
        def none():
            raise AttributeError("'NoneType' object has no attribute 'root'")
        self.performer(package=none)
        self.assertEqual(self.fetch("/motions/gm-0000000000000000/meta")[::2], (404, b'{"error": "unknown_motion"}'))

    def test_a_performed_motion_is_kept_with_the_tried_ones(self):
        self.performer().start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: self.traced))
        [meta] = (self.state / "motion-tried" / "aster" / self.version).rglob("meta.json")
        self.assertEqual(meta.parent.name, self.behaviors()[0]["motion"]["id"])


if __name__ == "__main__":
    unittest.main()
