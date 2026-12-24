"""Character bindings keep package defaults and change only the selected character's elements."""
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import support

from brain import persona
from api.handler import Handler
from character.binding import Bindings, bound, effective
from daemon.agentd_server import AgentdServer
from daemon.start_character import move_user_title
from infra.store import open_store
from personal.memory import Memory
import test_server as helpers


def bound_prompt(server):
    """The persona prompt a turn renders for the current character under its effective binding."""
    return persona.render_persona(*bound(server.characters.load_card(server.character), effective(server, server.character)))


class BindingCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_dir = Path(tmp.name)
        # Exercise Handler and the real server state without opening a listening socket.
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), helpers.HOOK, support.UI, events_token=helpers.EVENTS)
            support.give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.character = "aster"

    def load(self):
        return Bindings(self.state_dir, self.server.characters, lambda: "game")

    def request(self, method, path, body=None, token=support.UI):
        raw = b"" if body is None else json.dumps(body).encode()
        headers = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:9\r\nConnection: close\r\n"
                   f"Content-Type: application/json\r\nContent-Length: {len(raw)}\r\n")
        if token:
            headers += f"Authorization: Bearer {token}\r\n"
        output = io.BytesIO()
        connection = mock.Mock()
        connection.makefile.return_value = io.BytesIO(headers.encode() + b"\r\n" + raw)
        connection.sendall.side_effect = output.write
        Handler(connection, ("127.0.0.1", 1), self.server)
        head, _, data = output.getvalue().partition(b"\r\n\r\n")
        return int(head.split()[1]), json.loads(data)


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
        self.server.speech = helpers.FakeRelay()
        self.server.speech.character, self.server.speech.language = "voice_a", "zh"
        self.server.mouth = helpers.FakeMouth([])

    def test_put_saves_motion_and_persona_overrides_and_answers_the_effective_binding(self):
        path = "/characters/aster/binding"
        overrides = {"identity": "你是阿斯特，测试用的画师。", "tone_rules": ["短句"]}
        status, reply = self.request("PUT", path,
                                     {"motion": {"driver": "generated"}, "persona": {"overrides": overrides}})
        self.assertEqual((reply["revision"], reply["motion"], {k: reply["persona"][k] for k in ("overrides", "source")}),
                         (1, {"driver": "generated", "source": "user"}, {"overrides": overrides, "source": "user"}))
        self.assertIn("你是阿斯特，测试用的画师。", bound_prompt(self.server))
        loaded = self.load()
        self.assertEqual(loaded.effective("aster")["persona"]["overrides"], overrides)
        status, reply = self.request("PUT", path, {"persona": None})
        self.assertEqual((status, reply["persona"]["overrides"], reply["persona"]["source"], reply["motion"]["source"]),
                         (200, {}, "package", "user"))
        self.assertEqual(bound_prompt(self.server), persona.render_persona(self.server.characters.load_card("aster"), "game"))

    def test_the_name_in_memory_wins_over_the_package_and_a_persona_takes_none(self):
        memory = self.server.memory = Memory(open_store(self.state_dir / "agentd.sqlite"))
        self.addCleanup(memory.db.close)
        path = "/characters/aster/binding"

        def title():
            return self.request("GET", path)[1]["persona"]["user_title"], self.server.user_title()
        packaged = self.server.characters.load_card("aster")["user_title"]
        self.assertEqual(title(), ({"text": packaged, "fact_id": None}, packaged))
        self.assertEqual(self.request("PUT", path, {"persona": {"overrides": {"user_title": "前辈"}}})[0], 400)
        self.assertEqual(title(), ({"text": packaged, "fact_id": None}, packaged))
        fact = memory.add("小林", "confirmed_by_user", kind="name", manual=True)
        self.assertEqual(title(), ({"text": "小林", "fact_id": fact}, "小林"))
