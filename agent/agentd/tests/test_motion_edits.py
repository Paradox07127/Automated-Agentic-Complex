"""What the user changed of a character's motions is kept apart from her package, and what config.json held of it is copied there once."""
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

import support  # noqa: F401

from character_library import Library  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from infra import set_aside  # noqa: E402
from motion.edits import MotionEdits, NotStored  # noqa: E402
from test_character_library import fixture, tool_command  # noqa: E402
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
        edit(self.pack, "interaction/actions.json", lambda d: d["actions"][0].update(id="ui_tap"))
        self.assertFalse(self.chooser().switches["ui_tap"])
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

    def test_the_settings_in_her_list_are_no_switches_of_hers(self):
        edit(self.pack, "interaction/actions.json", lambda d: d["actions"].extend(
            {"id": i, "section": "touch", "clips": None} for i in ("look_cursor", "drag_sway")))
        self.assertFalse({"look_cursor", "drag_sway"} & self.chooser().switches.keys())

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


def rows(change):
    return lambda pack: edit(pack, "animation/actions.json", lambda d: d.update(actions=change(d["actions"])))


def version_package(root, version, change=lambda pack: None, of=lambda tree: None):
    """The package file of aster's version, made in root, whose motion entries change(pack) edits and the whole tree of(tree)."""
    source = root / f"source-{len(list(root.iterdir()))}"
    fixture(source / "aster", "aster")
    pack = prefs_pack(source)
    rows(lambda rows: [r for r in rows if r["id"] != "idle_ghost"])(pack)  # its clip is missing: always off
    change(pack)
    motions = json.loads((pack / "presentation.json").read_text(encoding="utf-8"))
    (pack / "presentation.json").unlink()
    shutil.copytree(pack, source / "aster", dirs_exist_ok=True)
    edit(source / "aster", "presentation.json", lambda d: d.update(animation=motions["animation"], interaction=motions["interaction"]))
    edit(source / "aster", "character.json", lambda d: d.update(version=version))
    of(source / "aster")
    return support.pack(source / "aster")


