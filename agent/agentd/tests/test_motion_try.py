"""POST /motions/try: the character page's own words generated, retargeted and kept for the preview to fetch."""
import json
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

    def test_a_try_answers_a_motion_whose_files_match_and_publishes_nothing(self):
        self.performer()
        status, reply = self.request("POST", "/motions/try", {"prompt": "  a person waves with both hands  ", "seconds": 3})
        self.assertEqual(status, 200)
        motion = reply["motion"]
        self.assertEqual(self.client.calls, [(base.SERVICE_URL, base.SERVICE["token"], [("a person waves with both hands.", 3)])])
        self.assertEqual(self.client.timeout, 30.0)
        self.assertRegex(motion["id"], r"^gm-[0-9a-f]{16}$")
        self.assertEqual((motion["package"], motion["length_s"]), ("pkg@1.0.0", 3.0))
        status, _, meta = self.fetch(f"/motions/{motion['id']}/meta")
        self.assertEqual((status, json.loads(meta)["name"]), (200, motion["id"]))
        status, _, keys = self.fetch(f"/motions/{motion['id']}/keys")
        self.assertEqual((status, json.loads(meta)["keys"], keys[:8]), (200, {"file": f"{motion['id']}.keys"}, b"EFKEY001"))
        self.assertEqual(self.behaviors(), [])
        self.assertEqual([e for e in self.server.registry.intents if e.get("event") == "motion"], [])

    def quality_case(self, *qualities, **client):
        """A try whose retarget answers qualities in turn, each over FakeRetarget's, with FakeClient(**client);
        (status, reply, seeds sent)."""
        self.performer(**client)
        seeds, qualities = [], list(qualities)
        generate = self.client.generate

        def seeded(url, token, parts, seed=None, constraints=None, timeout=None, **parameters):
            seeds.append(seed)
            return generate(url, token, parts, timeout=timeout)
        self.client.generate = seeded

        class Graded(base.FakeRetarget):
            def clip(self, npz_bytes, motion_id, kind="perform", geometry=None, *, model):
                self.quality = {**base.FakeRetarget.quality, **qualities.pop(0)}
                return super().clip(npz_bytes, motion_id, kind, geometry, model=model)
        self.server.motion._retarget = Graded
        status, reply = self.request("POST", "/motions/try", {"prompt": "jump"})
        return status, reply, seeds

    def test_a_try_whose_secondary_bones_always_fly_off_is_502_and_not_kept(self):
        status, reply, seeds = self.quality_case({"skin_offset_ratio": 4.0}, {"skin_step_deg": 95.0}, {"skin_offset_ratio": 4.0})
        self.assertEqual((status, reply), (502, {"error": "retarget_failed"}))
        self.assertEqual(len(set(seeds)), 3)
        self.assertEqual(self.server.motion.tried.rows(PACKAGE), [])
        self.assertEqual(len(self.server.motion.store._motions), 0)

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

    def test_a_retry_after_a_stretched_try_gets_only_what_is_left_of_the_budget(self):
        status, reply, seeds = self.quality_case({"skin_offset_ratio": 4.0}, {}, delay=12.0)
        self.assertEqual((status, len(seeds)), (200, 2))
        self.assertAlmostEqual(self.client.timeout, 18.0)


if __name__ == "__main__":
    unittest.main()
