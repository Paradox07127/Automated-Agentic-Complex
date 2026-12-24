"""What the user changed of a character's motions is kept apart from her package, and what config.json held of it is copied there once."""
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
        return MotionEdits(self.root / "edits").put_switches("aster", spatial, changes)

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

    def test_the_settings_and_the_view_turns_of_an_older_package_in_her_list_are_no_switches_of_hers(self):
        edit(self.pack, "interaction/actions.json", lambda d: d["actions"].extend(
            {"id": i, "section": "touch", "clips": None, "command": command}
            for i, command in (("look_cursor", None), ("drag_sway", None), ("camera_left", "camera"))))
        self.config.write_text(json.dumps({"action_switches": {"aster": {"camera_left": False}}}), encoding="utf-8")
        self.assertFalse({"look_cursor", "drag_sway", "camera_left"} & self.chooser().switches.keys())

    def test_the_lists_a_config_held_are_kept_as_what_they_change_of_the_package(self):
        pool = dict(MotionChooser(self.pack).pack.base_pool("idle.t1"))
        gone, *rest = sorted(pool)
        self.config.write_text(json.dumps({"motion_overrides": {"aster": {
            "pools": {"idle.t1": [{"clip": c, "weight": pool[c] * 100} for c in rest] + [{"clip": "wave", "weight": 300}]}, "blend_in": {"wave": 0.4},
            "normal": 100}}}), encoding="utf-8")
        self.assertEqual(dict(self.chooser().pool_overrides["idle.t1"]).keys(), {*rest, "wave"} - {"crouch"})
        saved = json.loads((self.root / "edits/aster.json").read_text(encoding="utf-8"))
        self.assertEqual((saved["lists"], saved["blend"]), ({"idle.t1": {gone: 0, "wave": 3}}, {"wave": 0.4}))
        # A new version of the package brings a motion: it joins the list the user changed.
        edit(self.pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"][0]["pool"].append({"clip": "glance", "weight": 5}))
        chooser = self.chooser()
        self.assertEqual({c: w for c, w in chooser.pool_overrides["idle.t1"] if c in ("glance", "wave", gone)}, {"glance": 5, "wave": 3})

    def test_links_taken_from_her_package_first_leave_the_rest_to_be_taken_from_the_config(self):
        self.config.write_text(json.dumps({"action_switches": {"aster": {"touch_tap": False}}, "motion_overrides": {"aster": {
            "pools": {"idle.t1": [{"clip": "wave", "weight": 3}]}, "blend_in": {"wave": 0.4}}}}), encoding="utf-8")
        edits = MotionEdits(self.root / "edits", self.config)
        edits.put_links("aster", {"shrug": {"next": "stretch"}})
        chooser = self.chooser()
        self.assertEqual((chooser.switches["touch_tap"], chooser.pool_overrides["idle.t1"], json.loads((self.root / "edits/aster.json").read_text(encoding="utf-8"))["blend"]),
                         (False, [("wave", 3)], {"wave": 0.4}))
        self.assertEqual(edits.links("aster"), {"shrug": {"next": "stretch"}})

    def test_a_link_to_a_clip_the_package_lacks_leaves_the_package_s_own(self):
        links = {"shrug": {"next": "stretch"}, "wave": {"next": "gone"}, "gone": {"next": "nod"}}
        pack = MotionChooser(self.pack, links=links).pack
        self.assertEqual((pack.chain("shrug"), pack.chain("wave")), (["shrug", "stretch"], MotionChooser(self.pack).pack.chain("wave")))

    def test_a_link_that_closes_a_circle_in_a_new_package_leaves_the_other_links_in_effect(self):
        links = {"shrug": {"next": "stretch"}, "stretch": {"next": "shrug"}, "wave": {"next": "nod"}}
        pack = MotionChooser(self.pack, links={**links, "nod": {"hold_seconds": 2}}).pack
        self.assertEqual((pack.chain("shrug"), pack.chain("wave")), (MotionChooser(self.pack).pack.chain("shrug"), ["wave", "nod"]))
        self.assertEqual(pack.links, {**{c: MotionChooser(self.pack, links={c: {"next": None}}).pack.links[c] for c in ("shrug", "stretch")},
                                      "wave": {"next": "nod"}, "nod": {"hold_seconds": 2}})

    def test_what_is_malformed_in_the_config_is_left_out_and_the_rest_taken(self):
        self.config.write_text(json.dumps({"action_switches": {"aster": {"touch_tap": False}}, "motion_overrides": {"aster": {"normal": 0,
            "pools": {"idle.t1": [{"clip": "wave", "weight": 3}], "idle.t2": [{"clip": "wave"}], "work.nod": "wave"},
            "blend_in": {"wave": 0.4, "nod": "long"}}}}), encoding="utf-8")
        chooser = self.chooser()
        self.assertEqual((chooser.switches["touch_tap"], chooser.pool_overrides["idle.t1"], json.loads((self.root / "edits/aster.json").read_text(encoding="utf-8"))["blend"]),
                         (False, [("wave", 3)], {"wave": 0.4}))

    def test_a_config_that_does_not_read_is_read_at_the_next_start(self):
        self.config.write_text("{", encoding="utf-8")
        with self.assertLogs("motion.edits", "WARNING"):
            self.assertTrue(self.chooser().switches["touch_tap"])
        self.config.write_text(json.dumps({"action_switches": {"aster": {"touch_tap": False}}}), encoding="utf-8")
        self.assertFalse(self.chooser().switches["touch_tap"])


if __name__ == "__main__":
    unittest.main()