class NewVersionTest(unittest.TestCase):
    """A new version of her package, installed as the app's import does it, under what the user changed of her motions."""
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.edits = MotionEdits(self.root / "edits")

    def install(self, version, change=lambda pack: None):
        """Her chooser of the version whose motion entries change(pack) edits."""
        source = version_package(self.root, version, change)
        done = tool_command("character_tool.py", "install", source, "--library", self.root / "library", "--replace", "--expect", "aster")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return self.started()

    def started(self):
        package = Library(self.root / "library").package("aster")
        chooser = MotionChooser(package.root)
        self.edits.apply("aster", chooser)
        return chooser

    def switch(self, chooser, **changes):
        spatial = SimpleNamespace(chooser=chooser, set_action_switches=chooser.set_action_switches)
        self.assertEqual(self.edits.put_switches("aster", spatial, changes), [])

    def put_pools(self, chooser, pools):
        spatial = SimpleNamespace(chooser=chooser, set_motion_overrides=lambda o: chooser.set_motion_overrides(**o))
        self.assertEqual(self.edits.put_overrides("aster", spatial, {"pools": pools, "blend_in": {}}), [])

    def test_a_motion_switched_off_stays_off_under_another_id_and_without_one(self):
        def renamed(rows):  # nod and wave have other ids, wave's old id is another motion's, and no action holds point
            ids = {"idle_nod": "ui_nod", "react_wave": "ui_wave", "react_cheer": "react_wave"}
            return [{**r, "id": ids.get(r["id"], r["id"])} for r in rows if r["id"] != "talk_point"]
        old = self.install("1.0.0")
        self.switch(old, idle_nod=False, react_wave=False, talk_point=False)
        new = self.install("1.0.1", rows(renamed))
        self.assertEqual(new.disabled, {"nod", "wave", "point"})
        self.assertEqual((new.switches["ui_nod"], new.switches["react_wave"]), (False, True))
        self.switch(new, touch_tap=False)
        self.assertEqual(self.started().disabled, {"nod", "wave", "point", "tap"})
        self.assertEqual(self.install("1.0.0").disabled, {"nod", "wave", "point", "tap"})
        # what the user says of the same motion in the new version is what counts from then on, in the old one too
        new = self.install("1.0.1", rows(renamed))
        self.switch(new, ui_nod=True, point=True, react_wave=False)
        self.assertEqual((new.disabled, self.started().disabled), ({"wave", "cheer", "tap"},) * 2)
        self.assertEqual(self.install("1.0.0").disabled, {"wave", "cheer", "tap"})

    def test_two_motions_a_version_makes_one_of_are_both_off_again_in_the_old_version(self):
        old = self.install("1.0.0")
        self.switch(old, idle_nod=False, idle_shrug=False)
        one = self.install("1.0.1", rows(lambda rows: [{**r, "clips": ["nod"]} if r["id"] == "idle_shrug" else r for r in rows if r["id"] != "idle_nod"]))
        self.assertFalse(one.switches["idle_shrug"])
        self.switch(one, touch_tap=False)
        self.assertEqual(self.install("1.0.0").disabled, {"nod", "shrug", "tap"})

    def test_a_motion_switched_off_before_its_clips_were_kept_stays_off_under_another_id(self):
        (self.root / "edits").mkdir()
        (self.root / "edits/aster.json").write_text(json.dumps({"switches": {"idle_nod": False}}), encoding="utf-8")
        self.install("1.0.0")
        new = self.install("1.0.1", rows(lambda rows: [{**r, "id": "ui_nod"} if r["id"] == "idle_nod" else r for r in rows]))
        self.assertEqual((new.switches["ui_nod"], new.disabled), (False, {"nod"}))

    def test_each_motion_a_version_makes_of_one_stays_off_until_the_user_switches_that_one_on(self):
        def one(rows):  # react_wave holds the clips of two others, too
            return [{**r, "clips": ["wave", "cheer", "point"]} if r["id"] == "react_wave" else r for r in rows if r["id"] not in ("react_cheer", "talk_point")]
        old = self.install("1.0.0", rows(one))
        self.switch(old, react_wave=False)
        self.assertEqual(old.disabled, {"wave", "cheer", "point"})

        def split(pack):  # its first clip is gone, and the other two are motions of their own
            rows(lambda rows: [r for r in rows if r["id"] != "react_wave"])(pack)
            edit(pack, "actor/manifest.json", lambda d: d.update(clips=[c for c in d["clips"] if c["name"] != "wave"]))
        new = self.install("1.0.1", split)
        self.assertEqual((new.disabled, new.switches["react_cheer"], new.switches["talk_point"]), ({"cheer", "point"}, False, False))
        self.switch(new, talk_point=True)
        self.assertEqual((new.disabled, self.started().disabled), ({"cheer"},) * 2)
        self.switch(new, react_cheer=True)
        self.assertEqual((new.disabled, self.started().disabled, self.install("1.0.0", rows(one)).disabled), (set(),) * 3)

    def test_what_the_user_says_of_a_motion_counts_for_the_clips_a_version_left_without_one(self):
        self.switch(self.install("1.0.0"), idle_nod=False)
        other = rows(lambda rows: [{**r, "clips": ["cheer"]} if r["id"] == "idle_nod" else r for r in rows if r["id"] != "react_cheer"])
        new = self.install("1.0.1", other)  # idle_nod begins with another clip now, and nod is no action's
        self.assertEqual(new.disabled, {"nod", "cheer"})
        self.switch(new, idle_nod=True)
        self.assertEqual((new.disabled, self.started().disabled, self.install("1.0.0").disabled), (set(),) * 3)
        self.switch(self.started(), idle_nod=False)
        new = self.install("1.0.1", other)
        self.switch(new, nod=True)
        self.assertEqual((new.disabled, self.started().disabled), ({"cheer"},) * 2)

    def test_motions_that_trade_their_ids_keep_each_its_own_switch(self):
        ids = {"idle_nod": "idle_shrug", "idle_shrug": "react_wave", "react_wave": "idle_nod"}
        traded = rows(lambda rows: [{**r, "id": ids.get(r["id"], r["id"])} for r in rows])
        self.switch(self.install("1.0.0"), idle_nod=False, idle_shrug=False, react_wave=False)
        new = self.install("1.0.1", traded)
        self.switch(new, idle_nod=True)  # wave
        self.assertEqual((new.disabled, self.started().disabled, self.install("1.0.0").disabled), ({"nod", "shrug"},) * 3)

    def test_a_motion_switched_on_leaves_off_what_a_version_made_a_chain_of_its_own(self):
        both = lambda rows: [{**r, "clips": ["cheer", "point"]} if r["id"] == "talk_point" else r for r in rows if r["id"] != "react_cheer"]  # noqa: E731
        self.switch(self.install("1.0.0", rows(both)), talk_point=False)
        new = self.install("1.0.1", rows(lambda rows: [r for r in rows if r["id"] != "talk_point"]))
        self.assertEqual(new.disabled, {"cheer", "point"})
        self.switch(new, react_cheer=True)
        self.assertEqual((new.disabled, self.started().disabled), ({"point"},) * 2)

    def test_a_motion_switched_off_stays_off_as_a_later_clip_of_another(self):
        self.switch(self.install("1.0.0"), talk_point=False)
        new = self.install("1.0.1", rows(lambda rows: [{**r, "clips": ["cheer", "point"]} if r["id"] == "react_cheer" else r for r in rows if r["id"] != "talk_point"]))
        self.assertEqual((new.disabled, new.switches["react_cheer"]), ({"cheer", "point"}, False))

    def test_a_refused_switch_changes_nothing_until_the_next_start_either(self):
        both = lambda rows: [{**r, "clips": ["cheer", "point"]} if r["id"] == "react_cheer" else r for r in rows if r["id"] != "talk_point"]  # noqa: E731
        self.switch(self.install("1.0.0", rows(both)), react_cheer=False)
        new = self.install("1.0.1", rows(lambda rows: [{**r, "required_reason": "always"} if r["id"] == "react_cheer" else r for r in rows if r["id"] != "talk_point"]))
        self.assertEqual(new.disabled, {"point"})
        spatial = SimpleNamespace(chooser=new, set_action_switches=new.set_action_switches)
        self.assertEqual(self.edits.put_switches("aster", spatial, {"react_cheer": False}), [{"id": "react_cheer", "reason": "required"}])
        self.assertEqual((new.disabled, self.started().disabled), ({"point"},) * 2)

    def test_a_change_made_while_her_file_does_not_read_is_refused_and_loses_nothing(self):
        chooser = self.install("1.0.0")
        self.switch(chooser, idle_nod=False)
        self.put_pools(chooser, {"click.single": [{"clip": "tap", "weight": 4}]})
        kept = (self.root / "edits/aster.json").read_bytes()
        spatial = SimpleNamespace(chooser=chooser, set_action_switches=chooser.set_action_switches,
                                  set_motion_overrides=lambda o: chooser.set_motion_overrides(**o))
        for change in (lambda: self.edits.put_switches("aster", spatial, {"idle_shrug": False}),
                       lambda: self.edits.put_overrides("aster", spatial, {"pools": {"user.greet": []}, "blend_in": {}}),
                       lambda: self.edits.kept("aster")):  # what a page shows, it saves again
            once = mock.Mock(side_effect=[PermissionError(13, "denied"), *[mock.DEFAULT] * 9], wraps=set_aside.read_json)
            with mock.patch("infra.set_aside.read_json", once), self.assertLogs("motion.edits", "WARNING"), self.assertRaises(NotStored):
                change()
            self.assertEqual(((self.root / "edits/aster.json").read_bytes(), chooser.disabled), (kept, {"nod"}))

    def test_of_two_actions_that_begin_with_one_clip_only_the_one_switched_off_is_off(self):
        double = rows(lambda rows: [*rows, {"id": "idle_nod_twice", "section": "idle", "clips": ["nod", "shrug"]}])
        self.switch(self.install("1.0.0", double), idle_nod=False)
        for version, change in (("1.0.1", double), ("1.0.2", rows(lambda rows: rows))):
            chooser = self.install(version, change)
            self.assertEqual((chooser.disabled, [i for i, on in chooser.switches.items() if not on]), ({"nod"}, ["idle_nod"]))

    def test_a_motion_taken_out_of_a_list_stays_out_while_a_version_has_none_of_it(self):
        old = self.install("1.0.0")
        self.put_pools(old, {"click.single": [{"clip": "tap", "weight": 1}]})
        without = lambda pack: edit(pack, "animation/intent-motion-map.json", lambda m: m["events"]["click.single"].update(pool=[{"clip": "tap"}]))  # noqa: E731
        self.put_pools(self.install("1.0.1", without), {"click.single": [{"clip": "tap", "weight": 3}]})
        self.assertEqual(self.install("1.0.2").pool_overrides["click.single"], [("tap", 3)])
        # put back in, or the list as the package has it
        for pools in ({"click.single": [{"clip": "tap", "weight": 3}, {"clip": "nod", "weight": 1}]}, {}):
            self.put_pools(self.install("1.0.2"), {"click.single": [{"clip": "tap", "weight": 3}]})
            self.put_pools(self.install("1.0.1", without), pools)
            chooser = self.install("1.0.2")
            self.assertIn("nod", dict(chooser.pool_overrides.get("click.single", chooser.pack.base_pool("click.single"))))
