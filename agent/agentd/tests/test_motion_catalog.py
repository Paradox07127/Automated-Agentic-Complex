"""The authored-gesture catalog a [motion:] text is matched against."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion import catalog  # noqa: E402


def package(root, actions, clips):
    animation = Path(root) / "animation"
    animation.mkdir(parents=True)
    (animation / "actions.json").write_text(json.dumps({"schema": "endfield-character-actions-v1", "actions": actions}), encoding="utf-8")
    (animation / "clip-catalog.json").write_text(json.dumps({"schema": "endfield-clip-catalog-v1", "clips": clips}), encoding="utf-8")


class GesturesTest(unittest.TestCase):
    def load(self, actions):
        with tempfile.TemporaryDirectory() as root:
            package(root, actions, [{"name": "a", "length": 1.0}, {"name": "b", "length": 3.0}])
            return catalog.load(Path(root))

    def test_rows_outside_the_phrase_table_match_by_their_gestures(self):
        found = self.load([
            {"id": "greet_short", "section": "talk", "clips": ["a"], "gestures": ["wave"]},
            {"id": "greet_long", "section": "talk", "clips": ["b"], "gestures": ["wave", "bow"]},
            {"id": "dialog_single_wave", "section": "talk", "clips": ["a"]},
        ])
        self.assertEqual(catalog.named("waves her hand", 3, found), ("greet_long", "wave", 3.0))
        self.assertEqual(catalog.named("waves her hand", 1, found), ("greet_short", "wave", 1.0))
        self.assertEqual(catalog.named("Bows slightly.", 1, found), ("greet_long", "bow", 3.0))
        self.assertIsNone(catalog.named("nods her head", 1, found))
        self.assertEqual(catalog.phrases(found), ["waves her hand", "bows slightly"])

    def test_only_the_phrase_itself_names_a_gesture(self):
        found = self.load([
            {"id": "hands_up", "section": "talk", "clips": ["a"], "gestures": ["surrender"]},
            {"id": "clasp", "section": "talk", "clips": ["a"], "gestures": ["clasp_hands"]},
        ])
        self.assertIsNone(catalog.named("raises both arms in celebration", 1, found))
        self.assertIsNone(catalog.named("claps both hands together", 1, found))
        self.assertEqual(catalog.named("Raises both hands  in surrender!", 1, found), ("hands_up", "surrender", 1.0))

    def test_optional_duration_suffix_and_omitted_seconds_normalize_cleanly(self):
        found = self.load([
            {"id": "greet_short", "section": "talk", "clips": ["a"], "gestures": ["wave"]},
            {"id": "greet_long", "section": "talk", "clips": ["b"], "gestures": ["wave", "bow"]},
        ])
        # Omitted seconds defaults to 3.0 s.
        self.assertEqual(catalog.named("waves her hand", None, found), ("greet_long", "wave", 3.0))
        self.assertEqual(catalog.named("She bows slightly", None, found), ("greet_long", "bow", 3.0))
        # Inline |<seconds> suffix is parsed when present, and explicit seconds still wins when given.
        self.assertEqual(catalog.named("waves her hand|1.0", None, found), ("greet_short", "wave", 1.0))
        self.assertEqual(catalog.named("She waves her hand | 1.0", 3.0, found), ("greet_long", "wave", 3.0))
        # Invalid or out-of-range duration suffixes are not silently stripped.
        self.assertIsNone(catalog.named("waves her hand|bad", 1, found))
        self.assertIsNone(catalog.named("waves her hand|99", 1, found))


if __name__ == "__main__":
    unittest.main()
