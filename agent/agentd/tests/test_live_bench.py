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


if __name__ == "__main__":
    unittest.main()
