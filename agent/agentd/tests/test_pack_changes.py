"""The card on a character's page after an update: what the new version changed of what the user had changed, and what it brought."""
import contextlib
import io
import json
from types import SimpleNamespace
from unittest import mock

import support
from support import fetch

from brain.characters import Repository
from character import pack_changes
from character_library import NEW, Library, write_json
from motion.chooser import MotionChooser
from motion.edits import MotionEdits
from test_character_binding import BindingCase
from test_character_library import fixture, tool_command
from test_motion_chooser import add_clips, edit
from test_motion_edits import rows, version_package
from voice.tuning import EMPTY, EMPTY_BREEZE, VoiceTuning


def chain(*changes):
    def change(tree):
        for one in changes: one(tree)
    return change


def named(pack):
    """Each motion with a name of its own and in the motion graph, as a real package has them."""
    for section in ("animation", "interaction"):
        edit(pack, section + "/actions.json", lambda d: [row.update(name=row["id"].split("_")[1].title()) for row in d["actions"]])
    clips = [clip["name"] for clip in json.loads((pack / "actor/manifest.json").read_text(encoding="utf-8"))["clips"]]
    edit(pack, "animation/motion-graph.json", lambda d: d.update(clips=[dict(name=c) for c in clips], chains={c: [dict(clip=c)] for c in clips}))


def pool(key, *clips):
    """The trigger key draws clips, each (clip, weight)."""
    return lambda pack: edit(pack, "animation/intent-motion-map.json", lambda m: m["events"][key].update(pool=[dict(clip=c, weight=w) for c, w in clips]))


def without(clip):
    return chain(rows(lambda rows: [r for r in rows if clip not in r["clips"]]),
                 lambda pack: edit(pack, "actor/manifest.json", lambda d: d.update(clips=[c for c in d["clips"] if c["name"] != clip])))


def card(**fields): return lambda tree: edit(tree, "persona/card.json", lambda d: d.update(fields))


def voice(**clips):
    """Her voice's recordings {name: the emotions it is for}, the first the one of every other line."""
    def change(tree):
        for name in clips:
            (tree / "voice/zh").mkdir(parents=True, exist_ok=True); (tree / f"voice/zh/{name}.wav").write_bytes(name.encode())
        edit(tree, "character.json", lambda d: d["components"].update(voice=dict(character="aster", language="zh", model=dict(languages=dict(
            zh=dict(references=[dict(file=f"voice/zh/{name}.wav", text=name, emotions=emotions) for name, emotions in clips.items()])))))) 
    return change


