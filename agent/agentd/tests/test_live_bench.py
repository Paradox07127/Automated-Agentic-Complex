"""The live benchmark harness still drives a real session over a loopback socket."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live_bench.run import bench


class LiveBenchTest(unittest.TestCase):
    def test_single_click_reports_the_click_path_timings(self):
        report, records = bench("single_click", runs=2)
        self.assertEqual(report["failures"], [])
        self.assertEqual([r["verified"] for r in records], [1, 1])
        self.assertEqual(report["model_requests"], 2)
        for name in ("ready", "submit_to_first_frame", "video_queue_to_send", "send_to_first_token",
                     "submit_to_first_action", "submit_to_point", "action_to_readback", "submit_to_verified"):
            self.assertIn(name, report["samples"])
        self.assertEqual(report["turn"]["submit_to_verified"]["count"], 2)
        self.assertIn("request_to_first_token", report["warm"]["turn"])

    def test_a_wizard_request_keeps_going_one_view_at_a_time_and_never_repeats_a_submission(self):
        # Each scenario's expect holds its presses, verified steps, last page and end reason.
        for name, requests in (("eleven-lines", 1), ("until", 11), ("until-overshoot", 11), ("repeat-submit", 1)):
            with self.subTest(name):
                report, records = bench(name, runs=2)
                self.assertEqual(report["failures"], [])
                self.assertEqual(report["model_requests"], 2 * requests)


if __name__ == "__main__":
    unittest.main()
