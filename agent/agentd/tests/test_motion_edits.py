"""What config.json held of a character's motion switches is copied to her own file once."""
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

    def test_what_was_off_in_the_config_stays_off_until_the_user_switches_it_on(self):
        saved = json.dumps({
            "action_switches": {"cedar": {"nod": False}, "aster": {"touch_tap": False, "react_wave": True}},
            # no action holds `crouch`
            "motion_overrides": {"aster": {"chains": {"shrug": False, "crouch": False, "nod": True}, "pools": {}}}})
        self.config.write_text(saved, encoding="utf-8")
        chooser = self.chooser()
        self.assertEqual({i for i, on in chooser.switches.items() if not on}, {"touch_tap", "idle_shrug", "idle_ghost", "crouch"})
        self.assertFalse(chooser.open("crouch"))
        again = self.chooser()
        self.assertEqual(again.switches, chooser.switches)
        self.assertEqual(self.put(again, crouch=True), [])
        self.assertTrue(again.open("crouch"))
        self.assertNotIn("crouch", self.chooser().switches)
        self.assertEqual(self.config.read_text(encoding="utf-8"), saved)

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

    def test_a_config_that_does_not_read_is_read_at_the_next_start(self):
        self.config.write_text("{", encoding="utf-8")
        with self.assertLogs("motion.edits", "WARNING"):
            self.assertTrue(self.chooser().switches["touch_tap"])
        self.config.write_text(json.dumps({"action_switches": {"aster": {"touch_tap": False}}}), encoding="utf-8")
        self.assertFalse(self.chooser().switches["touch_tap"])


if __name__ == "__main__":
    unittest.main()
