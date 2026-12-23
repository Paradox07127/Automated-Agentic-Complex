"""Character bindings keep package defaults and change only the selected character's elements."""
from argparse import Namespace
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.secrets import MemorySecrets
from brain import persona
from api.handler import Handler
from daemon.agentd_server import AgentdServer
from motion.settings import MotionSettings
from voice.voice_provider import make_provider
import support
import test_server as helpers


def voice_args(cid, url="http://127.0.0.1:9"):
    return Namespace(character=cid, tts_url=url, tts_ensure_host=None, tts_ensure_script=None)


def package_prompt(server, cid, motion):
    """The persona prompt from the package card alone, as rendered before bindings existed."""
    return persona.render_persona(server.characters.load_card(cid), motion)


def bound_prompt(server, cid=None):
    """The persona prompt a turn renders for cid (None: the current character) under its effective binding."""
    from character.binding import bound, effective
    cid = cid or server.character
    return persona.render_persona(*bound(server.characters.load_card(cid), effective(server, cid)))


class BindingCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_dir = Path(tmp.name)
        self.settings = MotionSettings(self.state_dir, MemorySecrets())
        # Exercise Handler and the real server state without opening a listening socket.
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), helpers.HOOK, support.UI, events_token=helpers.EVENTS)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.character = "aster"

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
        from character.binding import Bindings
        self.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.path = self.state_dir / "character-bindings.json"

    SAVED = {"revision": 3, "characters": {"aster": {"voice": {"voice_id": "custom", "language": "ja"}},
                                           "birch": {"motion": {"driver": "generated"}}}}
    PERSONA = {"overrides": {"identity": "测试员"}}

    def test_an_unreadable_file_is_moved_aside_with_its_bytes_and_a_save_writes_a_new_one(self):
        from character.binding import Bindings
        aside = self.state_dir / "character-bindings.json.unreadable"
        damaged = json.dumps(self.SAVED).encode()[:50]
        self.path.write_bytes(damaged)
        with self.assertLogs("character.binding", "WARNING"):
            loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(aside.read_bytes(), damaged)
        self.assertFalse(self.path.exists())
        loaded.set("aster", voice={"voice_id": "custom", "language": "ja"})
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")),
                         {"revision": 1, "characters": {"aster": {"voice": {"voice_id": "custom", "language": "ja"}}}})
        self.path.write_bytes(b"\xff damaged again")
        with self.assertLogs("character.binding", "WARNING"):
            loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual((aside.read_bytes(), (self.state_dir / "character-bindings.json.unreadable.1").read_bytes()),
                         (damaged, b"\xff damaged again"))
        loaded.set("birch", persona=self.PERSONA)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")),
                         {"revision": 1, "characters": {"birch": {"persona": self.PERSONA}}})

    def test_a_refused_read_leaves_the_file_in_place_and_a_save_keeps_every_choice(self):
        from character.binding import Bindings
        whole = json.dumps(self.SAVED).encode()
        self.path.write_bytes(whole)
        with mock.patch.object(Path, "read_text", side_effect=PermissionError(13, "denied")):
            with self.assertLogs("character.binding", "WARNING"):
                loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
            with self.assertLogs("character.binding", "WARNING"), \
                    self.assertRaisesRegex(RuntimeError, "bindings_unreadable"):
                loaded.set("birch", persona=self.PERSONA)
        self.assertEqual(self.path.read_bytes(), whole)
        self.assertFalse((self.state_dir / "character-bindings.json.unreadable").exists())
        loaded.set("birch", persona=self.PERSONA)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["characters"],
                         {**self.SAVED["characters"], "birch": {"motion": {"driver": "generated"}, "persona": self.PERSONA}})

    def test_a_save_of_one_field_keeps_the_fields_of_her_record_effective_cannot_read(self):
        from character.binding import Bindings
        voice = {"voice_id": "custom", "language": "ja"}
        newer = {"motion": {"driver": 5}, "voice": voice}
        held = {"voice": voice, "gsv_api": {"model": "not this interface's"}}
        self.path.write_text(json.dumps({"revision": 2, "characters": {"birch": newer, "cedar": held}}), encoding="utf-8")
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        loaded.set("birch", persona=self.PERSONA)
        loaded.set("cedar", persona=self.PERSONA)
        characters = json.loads(self.path.read_text(encoding="utf-8"))["characters"]
        self.assertEqual((characters["birch"], characters["cedar"]),
                         ({**newer, "persona": self.PERSONA}, {**held, "persona": self.PERSONA}))
        loaded.set("birch", voice=None)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["characters"]["birch"],
                         {"motion": {"driver": 5}, "persona": self.PERSONA})


class BindingRoutesTest(BindingCase):
    def setUp(self):
        super().setUp()
        from character.binding import Bindings
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.server.speech = helpers.FakeRelay()
        self.server.speech.character, self.server.speech.language = "voice_a", "zh"
        self.server.mouth = helpers.FakeMouth([])
        self.server.mouth.history = [["user", "context", "reply"]]

    def test_put_saves_motion_and_persona_overrides_and_answers_the_effective_binding(self):
        from character.binding import Bindings
        path = "/characters/aster/binding"
        overrides = {"identity": "你是阿斯特，测试用的画师。", "tone_rules": ["短句"]}
        status, reply = self.request("PUT", path,
                                     {"motion": {"driver": "generated"}, "persona": {"overrides": overrides}})
        self.assertEqual((reply["revision"], reply["motion"], {k: v for k, v in reply["persona"].items() if k != "defaults"}),
                         (1, {"driver": "generated", "source": "user"}, {"overrides": overrides, "source": "user"}))
        self.assertIn("你是阿斯特，测试用的画师。", bound_prompt(self.server))
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(loaded.effective("aster")["persona"]["overrides"], overrides)
        status, reply = self.request("PUT", path, {"persona": None})
        self.assertEqual((status, reply["persona"]["overrides"], reply["persona"]["source"], reply["motion"]["source"]),
                         (200, {}, "package", "user"))
        self.assertEqual(bound_prompt(self.server), package_prompt(self.server, "aster", "game"))

    def test_switch_and_provider_use_persisted_user_voice(self):
        from character.binding import Bindings
        (self.state_dir / "character-bindings.json").write_text(
            json.dumps({"revision": 1, "characters": {"birch": {"voice": {"voice_id": "custom", "language": "ja"}}}}),
            encoding="utf-8")
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        relay = make_provider(voice_args("birch"), self.server.bindings, "birch", 7, None).relay()
        self.assertEqual((relay.character, relay.language), ("custom", "ja"))
        with self.server._mouth_lock, self.server._switch_lock:
            self.server._swap_held("birch", None)
        self.assertEqual((self.server.speech.character, self.server.speech.language), ("custom", "ja"))
        self.assertTrue(self.server.character_voice_enabled)


if __name__ == "__main__":
    unittest.main()
