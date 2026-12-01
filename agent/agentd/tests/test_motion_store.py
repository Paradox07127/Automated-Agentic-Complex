"""The motions the user tried on the character page outlive agentd, kept per character and package version."""
import hashlib
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.performer import KEPT, package_key  # noqa: E402
import test_motion_performer as base  # noqa: E402


class TriedStoreTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)
        self.package("1.0.0")

    def package(self, version):
        root = self.state / "pkg"
        root.mkdir(exist_ok=True)
        (root / "character.json").write_text(json.dumps({"id": "aster", "version": version}), encoding="utf-8")

    def tried(self):
        status, reply = self.request("POST", "/motions/try", {"prompt": "a person waves", "seconds": 3})
        self.assertEqual(status, 200)
        return reply["motion"]

    def test_a_tried_motion_is_served_by_the_next_performer_on_the_same_state(self):
        self.performer()
        motion = self.tried()
        self.performer()
        for name, key in (("meta", "meta_sha256"), ("keys", "keys_sha256")):
            status, _, data = self.fetch(f"/motions/{motion['id']}/{name}")
            self.assertEqual((status, hashlib.sha256(data).hexdigest()), (200, motion[key]), name)
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/tracks")[::2], (404, b'{"error": "unknown_tracks"}'))

    def test_another_package_version_neither_lists_nor_serves_it_and_it_stays_on_disk(self):
        self.performer()
        motion = self.tried()
        self.package("1.1.0")
        performer = self.performer()
        self.assertEqual(performer.tried.ids(package_key(self.state / "pkg")), [])
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/meta")[0], 404)
        self.package("1.0.0")
        self.assertEqual(performer.tried.ids(package_key(self.state / "pkg")), [motion["id"]])
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/meta")[0], 200)

    def test_each_package_keeps_its_last_tried_motions(self):
        self.performer()
        ids = [self.tried()["id"] for _ in range(KEPT + 1)]
        performer = self.performer()
        self.assertEqual(performer.tried.ids(package_key(self.state / "pkg")), ids[1:])
        self.assertEqual(self.fetch(f"/motions/{ids[0]}/meta")[0], 404)
        self.assertEqual(self.fetch(f"/motions/{ids[-1]}/keys")[0], 200)
        [version] = (self.state / "motion-tried" / "aster").iterdir()
        self.assertEqual(len([p for p in version.iterdir() if p.is_dir()]), KEPT)

    def test_an_unknown_motion_without_a_current_package_is_404(self):
        def none():
            raise AttributeError("'NoneType' object has no attribute 'root'")
        self.performer(package_root=none)
        self.assertEqual(self.fetch("/motions/gm-0000000000000000/meta")[::2], (404, b'{"error": "unknown_motion"}'))

    def test_a_performed_motion_is_not_kept(self):
        self.performer().start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: self.traced))
        self.assertEqual(self.server.motion.tried.ids(package_key(self.state / "pkg")), [])


if __name__ == "__main__":
    unittest.main()
