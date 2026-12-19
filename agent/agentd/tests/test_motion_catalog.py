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


class LoadTest(unittest.TestCase):
    def test_only_released_gestures_within_c1_length_bounds_are_in(self):
        with tempfile.TemporaryDirectory() as root:
            package(root, [
                {"id": "wave", "section": "talk", "clips": ["a", "b"]},
                {"id": "gift", "section": "touch", "clips": ["a"], "duration": 5.5},
                {"id": "walk", "section": "move", "clips": ["a"]},
                {"id": "seat", "section": "idle", "clips": None, "command": "seat", "duration": 12},
                {"id": "turn", "section": "react", "clips": ["a"], "unavailable_reason": "not yet"},
                {"id": "short", "section": "idle", "clips": ["short"]},
                {"id": "long", "section": "idle", "clips": ["long"]},
                {"id": "lost", "section": "idle", "clips": ["a", "missing"]},
                {"id": "none", "section": "idle", "clips": []},
            ], [{"name": "a", "length": 1.25}, {"name": "b", "length": 2.0}, {"name": "short", "length": 0.1}, {"name": "long", "length": 10.5}])
            self.assertEqual(catalog.load(Path(root)), {"wave": {"length_s": 3.25, "clips": ["a", "b"], "gestures": []},
                                                  "gift": {"length_s": 5.5, "clips": ["a"], "gestures": []}})

    def test_a_package_without_animation_files_has_no_gestures(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertEqual(catalog.load(Path(root)), {})
            self.assertEqual(catalog.load(Path(root) / "missing"), {})

    def test_a_package_with_gestures_lists_them_on_every_row(self):
        with tempfile.TemporaryDirectory() as root:
            package(root, [
                {"id": "hello", "section": "talk", "clips": ["a"], "gestures": ["wave", "bow"]},
                {"id": "plain", "section": "idle", "clips": ["a"]},
            ], [{"name": "a", "length": 1.25}])
            self.assertEqual(catalog.load(Path(root)), {"hello": {"length_s": 1.25, "clips": ["a"], "gestures": ["wave", "bow"]},
                                                  "plain": {"length_s": 1.25, "clips": ["a"], "gestures": []}})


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

    def test_a_package_with_gestures_ignores_the_phrase_table_ids(self):
        found = self.load([
            {"id": "dialog_single_wave", "section": "talk", "clips": ["a"]},
            {"id": "greet", "section": "talk", "clips": ["b"], "gestures": ["bow"]},
        ])
        self.assertIsNone(catalog.named("waves her hand", 1, found))
        self.assertEqual(catalog.phrases(found), ["bows slightly"])

    def test_a_package_without_gestures_matches_nothing(self):
        found = self.load([
            {"id": "dialog_single_wave", "section": "talk", "clips": ["a"]},
            {"id": "greet", "section": "talk", "clips": ["b"]},
        ])
        self.assertIsNone(catalog.named("waves her hand", 3, found))
        self.assertEqual(catalog.phrases(found), [])

    def test_an_equal_length_tie_plays_the_first_row(self):
        found = self.load([
            {"id": "row_one", "section": "talk", "clips": ["a"], "gestures": ["wave"]},
            {"id": "row_two", "section": "talk", "clips": ["a"], "gestures": ["wave"]},
        ])
        self.assertEqual(catalog.named("waves her hand", 1, found), ("row_one", "wave", 1.0))

    def test_only_the_phrase_itself_names_a_gesture(self):
        found = self.load([
            {"id": "hands_up", "section": "talk", "clips": ["a"], "gestures": ["surrender"]},
            {"id": "clasp", "section": "talk", "clips": ["a"], "gestures": ["clasp_hands"]},
        ])
        self.assertIsNone(catalog.named("raises both arms in celebration", 1, found))
        self.assertIsNone(catalog.named("claps both hands together", 1, found))
        self.assertEqual(catalog.named("Raises both hands  in surrender!", 1, found), ("hands_up", "surrender", 1.0))

    def test_leading_she_or_her_prefix_is_normalized_case_insensitively(self):
        found = self.load([
            {"id": "greet_short", "section": "talk", "clips": ["a"], "gestures": ["wave"]},
            {"id": "greet_long", "section": "talk", "clips": ["b"], "gestures": ["wave", "bow"]},
        ])
        self.assertEqual(catalog.named("She waves her hand", 3, found), ("greet_long", "wave", 3.0))
        self.assertEqual(catalog.named("SHE   waves her hand!", 1, found), ("greet_short", "wave", 1.0))
        self.assertEqual(catalog.named("her bows slightly.", 1, found), ("greet_long", "bow", 3.0))
        self.assertEqual(catalog.named("Her waves her hand", 3, found), ("greet_long", "wave", 3.0))
        self.assertIsNone(catalog.named("she claps both hands together", 1, found))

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
