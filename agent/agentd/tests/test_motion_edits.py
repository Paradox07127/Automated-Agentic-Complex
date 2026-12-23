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
from test_motion_chooser import edit, prefs_pack  # noqa: E402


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

    def put(self, chooser, **changes):
        spatial = SimpleNamespace(chooser=chooser, set_action_switches=chooser.set_action_switches)
        return MotionEdits(self.root / "edits").put("aster", spatial, changes)

    def test_what_was_off_stays_off_once_and_everything_else_stays_in_the_config(self):
        other = {"action_switches": {"cedar": {"nod": False}}, "motion_overrides": {"cedar": {"chains": {"x": False}}}}
        pools = {"user.greet": [{"clip": "wave", "weight": 3}, {"clip": "crouch", "weight": 1}]}
        self.config.write_text(json.dumps({
            "mute": True, "action_switches": {**other["action_switches"], "aster": {"touch_tap": False, "react_wave": True}},
            "motion_overrides": {**other["motion_overrides"], "aster": {
                # no action holds `crouch`
                "chains": {"shrug": False, "crouch": False, "nod": True}, "pools": pools, "blend_in": {}}}}),
            encoding="utf-8")
        chooser = self.chooser()
        self.assertEqual({i for i, on in chooser.switches.items() if not on}, {"touch_tap", "idle_shrug", "idle_ghost", "crouch"})
        self.assertFalse(chooser.open("crouch"))
        config = json.loads(self.config.read_text(encoding="utf-8"))
        self.assertEqual(config["motion_overrides"].pop("aster"), {"pools": pools, "blend_in": {}})
        self.assertEqual(config, {"mute": True, **other})
        before = self.config.stat().st_mtime_ns
        again = self.chooser()
        self.assertEqual((again.switches, self.config.stat().st_mtime_ns), (chooser.switches, before))
        self.assertEqual(self.put(again, crouch=True), [])
        self.assertTrue(again.open("crouch"))
        self.assertNotIn("crouch", self.chooser().switches)

    def test_a_motion_her_package_lacks_for_a_while_comes_back_switched_off(self):
        chooser = self.chooser()
        self.put(chooser, touch_tap=False, talk_point=False)
        rows = json.loads((self.pack / "interaction/actions.json").read_text(encoding="utf-8"))
        edit(self.pack, "interaction/actions.json", lambda d: d.update(actions=[]))
        during = self.chooser()
        self.put(during, react_wave=False)
        edit(self.pack, "interaction/actions.json", lambda d: d.update(rows))
        off = {i for i, on in self.chooser().switches.items() if not on}
        self.assertLessEqual({"touch_tap", "talk_point", "react_wave"}, off)
        # deleted by the user: the same motion imported again is on
        self.put(during, touch_tap=True)
        self.assertTrue(self.chooser().switches["touch_tap"])

    def test_the_two_settings_in_her_list_are_no_switches_of_hers(self):
        edit(self.pack, "interaction/actions.json", lambda d: d["actions"].extend(
            {"id": i, "section": "touch", "clips": None} for i in ("look_cursor", "drag_sway")))
        self.assertFalse({"look_cursor", "drag_sway"} & self.chooser().switches.keys())

    def test_a_config_that_does_not_read_costs_nothing_kept(self):
        chooser = self.chooser()
        self.assertEqual(self.put(chooser, touch_tap=False), [])
        self.config.write_text("{", encoding="utf-8")
        with self.assertLogs("motion.edits", "WARNING"):
            self.assertFalse(self.chooser().switches["touch_tap"])
        self.assertEqual(self.config.read_text(encoding="utf-8"), "{")


if __name__ == "__main__":
    unittest.main()
