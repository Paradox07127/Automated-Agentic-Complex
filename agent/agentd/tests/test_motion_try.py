"""POST /motions/try: the character page's own words generated, retargeted and kept for the preview to fetch."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.performer import PROMPT_MAX, ServiceError  # noqa: E402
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

    def quality_case(self, *qualities, **client):
        """A try whose retarget answers qualities in turn, each over FakeRetarget's, with FakeClient(**client);
        (status, reply, seeds sent)."""
        self.performer(**client)
        seeds, qualities = [], list(qualities)
        generate = self.client.generate

        def seeded(url, token, prompt, seconds, seed=None, constraints=None, timeout=None):
            seeds.append(seed)
            return generate(url, token, prompt, seconds, timeout=timeout)
        self.client.generate = seeded

        class Graded(base.FakeRetarget):
            def clip(self, npz_bytes, motion_id, kind="perform", geometry=None, *, model):
                self.quality = {**base.FakeRetarget.quality, **qualities.pop(0)}
                return super().clip(npz_bytes, motion_id, kind, geometry, model=model)
        self.server.motion._retarget = Graded
        status, reply = self.request("POST", "/motions/try", {"prompt": "jump"})
        return status, reply, seeds

    def test_a_try_whose_secondary_bones_fly_off_twice_is_502_and_not_kept(self):
        status, reply, seeds = self.quality_case({"skin_offset_ratio": 4.0}, {"skin_step_deg": 95.0})
        self.assertEqual((status, reply), (502, {"error": "retarget_failed"}))
        self.assertEqual(len(seeds), 2)
        self.assertIsNone(seeds[0])
        self.assertIsNotNone(seeds[1])
        self.assertEqual(self.server.motion.tried.rows(PACKAGE), [])
        self.assertEqual(len(self.server.motion.store._motions), 0)

    def test_a_try_whose_secondary_bones_fly_off_once_keeps_the_second(self):
        status, reply, seeds = self.quality_case({"skin_offset_ratio": 4.0}, {})
        self.assertEqual(status, 200)
        self.assertEqual(len(seeds), 2)
        [row] = self.server.motion.tried.rows(PACKAGE)
        self.assertEqual((row["id"], row["checks"]), (reply["motion"]["id"], []))

    def test_a_retry_after_a_stretched_try_gets_only_what_is_left_of_the_budget(self):
        status, reply, seeds = self.quality_case({"skin_offset_ratio": 4.0}, {}, delay=20.0)
        self.assertEqual((status, len(seeds)), (200, 2))
        self.assertAlmostEqual(self.client.timeout, 10.0)

    def test_a_stretched_try_with_no_budget_left_is_not_retried(self):
        status, reply, seeds = self.quality_case({"skin_offset_ratio": 4.0}, {}, delay=29.5)
        self.assertEqual((status, reply, len(seeds)), (502, {"error": "retarget_failed"}, 1))

    def test_a_try_whose_toes_sink_is_kept_with_its_failed_check(self):
        status, reply, seeds = self.quality_case({"toe_min_cm": -7.0})
        self.assertEqual((status, len(seeds)), (200, 1))
        [row] = self.server.motion.tried.rows(PACKAGE)
        self.assertEqual((row["id"], row["checks"]), (reply["motion"]["id"], ["floor"]))

    def test_the_generated_backend_switch_is_not_needed_to_try(self):
        self.performer()
        self.settings.update({"backend": "game"})
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "jump"})[0], 200)


if __name__ == "__main__":
    unittest.main()
