"""Character bindings keep package defaults and change only the selected character's elements."""
from argparse import Namespace
import io
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.secrets import MemorySecrets
from brain import persona
from brain.provider import Mouth
from api.handler import Handler
from daemon.agentd_server import AgentdServer
from motion.settings import MotionSettings
from voice.voice_provider import make_provider
import support
import test_server as helpers

MOTION_PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"  # a package's motion entries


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
        self.voices = self.server.characters

    def request_bytes(self, method, path, body=None, token=support.UI):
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
        return int(head.split()[1]), data

    def request(self, method, path, body=None, token=support.UI):
        status, raw = self.request_bytes(method, path, body, token)
        return status, json.loads(raw)


class BoundPromptTest(BindingCase):
    IDENTITY = "她是一位刚到岗的测试员。"

    def setUp(self):
        super().setUp()
        from character.binding import Bindings, effective
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.server.mouth_factory = lambda cid: Mouth(**support.dev_character(cid))
        self.server.mouth = Mouth(**support.dev_character("aster"))
        self.server.mouth.refresh_system(effective(self.server))  # as main() does once the bindings exist

    def bind(self, cid, body):
        from character.binding import Bindings, effective
        path = self.state_dir / "character-bindings.json"
        saved = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"revision": 0, "characters": {}}
        saved["revision"] += 1
        record = dict(saved["characters"].get(cid, {}))
        for key in ("voice", "motion", "persona"):
            if key in body:
                if body[key] is None:
                    record.pop(key, None)
                else:
                    record[key] = body[key]
        if record:
            saved["characters"][cid] = record
        else:
            saved["characters"].pop(cid, None)
        path.write_text(json.dumps(saved), encoding="utf-8")
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.server.mouth.refresh_system(effective(self.server))

    def text(self):
        return bound_prompt(self.server)

    def test_a_generated_binding_follows_its_character_through_switches(self):
        support.enable_plugins(self, "motion_generation")
        self.assertNotIn(persona.MOTION_RULE, self.text())
        self.bind("aster", {"revision": 0, "motion": {"driver": "generated"}})
        self.assertEqual(self.settings.backend, "game")
        self.assertIn(persona.MOTION_RULE, self.text())
        self.assertTrue(self.server.set_character("birch"))
        self.assertEqual(self.text(), package_prompt(self.server, "birch", False))
        status, opened = self.server.prepare_switch("aster")
        self.assertEqual(status, 200)
        self.assertEqual(self.server.commit_switch(opened["switch_id"])[0], 200)
        self.assertEqual(self.server.character, "aster")
        self.assertIn(persona.MOTION_RULE, self.text())

    def test_a_generated_prompt_offers_the_acts_that_come_out_and_her_own(self):
        card, own = self.server.characters.load_card("aster"), ["waves both hands above her head"]
        text = persona.render_persona(card, True, own)
        self.assertEqual(text.count(own[0]), 1)  # her clip's phrase is not listed twice
        self.assertIn("claps her hands", text)
        self.assertNotIn("tai chi", text)  # does not come out
        self.assertIn(persona.MOTION_OWN, text)
        self.assertNotIn(persona.MOTION_OWN, persona.render_persona(card, "game", own))

    def test_a_persona_override_reaches_the_next_turn_prompt(self):
        overrides = {"identity": self.IDENTITY, "post_history_instructions": "回答控制在两句以内。"}
        self.bind("aster", {"revision": 0, "persona": {"overrides": overrides}})
        self.assertIn(f"<identity>\n{self.IDENTITY}\n</identity>", self.text())
        self.assertNotIn(persona.MOTION_RULE, self.text())
        self.assertNotIn(self.IDENTITY, persona.render_persona(self.server.characters.load_card("aster")))
        from character.binding import bound, effective
        card, motion = bound(self.server.characters.load_card("aster"), effective(self.server))
        self.assertEqual((card["identity"], card["post_history_instructions"], motion),
                         (self.IDENTITY, overrides["post_history_instructions"], "game"))
        self.bind("aster", {"revision": 1, "persona": None})
        self.assertEqual(self.text(), package_prompt(self.server, "aster", False))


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

    def test_a_file_of_the_wrong_shape_is_moved_aside_and_left_in_place_when_the_move_fails(self):
        from character.binding import Bindings
        aside = self.state_dir / "character-bindings.json.unreadable"
        wrong = json.dumps({**self.SAVED, "revision": "3"}).encode()
        self.path.write_bytes(wrong)
        with mock.patch("character.binding.os.replace", side_effect=PermissionError(13, "denied")):
            with self.assertLogs("character.binding", "WARNING"):
                loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
            with self.assertLogs("character.binding", "WARNING"), \
                    self.assertRaisesRegex(RuntimeError, "bindings_unreadable"):
                loaded.set("birch", persona=self.PERSONA)
        self.assertEqual(self.path.read_bytes(), wrong)
        self.assertFalse(aside.exists())
        with self.assertLogs("character.binding", "WARNING"):
            loaded.set("birch", persona=self.PERSONA)
        self.assertEqual(aside.read_bytes(), wrong)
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

    def test_a_record_effective_cannot_read_is_written_back_by_a_save_of_another(self):
        from character.binding import Bindings
        newer = {"motion": {"driver": 5}, "persona": self.PERSONA}
        held = {"voice": {"voice_id": "custom", "language": "ja"}, "gsv_api": {"model": "not this interface's"}}
        self.path.write_text(json.dumps({"revision": 2, "characters": {"birch": newer, "cedar": held}}), encoding="utf-8")
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual((loaded.effective("birch")["motion"]["source"], loaded.effective("birch")["persona"]["source"]),
                         ("global", "package"))
        loaded.set("aster", voice={"voice_id": "custom", "language": "ja"})
        characters = json.loads(self.path.read_text(encoding="utf-8"))["characters"]
        self.assertEqual((characters["birch"], characters["cedar"]), (newer, held))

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

    def test_a_record_of_a_character_not_installed_outlives_a_save_of_another(self):
        from character.binding import Bindings
        ghost = {"voice": {"voice_id": "ghost_voice", "language": "ja"}, "motion": {"driver": "generated"}}
        self.path.write_text(json.dumps({"revision": 2, "characters": {"ghost": ghost}}), encoding="utf-8")
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        with self.assertRaises(ValueError):
            loaded.effective("ghost")
        loaded.set("aster", voice={"voice_id": "custom", "language": "ja"})
        loaded.set("birch", openai_speech={"model": "kokoro", "voice": "x"})
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["characters"]["ghost"], ghost)

    def test_a_character_without_a_package_voice_speaks_on_her_interface_voice(self):
        from character.binding import Bindings
        api = {"gpt_weights": "a.ckpt", "sovits_weights": "b.pth", "ref_audio_path": "/r.wav", "prompt_text": "",
               "prompt_lang": "ja"}
        for provider, voices, language in (("gsv_api", {"gsv_api": api}, "ja"),
                                           ("openai_speech", {"openai_speech": {"model": "kokoro", "voice": "x"}}, "zh")):
            with self.subTest(provider=provider):
                loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend,
                                  voice_provider=provider)
                self.assertIsNone(loaded.voice("cedar"))
                loaded.set("cedar", **voices)
                self.assertEqual(loaded.voice("cedar"), ("cedar", language))
                self.assertIsNone(loaded.voice("dahlia"))
        on_cpp = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend, voice_provider="gsv_cpp")
        self.assertIsNone(on_cpp.voice("cedar"))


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