class UpdateCardTest(BindingCase):
    def setUp(self):
        super().setUp()
        self.library = Library(self.state_dir / "library")
        self.server.motion_edits = MotionEdits(self.state_dir / "edits")
        self.server.voice_tuning = VoiceTuning(self.state_dir)
        self.install("1.0.0")

    def install(self, version, change=lambda pack: None, of=lambda tree: None):
        source = version_package(self.state_dir, version, chain(change, named), of)
        self.library.install(source, replace=True, undo=NEW)
        self.server.characters = self.server.bindings.repository = Repository(self.library.root / "current.json")

    def told(self):
        status, body = fetch(self.server, "GET", "/characters/aster/update")
        self.assertEqual(status, 200, body)
        return body["update"]

    def close(self, version=None):
        status, body = fetch(self.server, "DELETE", "/characters/aster/update?version=" + (version or self.told()["version"]))
        self.assertEqual(status, 200, body)

    def arrange(self, pools):
        """What the motion editor keeps of the whole pools {key: {clip: weight}}."""
        chooser = MotionChooser(self.library.package("aster").root)
        self.server.motion_edits.apply("aster", chooser)
        spatial = SimpleNamespace(chooser=chooser, set_motion_overrides=lambda o: chooser.set_motion_overrides(**o),
                                  set_action_switches=chooser.set_action_switches)
        self.server.motion_edits.put_overrides("aster", spatial, {"blend_in": {}, "pools": {
            key: [dict(clip=c, weight=w) for c, w in clips.items()] for key, clips in pools.items()}})
        return spatial

    @staticmethod
    def clips(told, group): return [(x.get("scene", {}).get("key"), x["clip"], x.get("mine"), x.get("theirs")) for x in told[group] if x["kind"] == "motion"]

    def test_only_what_both_changed_is_listed_and_the_new_version_s_goes_by_the_motion_editor(self):
        self.assertIsNone(self.told(), "her first version is no update")
        self.arrange({"click.single": {"tap": 4, "nod": 3}, "user.greet": {"wave": 2}})
        self.install("1.0.1", chain(pool("click.single", ("tap", 3), ("nod", 1)), pool("session.done", ("cheer", 9))))
        told = self.told()
        self.assertEqual((told["from"], told["version"], self.clips(told, "both")), ("1.0.0", "1.0.1", [("click.single", "tap", 4, 3)]))
        self.assertEqual((told["both"][0]["name"], told["both"][0]["play"]), ("Tap", ["tap"]))
        self.assertEqual((told["gone"], told["added"]), ([], []))
        self.arrange({"click.single": {"tap": 3, "nod": 3}, "user.greet": {"wave": 2}})
        self.assertEqual(self.told()["both"], [])

    def test_a_motion_the_new_version_lacks_is_listed_once_with_whether_she_still_did_it(self):
        spatial = self.arrange({"click.single": {"tap": 4, "nod": 1}, "user.greet": {"wave": 1, "tap": 2}, "session.done": {"point": 1}})
        self.server.motion_edits.put_switches("aster", spatial, {"react_cheer": False})
        self.install("1.0.1", chain(pool("click.single", ("nod", 1)), without("tap"), without("cheer")))
        self.assertEqual(self.told()["gone"], [dict(kind="motion", name="Tap", off=False), dict(kind="motion", name="Cheer", off=True)])
        self.assertEqual(self.told()["both"], [])

    def test_a_motion_new_in_a_trigger_the_user_arranged_can_be_left_out(self):
        self.arrange({"click.single": {"tap": 4, "nod": 1}})
        self.install("1.0.1", chain(pool("click.single", ("tap", 1), ("nod", 1), ("wave", 2)), pool("user.greet", ("wave", 1), ("cheer", 1))))
        told = self.told()
        self.assertEqual((self.clips(told, "added"), told["scenes"], told["motions"]), ([("click.single", "wave", None, None)], 2, 0))
        self.arrange({"click.single": {"tap": 4, "nod": 1}})
        self.assertEqual((self.told()["added"], self.told()["both"]), ([], []))

    def test_a_trigger_the_user_arranged_that_the_new_version_lacks_is_listed_once(self):
        def more(pack):
            edit(pack, "animation/intent-motion-map.json", lambda m: (
                m["idle_tiers"].append({**m["idle_tiers"][0], "after_s": [60, 90]}), m["motion_library"].update(nod={"reviewed": True, "contexts": ["mood.low"]})))
        self.install("1.0.1", more)
        self.close()
        self.arrange({"mood.low": {"nod": 4}, "idle.t2": {"nod": 1, "shrug": 3, "stretch": 1}})
        self.install("1.0.2")
        told = self.told()
        self.assertEqual(sorted((x["kind"], x["scene"]["key"], x["scene"]["kind"], x["scene"]["posture"]) for x in told["gone"]),
                         [("scene", "idle.t2", "tier", "stand"), ("scene", "mood.low", "mood", "stand")])
        self.assertEqual((told["both"], told["added"]), ([], []))

    def test_an_outfit_the_new_version_lacks_is_named(self):
        looks = lambda *more: lambda tree: edit(tree, "presentation.json", lambda d: d.update(appearances=[{"id": "default"}, *more]))  # noqa: E731
        self.install("1.0.1", of=looks({"id": "rain", "name": "Raincoat"}, {"id": "snow", "name": "Scarf"}))
        self.install("1.0.2", of=looks({"id": "snow", "name": "Scarf"}))
        self.assertEqual(self.told()["gone"], [dict(kind="outfit", id="rain", name="Raincoat")], "1.0.0 had none, and she may wear it since 1.0.1")
        self.close()
        self.install("1.0.3")
        self.assertEqual(self.told()["gone"], [dict(kind="outfit", id="snow", name="Scarf")])

    def test_a_trigger_that_swaps_a_motion_for_another_draws_no_more(self):
        self.install("1.0.1", chain(pool("click.single", ("tap", 1), ("wave", 1)), pool("user.greet", ("wave", 1), ("cheer", 1))))
        self.assertEqual(self.told()["scenes"], 1)

    def test_a_version_without_motions_names_what_the_user_changed_of_them(self):
        self.arrange({"click.single": {"tap": 4, "nod": 1}})
        self.server.motion_edits.put_links("aster", {"shrug": {"next": "stretch"}})
        self.install("1.0.1", of=lambda tree: (tree / "animation/motion-graph.json").unlink())
        told = self.told()
        self.assertEqual(sorted((x["kind"], x.get("name") or x["scene"]["key"]) for x in told["gone"]),
                         [("motion", "Shrug"), ("motion", "Stretch"), ("motion", "Tap"), ("scene", "click.single")])
        self.assertEqual((told["both"], told["added"]), ([], []))

    def test_what_a_version_brought_and_the_next_took_away_is_named_when_the_user_chose_it_between(self):
        bow = chain(lambda pack: add_clips(pack, {"bow": (1.0, False, "stand", "stand", {"interruptible": True})}),
                    lambda pack: edit(pack, "animation/pose-families.json", lambda d: d["clips"].update(bow=d["clips"]["nod"])),
                    rows(lambda rows: [*rows, dict(id="idle_bow", section="idle", clips=["bow"])]))
        self.install("1.0.1", chain(bow, pool("session.done", ("bow", 1))), of=voice(calm=[], glad=[]))
        self.arrange({"click.single": {"tap": 1, "nod": 1, "bow": 2}})
        self.server.voice_tuning.put_breeze("aster", {**EMPTY_BREEZE, "reference_id": "glad"})
        self.install("1.0.2", pool("user.greet", ("wave", 1), ("nod", 1)), of=voice(calm=[]))
        told = self.told()
        self.assertEqual((told["from"], told["gone"]), ("1.0.0", [dict(kind="motion", name="Bow", off=False), dict(kind="voice", use="")]))
        self.assertEqual((told["motions"], told["scenes"]), (0, 1))

    def test_of_two_lost_motions_with_one_name_the_one_she_still_did_counts(self):
        write_json(self.server.motion_edits.folder / "aster.json", {"switches": {"react_cheer": True, "talk_point": False},
                                                                    "clips": {"react_cheer": ["cheer"], "talk_point": ["point"]}})
        told = pack_changes.told(self.server, self.library.package("aster"), "1.0.0", {("clip", "", clip): ("Cheer", None) for clip in ("cheer", "point")})
        self.assertEqual(told["gone"], [dict(kind="motion", name="Cheer", off=False)])
        write_json(self.server.motion_edits.folder / "aster.json", {"lists": {"click.single": {"cheer": 3}}, "switches": {"talk_point": False},
                                                                    "clips": {"talk_point": ["point"]}})
        told = pack_changes.told(self.server, self.library.package("aster"), "1.0.0", {("clip", "", clip): ("Cheer", None) for clip in ("cheer", "point")})
        self.assertEqual(told["gone"], [dict(kind="motion", name="Cheer", off=False)], "one the user arranged has no switch of its own")

    def test_a_trigger_the_user_s_links_leave_without_motions_hides_no_other_line(self):
        rows = {("pool", "mood.low", "nod"): (None, 1), ("pool", "click.single", "tap"): (1, 3)}
        write_json(self.server.motion_edits.folder / "aster.json", {"lists": {"mood.low": {"wave": 2}, "click.single": {"tap": 4}}})
        told = pack_changes.told(self.server, self.library.package("aster"), "1.0.0", rows)
        self.assertEqual((self.clips(told, "both"), told["added"]), ([("click.single", "tap", 4, 3)], []))

    def test_new_motions_are_counted_and_one_under_another_id_is_not_new(self):
        def new(pack):
            add_clips(pack, {"bow": (1.0, False, "stand", "stand", {"interruptible": True})})
            edit(pack, "animation/pose-families.json", lambda d: d["clips"].update(bow=d["clips"]["nod"]))
            rows(lambda rows: [*({**r, "id": "ui_nod"} if r["id"] == "idle_nod" else r for r in rows), dict(id="idle_bow", section="idle", clips=["bow"]),
                         dict(id="ui_bow", section="idle", clips=["bow"])])(pack)
        self.install("1.0.1", new)
        self.assertEqual((self.told()["motions"], self.told()["scenes"]), (1, 0))

        def replaced(pack):  # its id is an old motion's
            add_clips(pack, {"bow": (1.0, False, "stand", "stand", {"interruptible": True})})
            edit(pack, "animation/pose-families.json", lambda d: d["clips"].update(bow=d["clips"]["nod"]))
            rows(lambda rows: [{**r, "clips": ["bow"]} if r["id"] == "idle_nod" else r for r in rows])(pack)
        self.install("1.0.2", replaced)
        self.assertEqual(self.told()["motions"], 1)

    def test_her_words_stand_beside_the_new_version_s(self):
        self.server.bindings.set("aster", persona={"overrides": {"tone_rules": ["mine"], "identity": "my own", "temper": {"joy": 0.7, "likes": {"tea": 1.2}}}})
        self.install("1.0.1", of=card(tone_rules=["short", "dry"], personality="lively", temper={"joy": 1.5, "hurt": 0.8}))
        told = self.told()
        self.assertEqual(told["both"], [dict(kind="persona", field="tone_rules", mine=["mine"], theirs=["short", "dry"]),
                                        dict(kind="temper", part="scale", field="joy", mine=0.7, theirs=1.5)])
        self.assertTrue(told["persona"])

    def test_a_changed_link_of_a_chain_the_user_changed_is_listed(self):
        link = lambda clip: lambda pack: edit(pack, "animation/intent-motion-map.json", lambda m: m["clips"]["shrug"].update(next=clip))  # noqa: E731
        self.server.motion_edits.put_links("aster", {"shrug": {"next": "stretch"}, "wave": {"next": "nod"}})
        self.install("1.0.1", link("cheer"))
        self.assertEqual([(x["kind"], x["clip"], x["fields"]) for x in self.told()["both"]], [("link", "shrug", ["next"])])
        # The chains are saved for the package whose body she has (api/character.py).
        source = self.state_dir / "robe"
        doc = fixture(source, "robe")
        (source / "character.json").write_text(json.dumps(dict(doc, origin=dict(kind="model", base="aster", worn_by="aster"))), encoding="utf-8")
        self.library.install(support.pack(source))
        self.server.characters.show("aster", "robe")
        self.assertEqual(self.told()["package_key"], self.server.characters.body("aster").key_text)
        self.assertTrue(self.told()["package_key"].startswith("robe"))

    def test_the_recording_the_user_chose_is_named_when_the_new_version_has_another_for_it_or_lacks_it(self):
        self.install("1.0.1", of=voice(calm=[], glad=["happy"], low=["sad"]))
        self.close()
        self.server.voice_tuning.put_breeze("aster", {**EMPTY_BREEZE, "emotion_references": {"happy": "calm", "sad": "low"}})
        self.install("1.0.2", of=voice(calm=[], bright=["happy"]))
        told = self.told()
        self.assertEqual(told["both"], [dict(kind="voice", service="breeze_cpp", use="happy", mine="calm", theirs="bright")])
        self.assertEqual(told["gone"], [dict(kind="voice", use="sad")])

    def test_an_emotion_the_user_set_to_her_usual_recording_is_compared_with_the_new_one_for_it(self):
        self.install("1.0.1", of=voice(calm=[], glad=["happy"]))
        self.close()
        self.server.voice_tuning.put_breeze("aster", {**EMPTY_BREEZE, "emotion_references": {"happy": None}})
        self.install("1.0.2", of=voice(calm=[], glad=[], bright=["happy"]))
        self.assertEqual(self.told()["both"], [dict(kind="voice", service="breeze_cpp", use="happy", mine="calm", theirs="bright")])

    def test_the_recording_chosen_for_the_other_built_in_voice_is_compared_while_that_one_speaks(self):
        self.server.bindings.voice_provider = "gsv_cpp"
        self.install("1.0.1", of=voice(calm=[], low=[]))
        self.close()
        self.install("1.0.2", of=voice(bright=[], calm=[]))
        for chosen, both, gone in (("low", [], [dict(kind="voice", use="")]),
                                   ("calm", [dict(kind="voice", service="gsv_cpp", use="", mine="calm", theirs="bright")], [])):
            self.server.voice_tuning.put("aster", {**EMPTY, "reference_id": chosen})
            self.assertEqual((self.told()["both"], self.told()["gone"]), (both, gone))

    def test_two_updates_before_the_card_is_closed_are_told_as_one(self):
        self.arrange({"click.single": {"tap": 4, "nod": 3}, "user.greet": {"wave": 2}})
        first = chain(pool("click.single", ("tap", 3), ("nod", 1)), pool("session.done", ("cheer", 1), ("point", 1)))
        self.install("1.0.1", first)
        self.install("1.0.2", chain(first, pool("user.greet", ("wave", 5))))
        told = self.told()
        self.assertEqual((told["from"], told["version"], self.clips(told, "both"), told["scenes"]),
                         ("1.0.0", "1.0.2", [("click.single", "tap", 4, 3), ("user.greet", "wave", 2, 5)], 1))
        self.install("1.0.3", pool("user.greet", ("wave", 5)))  # back as it was before the first
        self.assertEqual((self.clips(self.told(), "both"), self.told()["scenes"]), ([("user.greet", "wave", 2, 5)], 0))

    def test_a_closed_card_stays_closed_and_the_next_starts_from_the_version_it_told_of(self):
        self.install("1.0.1", pool("user.greet", ("wave", 1), ("cheer", 1)))
        self.close()
        self.assertIsNone(self.told())
        self.assertEqual(list(self.library.imports_dir("aster").glob("update*")), [])
        self.install("1.0.2", pool("user.greet", ("wave", 1), ("cheer", 1)))
        self.assertEqual((self.told()["from"], self.told()["scenes"]), ("1.0.1", 0))

    def test_an_update_taken_back_is_not_told_nor_a_first_version_after_it(self):
        self.install("1.0.1", pool("user.greet", ("wave", 1), ("cheer", 1)))
        self.library.undo()
        self.assertIsNone(self.told())
        self.install("1.0.2")
        self.assertEqual((self.told()["from"], self.told()["scenes"]), ("1.0.0", 0))
        self.install("1.0.3", pool("user.greet", ("wave", 1), ("nod", 1)))
        self.library.undo()
        self.assertEqual((self.told()["from"], self.told()["version"], self.told()["scenes"]), ("1.0.0", "1.0.2", 0))
        self.install("1.0.3")
        change = json.loads(tool_command("character_tool.py", "last-change", "--library", self.library.root).stdout)["change"]
        self.assertEqual([(c["kind"], c["version"]) for c in change["characters"]], [("updated", "1.0.2")])
        self.close()
        self.library.undo()
        self.assertIsNone(self.told(), "the card of both updates was closed")
        self.library.remove("aster")
        self.assertFalse(self.library.imports_dir("aster").exists())

    def test_a_card_that_does_not_read_costs_no_install_and_no_undo(self):
        self.install("1.0.1")
        for broken in (b"\xff{", b"{}", b'{"from": "1.0.0", "rows": [[1]]}'):
            self.library.update_file("aster", self.library.package("aster").path).write_bytes(broken)
            self.assertIsNone(self.told())
            self.install("1.0.2", pool("user.greet", ("wave", 1), ("cheer", 1)))
            self.assertEqual((self.told()["from"], self.told()["scenes"]), ("1.0.1", 1))
            self.library.undo()
            self.assertEqual((self.library.package("aster").version, self.told()), ("1.0.1", None))

    def test_a_card_that_cannot_be_written_fails_no_install_and_no_undo_and_leaves_no_older_one(self):
        self.install("1.0.1")
        full = lambda path, value: (_ for _ in ()).throw(OSError(28, "full")) if "update" in path.name else write_json(path, value)  # noqa: E731
        with mock.patch("character_library.write_json", full), contextlib.redirect_stderr(io.StringIO()):
            self.install("1.0.2")
            self.assertEqual((self.library.package("aster").version, self.told()), ("1.0.2", None))
            self.assertEqual(list(self.library.imports_dir("aster").glob("update*")), [])
        self.install("1.0.3")
        self.install("1.0.4")
        with mock.patch("character_library.write_json", full), contextlib.redirect_stderr(io.StringIO()):
            self.library.undo()
        self.server.characters = self.server.bindings.repository = Repository(self.library.root / "current.json")
        self.assertEqual((self.library.package("aster").version, self.told()), ("1.0.3", None))

    def test_an_install_stopped_as_the_catalog_is_written_has_the_card_of_the_version_the_catalog_names(self):
        self.install("1.0.1")
        publish = Library.publish
        def before(*args, **more): raise KeyboardInterrupt
        def after(*args, **more): publish(*args, **more); raise KeyboardInterrupt
        for stopped, version in ((before, "1.0.1"), (after, "1.0.2")):
            with mock.patch.object(Library, "publish", stopped), self.assertRaises(KeyboardInterrupt):
                self.install("1.0.2")
            self.server.characters = self.server.bindings.repository = Repository(self.library.root / "current.json")
            self.assertEqual((self.told()["from"], self.told()["version"]), ("1.0.0", version))

    def test_closing_a_card_leaves_the_one_an_update_has_put_in_its_place(self):
        self.install("1.0.1")
        self.install("1.0.2")
        self.close("1.0.1")
        self.assertEqual(self.told()["version"], "1.0.2")
        for _ in range(2):
            self.close("1.0.2")
        self.assertIsNone(self.told())

    def test_another_build_of_a_version_has_another_key(self):
        self.install("1.0.1")
        key = self.told()["package_key"]
        self.install("1.0.1", pool("user.greet", ("wave", 5)))
        self.assertNotEqual(self.told()["package_key"], key)

    def test_a_version_she_cannot_be_compared_with_installs_without_a_card(self):
        self.install("1.0.1")
        with contextlib.redirect_stderr(io.StringIO()) as said:
            self.install("1.0.2", lambda pack: (pack / "animation/intent-motion-map.json").write_text("{}", encoding="utf-8"))
        self.assertIn("aster", said.getvalue())
        self.assertEqual((self.library.package("aster").version, self.told()), ("1.0.2", None))
