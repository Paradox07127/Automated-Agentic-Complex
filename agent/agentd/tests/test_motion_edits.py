"""What config.json held of a character's motion switches moves into her own file."""
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace
import unittest

import support  # noqa: F401

from motion.chooser import MotionChooser  # noqa: E402
from motion.edits import MotionEdits  # noqa: E402
from test_motion_chooser import prefs_pack  # noqa: E402


class MotionEditsTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.pack, self.config = prefs_pack(self.root), self.root / "config.json"

    def chooser(self):
        """agentd starting."""
        chooser = MotionChooser(self.pack)
        MotionEdits(self.root / "edits", self.config).apply("aster", chooser)
        return chooser

    def test_what_was_off_stays_off_and_the_settings_that_are_no_motions_stay_in_the_config(self):
        other = {"action_switches": {"cedar": {"nod": False}}, "motion_overrides": {"cedar": {"chains": {"x": False}}}}
        # `crouch` belongs to no action; one pool of its own drew it, another list the user changed does too
        pools = {"user.greet": [{"clip": "wave", "weight": 3}, {"clip": "crouch", "weight": 1}]}
        self.config.write_text(json.dumps({
            "mute": True, "action_switches": {**other["action_switches"], "aster": {
                "touch_tap": False, "react_wave": True, "gone": False, "look_cursor": False}},
            "motion_overrides": {**other["motion_overrides"], "aster": {
                "chains": {"shrug": False, "crouch": False, "nod": True}, "pools": pools, "blend_in": {}}}}),
            encoding="utf-8")
        chooser = self.chooser()
        self.assertEqual({i for i, on in chooser.switches.items() if not on}, {"touch_tap", "idle_shrug", "idle_ghost"})
        config = json.loads(self.config.read_text(encoding="utf-8"))
        mine = config["motion_overrides"].pop("aster")
        self.assertEqual({key: [r["clip"] for r in rows] for key, rows in mine.pop("pools").items()},
                         {"user.greet": ["wave"], "idle.t1": ["nod", "shrug", "stretch"]})
        self.assertEqual((config["action_switches"].pop("aster"), mine), ({"look_cursor": False}, {"blend_in": {}}))
        self.assertEqual(config, {"mute": True, **other})
        before = self.config.stat().st_mtime_ns
        self.assertEqual((self.chooser().switches, self.config.stat().st_mtime_ns), (chooser.switches, before))

    def test_a_config_that_does_not_read_costs_nothing_kept(self):
        edits = MotionEdits(self.root / "edits")
        chooser = MotionChooser(self.pack)
        edits.apply("aster", chooser)
        spatial = SimpleNamespace(chooser=chooser, set_action_switches=chooser.set_action_switches)
        self.assertEqual(edits.put("aster", spatial, {"touch_tap": False}), [])
        self.config.write_text("{", encoding="utf-8")
        with self.assertLogs("motion.edits", "WARNING"):
            self.assertFalse(self.chooser().switches["touch_tap"])
        self.assertEqual(self.config.read_text(encoding="utf-8"), "{")


if __name__ == "__main__":
    unittest.main()