class MotionPackageTest(BindingCase):
    """The character page's chain edit publishes a new overlay of her package in place, with no character switch."""

    def test_a_new_overlay_of_her_package_gets_its_own_chooser_and_reaction_table(self):
        self.publish(motion=True)
        old = self.library.package("aster").key_text
        self.assertEqual(self.server.spatial.diag()["motion_package"], old)
        self.assertNotIn("chain", self.click("tap"))
        self.assertEqual({r["clip"] for r in self.server.spatial._reactions["click"]}, {"tap", "nod"})
        self.server.spatial.set_motion_prefs({}, {"chains": {}, "pools": {"click.single": [{"clip": "tap", "weight": 1}]},
                                                  "blend_in": {}})
        self.server._motion_package_due()  # nothing changed
        self.assertEqual(self.server.spatial.diag()["motion_package"], old)
        stage = self.state_dir / "stage"  # what motion_tool.py chain stages and publishes
        name = "animation/intent-motion-map.json"
        doc = json.loads((MOTION_PACK / name).read_text(encoding="utf-8"))
        doc["clips"]["tap"].update(next="nod")
        (stage / "animation").mkdir(parents=True)
        (stage / name).write_text(json.dumps(doc), encoding="utf-8")
        self.library.publish_overlay("aster", stage, built_from=old)
        seq = self.server.registry.intent_seq
        self.server._motion_package_due()
        self.assertEqual(self.click("tap").get("chain"), ["nod"])
        [snapshot] = [i for i in self.server.registry.intents_since(seq) if i.get("event") == "snapshot"]
        # her motion overrides hold on the new chooser
        self.assertEqual([(r["clip"], r.get("chain")) for r in snapshot["reactions"]["click"]], [("tap", ["nod"])])
        self.assertEqual(self.server.spatial.diag()["motion_package"], self.library.package("aster").key_text)
        self.assertNotEqual(self.library.package("aster").key_text, old)
        self.assertEqual(self.server.character, "aster")

    def publish(self, motion):
        """The library with aster's package installed, the motion pack's entries in it only when motion."""
        from brain.characters import Repository
        from character_library import Library
        self.library = Library(self.state_dir / "library")
        source = self.state_dir / "aster"
        shutil.copytree(support.DEV_LIBRARY / "sources" / "aster", source)
        if motion:
            shutil.copytree(MOTION_PACK, source, dirs_exist_ok=True)
        self.library.install(support.pack(source))
        self.server.characters = Repository(self.library.root / "current.json")
        with self.server._mouth_lock, self.server._switch_lock:
            self.server._swap_held("aster", None)

    def click(self, clip):
        return next(r for r in self.server.spatial._reactions["click"] if r["clip"] == clip)


if __name__ == "__main__":
    unittest.main()
