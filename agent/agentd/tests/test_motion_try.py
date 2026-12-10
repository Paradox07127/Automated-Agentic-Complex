"""POST /motions/try: the character page's own words generated, retargeted and kept for the preview to fetch."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.performer import PROMPT_MAX, ServiceError  # noqa: E402
import test_motion_performer as base  # noqa: E402


class TryRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def test_a_try_answers_a_motion_whose_files_match_and_publishes_nothing(self):
        self.performer()
        status, reply = self.request("POST", "/motions/try", {"prompt": "  a person waves with both hands  ", "seconds": 3})
        self.assertEqual(status, 200)
        motion = reply["motion"]
        self.assertEqual(self.client.calls, [(base.SERVICE_URL, base.SERVICE["token"], "a person waves with both hands", 3)])
        self.assertEqual(self.client.timeout, 30.0)
        self.assertRegex(motion["id"], r"^gm-[0-9a-f]{16}$")
        self.assertEqual((motion["package"], motion["length_s"]), ("pkg@1.0.0", 3.0))
        status, _, meta = self.fetch(f"/motions/{motion['id']}/meta")
        self.assertEqual((status, json.loads(meta)["name"]), (200, motion["id"]))
        status, _, keys = self.fetch(f"/motions/{motion['id']}/keys")
        self.assertEqual((status, json.loads(meta)["keys"], keys[:8]), (200, {"file": f"{motion['id']}.keys"}, b"EFKEY001"))
        self.assertEqual(self.behaviors(), [])
        self.assertEqual([e for e in self.server.registry.intents if e.get("event") == "motion"], [])

    def test_seconds_default_to_four(self):
        self.performer()
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "jump"})[0], 200)
        self.assertEqual(self.client.calls[0][3], 4.0)

    def test_a_bad_body_is_refused_before_the_service(self):
        self.performer()
        for body in ({}, {"prompt": ""}, {"prompt": "   "}, {"prompt": "x" * (PROMPT_MAX + 1)}, {"prompt": 3},
                     {"prompt": "jump", "seconds": 0.5}, {"prompt": "jump", "seconds": True}, {"prompt": "jump", "seconds": 10 ** 400},
                     {"prompt": "jump", "seed": 1}, []):
            self.assertEqual(self.request("POST", "/motions/try", body), (400, {"error": "invalid_motion_try"}), body)
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "x" * PROMPT_MAX})[0], 200)
        self.assertEqual(len(self.client.calls), 1)

    def test_no_service_is_409_and_a_failing_service_502_with_its_reason(self):
        self.performer(service_url=None)
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "jump"}), (409, {"error": "no_service"}))
        self.assertEqual(self.client.calls, [])
        self.performer(error=ServiceError("http_503"))
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "jump"}), (502, {"error": "http_503"}))

    def test_a_retarget_that_fails_is_502_retarget_failed(self):
        self.performer()

        class Broken(base.FakeRetarget):
            def clip(self, npz_bytes, motion_id, kind="perform", geometry=None, *, model):
                raise ValueError("no hips")
        self.server.motion._retarget = Broken
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "jump"}), (502, {"error": "retarget_failed"}))

    def test_a_retarget_without_a_playable_length_is_502(self):
        self.performer()
        for length in (None, 12.0):
            class Unplayable(base.FakeRetarget):
                def clip(self, npz_bytes, motion_id, kind="perform", geometry=None, *, model):
                    meta, keys, tracks = super().clip(npz_bytes, motion_id, kind, geometry, model=model)
                    if length is None:
                        del meta["length"]
                    else:
                        meta["length"] = length
                    return meta, keys, tracks
            self.server.motion._retarget, self.server.motion._retargets = Unplayable, {}
            self.assertEqual(self.request("POST", "/motions/try", {"prompt": "jump"}), (502, {"error": "retarget_failed"}),
                             length)

    def test_the_generated_backend_switch_is_not_needed_to_try(self):
        self.performer()
        self.settings.update({"backend": "game"})
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "jump"})[0], 200)


if __name__ == "__main__":
    unittest.main()
