"""The activity evaluation itself is sound: every scenario loads and replays; its score is not asserted."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import activity_eval  # noqa: E402

PATHS = sorted(activity_eval.SCENARIOS.glob("*.json"))
FIELDS = {"name", "platform", "why", "events", "checks"}


class ActivityEvalTest(unittest.TestCase):
    def test_enough_scenarios(self):
        self.assertGreaterEqual(len(PATHS), 24)
        windows = [p for p in PATHS if activity_eval.load(p)["platform"] == "windows"]
        self.assertGreaterEqual(len(windows), 4)

    def test_each_scenario_replays(self):
        for path in PATHS:
            with self.subTest(path.name):
                scenario = activity_eval.load(path)
                self.assertEqual(set(scenario), FIELDS)
                self.assertIn(scenario["platform"], ("macos", "windows"))
                self.assertTrue(all(e["kind"] in activity_eval.KINDS for e in scenario["events"]))
                results = activity_eval.replay(scenario)
                self.assertEqual(len(results), len(scenario["checks"]))
                for r in results:
                    self.assertTrue(r["expect"])  # a check scores at least one key
                    self.assertEqual(set(r["actual"]), set(activity_eval.SCORED))

    def test_checks_fall_within_the_events(self):
        for path in PATHS:
            with self.subTest(path.name):
                scenario = activity_eval.load(path)
                times = [e["t"] for e in scenario["events"]]
                for check in scenario["checks"]:
                    self.assertTrue(min(times) <= check["t"] <= max(times), check)

    def scenario(self, events):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "s.json"
        path.write_text(json.dumps({"name": "s", "platform": "macos", "why": "", "events": events, "checks": []}),
                        encoding="utf-8")
        return activity_eval.load(path)

    def test_a_repeated_event_expands_to_its_times(self):
        events = self.scenario([
            {"t": 0, "every": 2, "until": 8, "kind": "coarse", "body": {"idle_s": 1.0}},
            {"t": 4, "every": 4, "until": 10, "kind": "attention", "body": {"idle_s": 2.0}},
            {"t": 4, "kind": "sessions", "body": {"session_id": "a"}}])["events"]
        self.assertEqual([(e["t"], e["kind"]) for e in events],
                         [(0, "coarse"), (2, "coarse"), (4, "coarse"), (4, "attention"), (4, "sessions"),
                          (6, "coarse"), (8, "coarse"), (8, "attention")])
        self.assertTrue(all(set(e) == {"t", "kind", "body"} for e in events))

    def test_a_ramp_grows_its_fields_per_second(self):
        events = self.scenario([
            {"t": 10, "every": 2, "until": 14, "kind": "coarse", "ramp": {"idle_s": 1.0, "input.key_idle_s": 0.5},
             "body": {"idle_s": 3.0, "input": {"key_idle_s": 0.3, "keys_10s": 0}}},
            {"t": 0.5, "every": 4, "until": 8.5, "kind": "events", "ramp": {"events.0.value_len": 6},
             "body": {"events": [{"kind": "value", "value_len": 24}]}}])["events"]
        coarse = [e["body"] for e in events if e["kind"] == "coarse"]
        self.assertEqual([b["idle_s"] for b in coarse], [3.0, 5.0, 7.0])
        self.assertEqual([b["input"]["key_idle_s"] for b in coarse], [0.3, 1.3, 2.3])
        self.assertEqual([b["input"]["keys_10s"] for b in coarse], [0, 0, 0])
        lengths = [e["body"]["events"][0]["value_len"] for e in events if e["kind"] == "events"]
        self.assertEqual(lengths, [24, 48, 72])
        self.assertTrue(all(type(n) is int for n in lengths))

    def test_a_rejected_body_fails_the_replay(self):
        scenario = {"name": "bad", "platform": "macos", "why": "", "checks": [{"t": 0.0, "activity": "unknown"}],
                    "events": [{"t": 0.0, "kind": "coarse", "body": {"idle_s": 1.0, "app": "Code"}}]}
        with self.assertRaises(ValueError):
            activity_eval.replay(scenario)


if __name__ == "__main__":
    unittest.main()
