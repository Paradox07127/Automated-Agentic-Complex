from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.personal import activity_assessment


class PersonalContextTests(unittest.TestCase):
    def test_activity_snapshot_is_provisional_scoped_and_expires(self):
        snapshot = {"at": 100, "mode": "reading", "state": "searching", "thread": "场地比较",
                    "evidence": ["obs-1"], "emotion": "anxious", "personality": "introverted"}
        result = activity_assessment(snapshot, now=150)
        self.assertTrue(result["available"])
        self.assertEqual(result["authority"], "inferred_hypothesis")
        self.assertEqual(result["expires_at"], 220)
        self.assertEqual(result["assessment"]["evidence"], ["obs-1"])
        self.assertNotIn("emotion", result["assessment"])
        self.assertNotIn("personality", result["assessment"])
        self.assertFalse(activity_assessment(snapshot, now=220)["available"])

    def test_unavailable_undated_future_or_infinite_context_is_not_given_a_fresh_query_time(self):
        for snapshot in ({"available": False}, {"state": "searching"}, {"at": 200}, {"at": float("nan")},
                         {"at": True}, {"at": 100, "expires_at": float("inf")}):
            self.assertFalse(activity_assessment(snapshot, now=100)["available"])

    def test_unknown_assessment_labels_are_not_upgraded_to_psychological_claims(self):
        result = activity_assessment({"at": 100, "state": "depressed", "mode": "personality-analysis", "expires_at": 99999}, now=100)
        self.assertEqual(result["assessment"], {"state": "unknown", "mode": "other"})
        self.assertEqual(result["expires_at"], 220)


if __name__ == "__main__":
    unittest.main()
