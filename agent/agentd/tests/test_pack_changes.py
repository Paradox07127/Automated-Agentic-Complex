"""The card on a character's page after an update: what the new version changed of what the user had changed, and what it brought."""
import contextlib
import io
import json
from types import SimpleNamespace

import support
from support import fetch

from brain.characters import Repository
from character_library import NEW, Library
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
        fetch(self.server, "DELETE", "/characters/aster/update")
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
        self.assertEqual(self.told()["gone"], [], "1.0.0 had none")
        fetch(self.server, "DELETE", "/characters/aster/update")
        self.install("1.0.3")
        self.assertEqual(self.told()["gone"], [dict(kind="outfit", id="snow", name="Scarf")])

    def test_new_motions_are_counted_and_one_under_another_id_is_not_new(self):
        def new(pack):
            add_clips(pack, {"bow": (1.0, False, "stand", "stand", {"interruptible": True})})
            edit(pack, "animation/pose-families.json", lambda d: d["clips"].update(bow=d["clips"]["nod"]))
            rows(lambda rows: [*({**r, "id": "ui_nod"} if r["id"] == "idle_nod" else r for r in rows), dict(id="idle_bow", section="idle", clips=["bow"])])(pack)
        self.install("1.0.1", new)
        self.assertEqual((self.told()["motions"], self.told()["scenes"]), (1, 0))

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
        fetch(self.server, "DELETE", "/characters/aster/update")
        self.server.voice_tuning.put_breeze("aster", {**EMPTY_BREEZE, "emotion_references": {"happy": "calm", "sad": "low"}})
        self.install("1.0.2", of=voice(calm=[], bright=["happy"]))
        told = self.told()
        self.assertEqual(told["both"], [dict(kind="voice", service="breeze_cpp", use="happy", mine="calm", theirs="bright")])
        self.assertEqual(told["gone"], [dict(kind="voice", use="sad")])

    def test_the_recording_chosen_for_the_other_built_in_voice_is_compared_while_that_one_speaks(self):
        self.server.bindings.voice_provider = "gsv_cpp"
        self.install("1.0.1", of=voice(calm=[], low=[]))
        fetch(self.server, "DELETE", "/characters/aster/update")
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
        self.assertEqual(fetch(self.server, "DELETE", "/characters/aster/update")[0], 200)
        self.assertIsNone(self.told())
        self.assertFalse(self.library.update_file("aster").exists())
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
        fetch(self.server, "DELETE", "/characters/aster/update")
        self.library.undo()
        self.assertIsNone(self.told(), "the card of both updates was closed")
        self.library.remove("aster")
        self.assertFalse(self.library.imports_dir("aster").exists())

    def test_a_version_she_cannot_be_compared_with_installs_without_a_card(self):
        self.install("1.0.1")
        with contextlib.redirect_stderr(io.StringIO()) as said:
            self.install("1.0.2", lambda pack: (pack / "animation/intent-motion-map.json").write_text("{}", encoding="utf-8"))
        self.assertIn("aster", said.getvalue())
        self.assertEqual((self.library.package("aster").version, self.told()), ("1.0.2", None))
