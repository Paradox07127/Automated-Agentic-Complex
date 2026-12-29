"""Character bindings keep package defaults and change only the selected character's elements."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import support

from brain import persona
from character.binding import Bindings, bound, effective
from character.mood import Temper
from daemon.agentd_server import AgentdServer
from daemon.start_character import move_user_title
from infra.store import open_store
from personal.memory import Memory
from support import fetch


def bound_prompt(server):
    """The persona prompt a turn renders for the current character under its effective binding."""
    return persona.render_persona(*bound(server.characters.load_card(server.character), effective(server, server.character)))


def persona_prompt(server):
    """The same for a reply to the user."""
    return persona.render_persona(bound(server.characters.load_card(server.character), effective(server))[0], answers_user=True)


class BindingCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_dir = Path(tmp.name)
        # Exercise Handler and the real server state without opening a listening socket.
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), support.HOOK, support.UI, events_token=support.EVENTS)
            support.give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.character = "aster"

    def load(self):
        return Bindings(self.state_dir, self.server.characters, lambda: "game")


class BindingsTest(BindingCase):
    def setUp(self):
        super().setUp()
        self.path = self.state_dir / "character-bindings.json"

    SAVED = {"revision": 3, "characters": {"aster": {"voice": {"voice_id": "custom", "language": "ja"}},
                                           "birch": {"motion": {"driver": "generated"}}}}
    PERSONA = {"overrides": {"identity": "测试员"}}

    def test_an_unreadable_file_is_moved_aside_with_its_bytes_and_a_save_writes_a_new_one(self):
        aside = self.state_dir / "character-bindings.json.unreadable"
        damaged = json.dumps(self.SAVED).encode()[:50]
        self.path.write_bytes(damaged)
        with self.assertLogs("character.binding", "WARNING"):
            loaded = self.load()
        self.assertEqual(aside.read_bytes(), damaged)
        self.assertFalse(self.path.exists())
        loaded.set("aster", voice={"voice_id": "custom", "language": "ja"})
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")),
                         {"revision": 1, "characters": {"aster": {"voice": {"voice_id": "custom", "language": "ja"}}}})
        self.path.write_bytes(b"\xff damaged again")
        with self.assertLogs("character.binding", "WARNING"):
            loaded = self.load()
        self.assertEqual((aside.read_bytes(), (self.state_dir / "character-bindings.json.unreadable-2").read_bytes()),
                         (damaged, b"\xff damaged again"))
        loaded.set("birch", persona=self.PERSONA)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")),
                         {"revision": 1, "characters": {"birch": {"persona": self.PERSONA}}})

    def test_a_refused_read_leaves_the_file_in_place_and_a_save_keeps_every_choice(self):
        whole = json.dumps(self.SAVED).encode()
        self.path.write_bytes(whole)
        with mock.patch.object(Path, "read_bytes", side_effect=PermissionError(13, "denied")):
            with self.assertLogs("character.binding", "WARNING"):
                loaded = self.load()
            with self.assertLogs("character.binding", "WARNING"), \
                    self.assertRaisesRegex(RuntimeError, "bindings_unreadable"):
                loaded.set("birch", persona=self.PERSONA)
        self.assertEqual(self.path.read_bytes(), whole)
        self.assertFalse((self.state_dir / "character-bindings.json.unreadable").exists())
        loaded.set("birch", persona=self.PERSONA)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["characters"],
                         {**self.SAVED["characters"], "birch": {"motion": {"driver": "generated"}, "persona": self.PERSONA}})

    def test_a_save_of_one_field_keeps_the_fields_of_her_record_effective_cannot_read(self):
        voice = {"voice_id": "custom", "language": "ja"}
        newer = {"motion": {"driver": 5}, "voice": voice}
        held = {"voice": voice, "gsv_api": {"model": "not this interface's"}}
        self.path.write_text(json.dumps({"revision": 2, "characters": {"birch": newer, "cedar": held}}), encoding="utf-8")
        loaded = self.load()
        loaded.set("birch", persona=self.PERSONA)
        loaded.set("cedar", persona=self.PERSONA)
        characters = json.loads(self.path.read_text(encoding="utf-8"))["characters"]
        self.assertEqual((characters["birch"], characters["cedar"]),
                         ({**newer, "persona": self.PERSONA}, {**held, "persona": self.PERSONA}))
        loaded.set("birch", voice=None)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["characters"]["birch"],
                         {"motion": {"driver": 5}, "persona": self.PERSONA})


    def test_a_name_an_older_build_kept_in_her_persona_moves_to_memory_once(self):
        saved = {"aster": {"persona": {"overrides": {"user_title": "队长"}}},
                 "birch": {"motion": {"driver": "generated"}, "persona": {"overrides": {"user_title": "老师", "identity": "测试员"}}}}
        for known, name in ((None, "队长"), ("小林", "小林")):
            with self.subTest(known=known):
                self.path.write_text(json.dumps({"revision": 3, "characters": saved}), encoding="utf-8")
                store = open_store(self.state_dir / f"{known}.sqlite")
                self.addCleanup(store.close)
                memory = Memory(store)
                if known:
                    memory.add(known, "confirmed_by_user", kind="name", manual=True)
                self.server.bindings, self.server.memory = self.load(), memory
                self.assertEqual(effective(self.server)["persona"], {"overrides": {}, "source": "package"})
                move_user_title(self.server)
                self.assertEqual((memory.title(), self.server.user_title()), (name, name))
                self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["characters"],
                                 {"aster": {"user_title": "队长"},
                                  "birch": {"motion": {"driver": "generated"}, "user_title": "老师",
                                            "persona": {"overrides": {"identity": "测试员"}}}})
                memory.delete(memory.visible(None)[0]["fact_id"])
                self.server.bindings = self.load()
                move_user_title(self.server)
                self.assertIsNone(memory.title())


class BindingRoutesTest(BindingCase):
    def setUp(self):
        super().setUp()
        self.server.bindings = self.load()
        self.server.speech = support.FakeRelay()
        self.server.mouth = support.FakeMouth([])

    def test_put_saves_motion_and_persona_overrides_and_answers_the_effective_binding(self):
        path = "/characters/aster/binding"
        overrides = {"identity": "你是阿斯特，测试用的画师。", "tone_rules": ["短句"]}
        status, reply = fetch(self.server, "PUT", path,
                                     {"motion": {"driver": "generated"}, "persona": {"overrides": overrides}})
        self.assertEqual((reply["revision"], reply["motion"], {k: reply["persona"][k] for k in ("overrides", "source")}),
                         (1, {"driver": "generated", "source": "user"}, {"overrides": overrides, "source": "user"}))
        self.assertIn("你是阿斯特，测试用的画师。", bound_prompt(self.server))
        loaded = self.load()
        self.assertEqual(loaded.effective("aster")["persona"]["overrides"], overrides)
        status, reply = fetch(self.server, "PUT", path, {"persona": None})
        self.assertEqual((status, reply["persona"]["overrides"], reply["persona"]["source"], reply["motion"]["source"]),
                         (200, {}, "package", "user"))
        self.assertEqual(bound_prompt(self.server), persona.render_persona(self.server.characters.load_card("aster"), "game"))

    def test_a_name_the_user_gave_her_is_hers_in_every_language_until_taken_back(self):
        listed = lambda: {row["id"]: (row["name"], row["en"]) for row in fetch(self.server, "GET", "/characters")[1]["characters"]}  # noqa: E731
        card = {**self.server.characters.load_card("aster"), "i18n": {"en": {"name": "Sample A", "post_history_instructions": "Short lines."}}}
        packaged = listed()
        with mock.patch.object(self.server.characters, "load_card", lambda cid: json.loads(json.dumps(card))):
            status, reply = fetch(self.server, "PUT", self.PATH, {"persona": {"overrides": {"name": "小甲"}}})
            self.assertEqual((status, reply["persona"]["overrides"], reply["persona"]["defaults"]["name"]), (200, {"name": "小甲"}, "示例甲"))
            for language in ("zh-Hans", "en"):
                with self.subTest(language=language):
                    hers = persona.localized(bound(self.server.characters.load_card("aster"), effective(self.server))[0], language)
                    self.assertIn("You are 小甲,", persona.render_persona(hers))
                    self.assertRegex(hers["post_history_instructions"], "小甲.*示例甲.*Sample A")
            self.assertEqual(self.server.live._character(), "小甲")
        self.assertEqual(listed(), {**packaged, "aster": ("小甲", "")})
        with mock.patch.object(self.server.history, "window", return_value=[]) as window:
            self.server.window()
        self.assertEqual({cid: window.call_args.args[2][cid] for cid in ("aster", "birch")}, {"aster": "小甲", "birch": packaged["birch"][0]})
        self.assertEqual(fetch(self.server, "POST", "/say", {"text": "小甲，静音"})[1].get("command"), "mute")
        fetch(self.server, "PUT", self.PATH, {"persona": None})
        self.assertEqual(listed(), packaged)

    PATH = "/characters/aster/binding"

    def temper(self, card):
        """Aster's package card names this temper."""
        cards = {cid: {**self.server.characters.load_card(cid), **more} for cid, more in (("aster", {"temper": card}), ("birch", {}))}
        patched = mock.patch.object(self.server.characters, "load_card", cards.__getitem__)
        patched.start()
        self.addCleanup(patched.stop)

    def put(self, temper):
        status, reply = fetch(self.server, "PUT", self.PATH, {"persona": {"overrides": {"temper": temper}}})
        return status, reply.get("persona")

    def now(self):
        return self.server.mood.temper()

    def test_the_users_changes_of_her_temper_join_her_packages_and_one_taken_back_leaves_the_packages(self):
        self.temper({"energy": .1, "joy": 1.2, "reactions": {"praise": "shy", "pat": "happy"}, "likes": {"tea": 1.4}})
        for _ in range(2):
            self.server.mood.felt("failed")
        felt = self.server.mood._states["aster"].x
        for changed, energy, joy, hurt, reactions, likes in (
                ({"hurt": 1.5, "reactions": {"pat": "sulky"}, "likes": {"walk": .5}}, .1, 1.2, 1.5,
                 {"praise": "shy", "pat": "sulky"}, {"tea": 1.4, "walk": .5}),
                ({"energy": 0, "reactions": {"pat": None}}, 0, 1.2, 1.0, {"praise": "shy", "pat": None}, {"tea": 1.4}),
                ({}, .1, 1.2, 1.0, {"praise": "shy", "pat": "happy"}, {"tea": 1.4})):
            with self.subTest(changed=changed):
                status, persona = self.put(changed)
                self.assertEqual((status, persona["overrides"]), (200, {"temper": changed}))
                self.assertEqual(persona["defaults"]["temper"], {
                    "energy": .1, "joy": 1.2, "hurt": 1.0, "recover": 1.0, "outward": 1.0,
                    "reactions": {"praise": "shy", "pat": "happy"}, "likes": {"tea": 1.4}})
                self.assertEqual(self.now(), Temper(energy=energy, joy=joy, hurt=hurt, reactions=reactions, likes=likes))
        self.assertAlmostEqual(self.server.mood._states["aster"].x, felt, delta=.001)
        self.assertIn("When praised, your first face is shy", persona_prompt(self.server))
        self.put({"reactions": {"praise": None}})
        self.assertNotIn("When praised", persona_prompt(self.server))

    def test_a_switch_brings_each_her_own_temper(self):
        self.temper({"outward": .6})
        self.assertEqual(fetch(self.server, "PUT", "/characters/birch/binding", {"persona": {"overrides": {"temper": {"energy": .3}}}})[0], 200)
        self.assertEqual(self.now(), Temper(), "another's is no change of hers")
        self.assertTrue(self.server.set_character("birch"))
        self.assertEqual(self.now(), Temper(energy=.3))
        self.assertTrue(self.server.set_character("aster"))
        self.assertEqual(self.now(), Temper(outward=.6))

    def test_a_temper_out_of_range_or_with_a_name_unknown_is_refused_at_both_doors(self):
        card = self.server.characters.load_card("aster")
        for wrong in ({"energy": .31}, {"energy": -.31}, {"joy": .4}, {"outward": 1.6}, {"hurt": "1"}, {"recover": True}, {"recover": None},
                      {"reactions": {"praise": "bored"}}, {"reactions": {"gift": "happy"}}, {"likes": {"tea": 1.6}}, {"likes": {"sing": 1}},
                      {"mood": 1}, [], None):
            with self.subTest(wrong=wrong):
                self.assertEqual(self.put(wrong)[0], 400)
                with self.assertRaisesRegex(ValueError, "persona card temper"):
                    persona.check_card({**card, "temper": wrong})
        self.assertEqual(effective(self.server)["persona"]["source"], "package")
        persona.check_card({**card, "temper": {"energy": -.3, "joy": .5, "hurt": 1.5, "reactions": {"failed": "calm"}, "likes": {"tea": 1.5}}})

    def test_the_name_in_memory_wins_over_the_package_and_a_persona_takes_none(self):
        memory = self.server.memory = Memory(open_store(self.state_dir / "agentd.sqlite"))
        self.addCleanup(memory.db.close)
        path = "/characters/aster/binding"

        def title():
            return fetch(self.server, "GET", path)[1]["persona"]["user_title"], self.server.user_title()
        packaged = self.server.characters.load_card("aster")["user_title"]
        self.assertEqual(title(), ({"text": packaged, "fact_id": None}, packaged))
        self.assertEqual(fetch(self.server, "PUT", path, {"persona": {"overrides": {"user_title": "前辈"}}})[0], 400)
        self.assertEqual(title(), ({"text": packaged, "fact_id": None}, packaged))
        fact = memory.add("小林", "confirmed_by_user", kind="name", manual=True)
        self.assertEqual(title(), ({"text": "小林", "fact_id": fact}, "小林"))
