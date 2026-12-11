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

from infra import plugins
from infra.secrets import MemorySecrets
from brain import persona
from brain.provider import Mouth
from api.handler import Handler
from daemon.agentd_server import AgentdServer
from motion.settings import MotionSettings
from voice.voice_provider import make_provider
import support
import test_server as helpers
import test_speech as speech_helpers

MOTION_PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"  # a package's motion entries
VOICES = {"cedar": None, "birch": ("voice_b", "zh"), "aster": ("voice_a", "zh"),
          "dahlia": None, "elder": None}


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


class PackageDefaultsTest(BindingCase):
    def bindings(self):
        """What main() hands make_provider: Bindings, which without a file give the package voices."""
        from character.binding import Bindings
        return Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)

    def test_no_file_voice_and_switch_defaults_for_all_five_characters(self):
        self.assertEqual(self.server.characters.ids(), sorted(VOICES))
        for cid, expected in VOICES.items():
            with self.subTest(cid=cid):
                self.assertEqual(self.voices.voice(cid), expected)
                voice = make_provider(voice_args(cid), self.bindings(), cid, 7, None)
                relay = voice.relay()
                self.assertEqual(None if relay is None else (relay.character, relay.language), expected)
                self.assertEqual(voice.state().reason, None if expected else "unsupported:no_voice")
                self.server.speech = relay
                with self.server._mouth_lock, self.server._switch_lock:
                    self.server._swap_held(cid, None)
                self.assertEqual(self.server.character_voice_enabled, expected is not None)
                self.assertEqual(self.server._text_only("text"), expected is None)
        self.assertFalse((self.state_dir / "character-bindings.json").exists())

    def test_no_file_motion_and_persona_defaults(self):
        self.assertEqual(self.settings.backend, "game")
        for cid in VOICES:
            with self.subTest(cid=cid):
                card = self.server.characters.load_card(cid)
                self.assertEqual(Mouth(character=cid).card, card)
                self.assertNotIn(persona.MOTION_RULE, bound_prompt(self.server, cid))

    def test_no_file_tts_requests_and_c2_stream_bytes(self):
        for cid, expected in VOICES.items():
            if expected is None:
                continue  # no voice: agentd voices none of its lines (the test above)
            with self.subTest(cid=cid):
                relay = make_provider(voice_args(cid), self.bindings(), cid, 7, "tts-secret").relay()
                self.server.speech = relay
                connection = mock.Mock()

                def response():
                    body = json.loads(connection.request.call_args.args[2])
                    stream = speech_helpers.upstream_lines({**body, "session_epoch": "upstream",
                                                            "turn_id": "upstream"}, cues=True)
                    reply = mock.MagicMock(status=200)
                    reply.__iter__.return_value = [(json.dumps(line) + "\n").encode() for line in stream]
                    return reply

                connection.getresponse.side_effect = response
                with mock.patch.object(relay, "_connection", return_value=connection):
                    utterance = relay.begin_utterance("line-1", generation=0, trace_id="trace-1")
                    relay.add_clause(utterance, "你好。")
                    relay.end_utterance(utterance)
                    lines = speech_helpers.SpeechRelayTest.collect(self, relay, 1)
                method, path, raw, headers = connection.request.call_args.args
                body = json.loads(raw)
                self.assertEqual(method, "POST")
                self.assertEqual(path, "/speech_stream")
                self.assertEqual(headers["Authorization"], "Bearer tts-secret")
                self.assertEqual((body["character"], body["language"]), expected)
                self.assertEqual(body["voice_profile_id"], ".".join((*expected, "default")))
                begin, *rest = speech_helpers.upstream_lines(body, cues=True)
                self.assertEqual(lines, [{**begin, "gain": 1.0}, *rest])  # the relay adds only the speaker gain
                with mock.patch.object(relay.lines, "wait", side_effect=BrokenPipeError):
                    status, raw = self.request_bytes("GET", f"/speech?after={relay.lines.stream_epoch}-0")
                self.assertEqual(status, 200)
                hello, _, speech = raw.partition(b"\n")
                self.assertEqual(json.loads(hello)["event"], "stream.hello")
                self.assertEqual(speech, b"".join((json.dumps({**line, "stream_seq": seq}, ensure_ascii=False)
                                                  + "\n").encode() for seq, line in enumerate(lines, 1)))


class DefaultPromptTest(BindingCase):
    def test_no_file_prompts_match_the_package_cards(self):
        from character.binding import Bindings, effective
        support.enable_plugins(self, "motion_generation")
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        for backend in ("game", "generated"):
            self.settings.update({"backend": backend})
            for cid in ("aster", "birch"):
                with self.subTest(cid=cid, backend=backend):
                    self.assertEqual(bound_prompt(self.server, cid), package_prompt(self.server, cid, backend == "generated"))
        self.assertFalse((self.state_dir / "character-bindings.json").exists())

    def test_without_bindings_the_prompt_is_the_game_one(self):
        self.settings.update({"backend": "generated"})
        self.assertEqual(bound_prompt(self.server, "aster"), package_prompt(self.server, "aster", False))


class BoundPromptTest(BindingCase):
    IDENTITY = "她是一位刚到岗的测试员。"

    def setUp(self):
        super().setUp()
        from character.binding import Bindings, effective
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.server.mouth_factory = lambda cid: Mouth(character=cid)
        self.server.mouth = Mouth(character="aster")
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

    def instructions(self):
        from character.binding import bound, effective
        return bound(self.server.characters.load_card(self.server.character), effective(self.server))[0]["post_history_instructions"]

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

    def test_a_generated_binding_gets_the_game_rule_while_motion_generation_is_off(self):
        from brain.provider import chat_system
        from character.binding import effective
        phrases = ["waves", "bows deeply"]
        self.bind("aster", {"revision": 0, "motion": {"driver": "generated"}})
        with mock.patch.dict(plugins.resolved, motion_generation=False):
            text = chat_system(self.server.characters.load_card("aster"), effective(self.server), phrases)[0]
        self.assertEqual(effective(self.server)["motion"]["driver"], "generated")  # the saved binding is kept
        self.assertIn(persona.GAME_MOTION_RULE.format(phrases[0], "; ".join(phrases)), text)
        self.assertNotIn(persona.MOTION_RULE, text)

    def test_bound_tells_the_generated_rule_the_game_rule_and_none_apart(self):
        from character.binding import bound
        card = self.server.characters.load_card("aster")
        binding = {"motion": {"driver": "generated"}, "persona": {"overrides": {}}}
        self.assertEqual(bound(card, binding), (card, "game"))  # motion_generation is off by default
        support.enable_plugins(self, "motion_generation")
        self.assertEqual(bound(card, None), (card, False))
        self.assertEqual(bound(card, binding), (card, True))
        self.assertEqual(bound(card, {**binding, "motion": {"driver": "game"}}), (card, "game"))

    def test_motion_service_available_requires_plugin_and_service_url(self):
        from types import SimpleNamespace
        from character.binding import bound, motion_service_available
        card = self.server.characters.load_card("aster")
        binding = {"motion": {"driver": "generated"}, "persona": {"overrides": {}}}
        self.assertFalse(motion_service_available(self.server))
        support.enable_plugins(self, "motion_generation")
        self.server.motion = SimpleNamespace(service_url=None)
        self.assertFalse(motion_service_available(self.server))
        self.assertEqual(bound(card, binding, service_available=False), (card, "game"))
        self.server.motion.service_url = "http://127.0.0.1:48830"
        self.assertTrue(motion_service_available(self.server))
        self.assertEqual(bound(card, binding, service_available=True), (card, True))

    def test_a_bound_field_outlives_the_package_translation(self):
        from character.binding import bound
        mine = [{"user": "早", "reply": "早上好。"}]
        card = {"tone_rules": ["包里的"], "catchphrases": [], "examples": [{"user": "嗨", "reply": "嗯。"}],
                "i18n": {"en": {"tone_rules": ["package en"], "catchphrases": [{"phrase": "Hm", "when": "always"}]}}}
        binding = {"motion": {"driver": "game"}, "persona": {"overrides": {"tone_rules": ["我自己的"], "examples": mine}}}
        for language in ("en", "ja"):
            english = persona.localized(bound(card, binding)[0], language)
            self.assertEqual((english["tone_rules"], english["examples"]), (["我自己的"], mine))
        english = persona.localized(bound(card, binding)[0], "en")
        self.assertEqual(english["catchphrases"], [{"phrase": "Hm", "when": "always"}])
        self.assertEqual(card["i18n"]["en"]["tone_rules"], ["package en"])

    def test_post_history_override_reaches_the_mouth(self):
        self.server.mouth = Mouth(character="aster", lore=False)
        instructions = "回答控制在两句以内。"
        self.bind("aster", {"revision": 0, "persona": {"overrides": {"post_history_instructions": instructions}}})
        self.assertEqual(self.instructions(), instructions)
        self.bind("aster", {"revision": 1, "persona": None})
        self.assertEqual(self.instructions(), self.server.mouth.card["post_history_instructions"])


class BindingsTest(BindingCase):
    def setUp(self):
        super().setUp()
        from character.binding import Bindings, effective
        self.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.path = self.state_dir / "character-bindings.json"

    def test_defaults_and_live_global_motion(self):
        for cid, voice in VOICES.items():
            with self.subTest(cid=cid):
                self.assertEqual(self.bindings.effective(cid), {
                    "character_id": cid, "revision": 0,
                    "voice": None if voice is None else {"provider": "gsv_remote", "voice_id": voice[0],
                                                         "language": voice[1], "source": "package", "package": cid},
                    "motion": {"driver": "game", "source": "global"},
                    "persona": {"overrides": {}, "source": "package"}})
        self.settings.update({"backend": "generated"})
        self.assertEqual(self.bindings.effective("aster")["motion"], {"driver": "generated", "source": "global"})
        self.assertFalse(self.path.exists())

    def test_loads_persisted_overrides_and_rejects_unknown_character(self):
        from character.binding import Bindings
        voice = {"voice_id": "custom", "language": "ja"}
        motion = {"driver": "generated"}
        overrides = {"identity": "a custom identity", "post_history_instructions": "stay brief"}
        self.path.write_text(json.dumps({
            "revision": 3,
            "characters": {
                "aster": {"voice": voice, "motion": motion, "persona": {"overrides": overrides}},
                "unknown": {"motion": {"driver": "game"}},
            },
        }), encoding="utf-8")
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(loaded.effective("aster"), {
            "character_id": "aster", "revision": 3,
            "voice": {"provider": "gsv_remote", **voice, "source": "user"}, "motion": {**motion, "source": "user"},
            "persona": {"overrides": overrides, "source": "user"}})
        self.assertEqual(loaded.voice("aster"), ("custom", "ja"))
        with self.assertRaises(ValueError):
            loaded.effective("unknown")

    def test_a_damaged_file_reads_as_no_bindings(self):
        from character.binding import Bindings
        for text in ('{"revision": 3, "charac', '[]', '{"characters": {}}', '{"revision": "3", "characters": {}}',
                     '{"revision": 3, "characters": []}', '{"revision": 3}'):
            with self.subTest(text=text):
                self.path.write_text(text, encoding="utf-8")
                with self.assertLogs("character.binding", "WARNING"):
                    loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
                self.assertEqual(loaded.effective("aster"), self.bindings.effective("aster"))

    def test_an_unreadable_file_is_moved_aside_with_its_bytes_and_a_save_writes_a_new_one(self):
        from character.binding import Bindings
        aside = self.state_dir / "character-bindings.json.unreadable"
        aside.write_bytes(b"an older unreadable file")
        damaged = b'{"revision": 3, "characters": {"aster": {"voice": {"voice_id": "cust'
        self.path.write_bytes(damaged)
        with self.assertLogs("character.binding", "WARNING"):
            loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(aside.read_bytes(), damaged)
        self.assertFalse(self.path.exists())
        loaded.set_voice("aster", "custom", "ja")
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")),
                         {"revision": 1, "characters": {"aster": {"voice": {"voice_id": "custom", "language": "ja"}}}})
        self.assertEqual(aside.read_bytes(), damaged)

    def test_a_record_of_a_character_not_installed_outlives_a_save_of_another(self):
        from character.binding import Bindings
        ghost = {"voice": {"voice_id": "ghost_voice", "language": "ja"}, "motion": {"driver": "generated"}}
        self.path.write_text(json.dumps({"revision": 2, "characters": {"ghost": ghost}}), encoding="utf-8")
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        with self.assertRaises(ValueError):
            loaded.effective("ghost")
        loaded.set_voice("aster", "custom", "ja")
        loaded.set_interface_voice("birch", openai_speech={"model": "kokoro", "voice": "x"})
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["characters"]["ghost"], ghost)

    def test_a_damaged_record_is_dropped_and_an_unknown_field_ignored(self):
        from character.binding import Bindings
        voice = {"voice_id": "custom", "language": "ja"}
        self.path.write_text(json.dumps({"revision": 2, "renamed": 1, "characters": {
            "aster": "custom", "birch": {"voice": voice, "extra": True}, "cedar": {"voice": {"voice_id": 5}},
            "dahlia": {"persona": {}}, "elder": {"motion": "generated"}}}), encoding="utf-8")
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(loaded.effective("birch")["voice"], {"provider": "gsv_remote", **voice, "source": "user"})
        for cid in ("aster", "cedar", "dahlia", "elder"):
            with self.subTest(cid=cid):
                self.assertEqual(loaded.effective(cid), {**self.bindings.effective(cid), "revision": 2})

    def test_a_motion_record_without_a_driver_is_dropped(self):
        from character.binding import Bindings, bound
        self.path.write_text(json.dumps({"revision": 2, "characters": {"aster": {"motion": {}}}}), encoding="utf-8")
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(loaded.effective("aster"), {**self.bindings.effective("aster"), "revision": 2})
        self.assertEqual(bound({}, loaded.effective("aster")), ({}, "game"))

    def test_every_character_takes_the_global_provider_and_her_pack_voice_only_on_the_lip_sync_service(self):
        from character.binding import Bindings
        self.path.write_text(json.dumps({"revision": 1, "characters": {
            "aster": {"voice": {"provider": "piper", "voice_id": "custom", "language": "ja"}},
            "cedar": {"voice": {"voice_id": "custom", "language": "zh"}}}}), encoding="utf-8")
        for provider in ("gsv_cpp", "gsv_remote", "gsv_api", "openai_speech"):
            with self.subTest(provider=provider):
                loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend,
                                  voice_provider=provider)
                remote = provider == "gsv_remote"  # a voice pack is installed on the lip-sync service alone
                self.assertEqual(loaded.effective("aster")["voice"],
                                 {"provider": provider, "voice_id": "custom", "language": "ja", "source": "user"}
                                 if remote else {"provider": provider, "voice_id": "voice_a", "language": "zh",
                                                 "source": "package", "package": "aster"})
                self.assertEqual(loaded.effective("birch")["voice"],
                                 {"provider": provider, "voice_id": "voice_b", "language": "zh", "source": "package",
                                  "package": "birch"})
                self.assertEqual([loaded.provider(cid) for cid in ("aster", "birch", "cedar")], [provider] * 3)
                self.assertEqual(loaded.voice("aster"), ("custom", "ja") if remote else ("voice_a", "zh"))
                self.assertEqual(loaded.voice("cedar"), ("custom", "zh") if remote else None)
                self.assertEqual((loaded.package("aster"), loaded.package("birch")),
                                 (None if remote else "aster", "birch"),
                                 "her package's model speaks only her package's voice, whatever it is named")

    def test_interface_voices_are_saved_per_character_as_the_next_revision(self):
        from character.binding import Bindings
        api = {"gpt_weights": "GPT_weights/voice_b.ckpt", "sovits_weights": "SoVITS_weights/voice_b.pth",
               "ref_audio_path": "/data/voice_b.wav", "prompt_text": "你好", "prompt_lang": "zh"}
        openai = {"model": "kokoro", "voice": "zf_xiaoxiao"}
        self.assertEqual((self.bindings.api_voice("aster"), self.bindings.openai_voice("aster")), (None, None))
        self.bindings.set_voice("aster", "custom", "ja")
        self.bindings.set_interface_voice("aster", gsv_api=api)
        self.bindings.set_interface_voice("aster", openai_speech=openai)
        self.assertEqual(self.bindings.revision, 3)
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual((loaded.api_voice("aster"), loaded.openai_voice("aster"), loaded.voice("aster")),
                         (api, openai, ("custom", "ja")))
        self.assertEqual((loaded.api_voice("birch"), loaded.revision), (None, 3))
        loaded.set_interface_voice("aster", gsv_api=None)
        self.assertEqual((loaded.api_voice("aster"), loaded.openai_voice("aster"), loaded.revision), (None, openai, 4))
        with self.assertRaises(ValueError):
            loaded.api_voice("unknown")

    def test_motion_and_persona_overrides_are_saved_per_character_as_the_next_revision(self):
        from character.binding import Bindings
        overrides = {"tone_rules": ["我自己的"], "catchphrases": [{"phrase": "嗯", "when": "always"}]}
        self.bindings.set_voice("aster", "custom", "ja")
        self.bindings.set_overrides("aster", motion={"driver": "generated"}, persona={"overrides": overrides})
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual((loaded.revision, loaded.voice("aster")), (2, ("custom", "ja")))
        self.assertEqual({k: loaded.effective("aster")[k] for k in ("motion", "persona")},
                         {"motion": {"driver": "generated", "source": "user"},
                          "persona": {"overrides": overrides, "source": "user"}})
        loaded.set_overrides("aster", motion=None)
        self.assertEqual((loaded.effective("aster")["motion"], loaded.effective("aster")["persona"]["source"]),
                         ({"driver": "game", "source": "global"}, "user"))
        self.assertEqual(loaded.effective("birch")["persona"], {"overrides": {}, "source": "package"})

    def test_a_damaged_interface_voice_reads_as_none_and_an_unknown_field_is_dropped(self):
        from character.binding import Bindings
        api = {"gpt_weights": "a.ckpt", "sovits_weights": "b.pth", "ref_audio_path": "/r.wav", "prompt_text": "",
               "prompt_lang": "ja"}
        self.path.write_text(json.dumps({"revision": 1, "characters": {
            "aster": {"voice": {"voice_id": "custom", "language": "ja"}, "gsv_api": {**api, "prompt_lang": "en"},
                      "openai_speech": {"model": "kokoro"}},
            "birch": {"gsv_api": {**api, "seed": 1}, "openai_speech": {"model": "kokoro", "voice": 3}},
            "cedar": {"gsv_api": "a.ckpt", "openai_speech": {"model": "", "voice": "af_heart", "speed": 2}}}}),
            encoding="utf-8")
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual((loaded.api_voice("aster"), loaded.openai_voice("aster"), loaded.voice("aster")),
                         (None, None, ("custom", "ja")))
        self.assertEqual((loaded.api_voice("birch"), loaded.openai_voice("birch")), (api, None))
        self.assertEqual((loaded.api_voice("cedar"), loaded.openai_voice("cedar")),
                         (None, {"model": "", "voice": "af_heart"}))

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
                loaded.set_interface_voice("cedar", **voices)
                self.assertEqual(loaded.voice("cedar"), ("cedar", language))
                self.assertIsNone(loaded.voice("dahlia"))
        on_cpp = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend, voice_provider="gsv_cpp")
        self.assertIsNone(on_cpp.voice("cedar"))

    def test_an_unknown_provider_leaves_the_character_text_only(self):
        from character.binding import Bindings
        from voice.voice_provider import NoVoice
        loaded = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend, voice_provider="piper")
        voice = make_provider(voice_args("birch"), loaded, "birch", 7, None)
        self.assertIsInstance(voice, NoVoice)
        self.assertEqual(voice.state().reason, "unknown_provider:piper")


class BindingRoutesTest(BindingCase):
    def setUp(self):
        super().setUp()
        from character.binding import Bindings, effective
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.server.speech = helpers.FakeRelay()
        self.server.speech.character, self.server.speech.language = "voice_a", "zh"
        self.server.mouth = helpers.FakeMouth([])
        self.server.mouth.history = [["user", "context", "reply"]]

    def test_get_reads_the_effective_binding(self):
        from character.binding import Bindings
        path = "/characters/aster/binding"
        self.assertEqual(self.request("GET", path)[1]["voice"], self.server.bindings.effective("aster")["voice"])
        (self.state_dir / "character-bindings.json").write_text(
            json.dumps({"revision": 1, "characters": {"aster": {"motion": {"driver": "generated"}}}}),
            encoding="utf-8")
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(self.request("GET", path)[1]["motion"], {"driver": "generated", "source": "user"})
        self.assertEqual(self.request("GET", path)[1]["revision"], 1)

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

    def test_put_takes_each_field_the_settings_panel_edits(self):
        overrides = {"user_title": "前辈", "identity": "你是阿斯特。", "personality": "认真。", "relationship": "你是他的助手。",
                     "tone_rules": ["短句"], "catchphrases": [{"phrase": "嗯", "when": "同意时。"}]}
        status, reply = self.request("PUT", "/characters/aster/binding", {"persona": {"overrides": overrides}})
        self.assertEqual((status, reply["persona"]["overrides"]), (200, overrides))
        prompt = bound_prompt(self.server)
        for text in ("前辈", "你是阿斯特。", "认真。", "你是他的助手。", "短句"):
            self.assertIn(text, prompt)

    def test_the_reply_carries_the_package_fields_in_the_reply_language(self):
        card = self.server.characters.load_card("aster")
        with mock.patch.object(self.server.characters, "load_card",
                               return_value={**card, "i18n": {"en": {"user_title": "Administrator"}}}), \
                mock.patch.object(type(self.server), "reply_language_now", return_value="en"):
            status, reply = self.request("PUT", "/characters/aster/binding", {"persona": {"overrides": {"personality": "认真。"}}})
            self.assertEqual(self.request("GET", "/characters/aster/binding")[1]["persona"]["defaults"], reply["persona"]["defaults"])
        self.assertEqual(reply["persona"]["defaults"], {
            "user_title": "Administrator", "identity": card["identity"], "personality": card["personality"],
            "relationship": card["relationship"], "tone_rules": card["tone_rules"], "catchphrases": card["catchphrases"]})

    def test_put_refuses_any_other_body_and_an_unknown_character(self):
        path = "/characters/aster/binding"
        for body in (None, [], {}, {"voice": None}, {"motion": None, "extra": 1}, {"motion": {"driver": "other"}},
                     {"motion": {"driver": "game", "speed": 2}}, {"motion": "game"}, {"persona": {"overrides": []}},
                     {"persona": {"overrides": {}, "source": "user"}}, {"persona": {"overrides": {"name": "x"}}},
                     {"persona": {"overrides": {"examples": []}}}, {"persona": {"overrides": {"identity": ""}}},
                     {"persona": {"overrides": {"personality": ["x"]}}}, {"persona": {"overrides": {"tone_rules": "短句"}}},
                     {"persona": {"overrides": {"catchphrases": [{"phrase": "嗯"}]}}}):
            with self.subTest(body=body):
                self.assertEqual(self.request("PUT", path, body), (400, {"error": "invalid_payload"}))
        self.assertFalse((self.state_dir / "character-bindings.json").exists())
        self.assertEqual(self.request("PUT", "/characters/unknown/binding", {"motion": None}),
                         (404, {"error": "unknown_character"}))
        for token in (None, helpers.HOOK, helpers.EVENTS):
            with self.subTest(token=token):
                self.assertEqual(self.request("PUT", path, {"motion": None}, token), (401, {"error": "unauthorized"}))

    def test_route_before_bindings_exist(self):
        del self.server.bindings
        self.assertEqual(self.request("GET", "/characters/aster/binding"), (503, {"error": "no_bindings"}))
        self.assertEqual(self.request("PUT", "/characters/aster/binding", {"motion": None}),
                         (503, {"error": "no_bindings"}))

    def test_unknown_character_and_path_limits(self):
        self.assertEqual(self.request("GET", "/characters/unknown/binding"), (404, {"error": "unknown_character"}))
        for cid in ("a-b_1", "a" * 64):
            self.assertEqual(self.request("GET", f"/characters/{cid}/binding"), (404, {"error": "unknown_character"}))
        for cid in ("", "a" * 65, "Aster", "a/b"):
            self.assertEqual(self.request("GET", f"/characters/{cid}/binding"), (404, {"error": "not_found"}))

    def test_only_ui_token_can_read(self):
        for token in (None, helpers.HOOK, helpers.EVENTS):
            with self.subTest(token=token):
                self.assertEqual(self.request("GET", "/characters/aster/binding", None, token),
                                 (401, {"error": "unauthorized"}))

    def test_switch_and_provider_use_persisted_user_voice(self):
        from character.binding import Bindings, effective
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
        self.assertEqual({r["clip"] for r in self.server.spatial.reactions()["click"]}, {"tap", "nod"})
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

    def add_motion(self):
        """Publish the motion pack's entries as her package's overlay."""
        self.library.publish_overlay("aster", MOTION_PACK)

    def test_a_package_that_gains_its_motion_gets_a_chooser_without_a_switch(self):
        self.publish(motion=False)
        self.assertIsNone(self.server.spatial.chooser)
        self.server._motion_package_due()
        self.add_motion()
        self.server._motion_package_due()
        self.assertEqual(self.server.spatial.diag()["motion_package"], self.library.package("aster").key_text)

    def test_her_new_chooser_gets_the_session_her_body_follows(self):
        from sessions.events import normalize_claude
        self.publish(motion=True)
        now = self.server.registry.clock()
        self.server.registry.ingest(normalize_claude({"hook_event_name": "UserPromptSubmit", "session_id": "A",
                                                      "cwd": "/a"}, now=now))
        self.server.registry.tick(now + 2.0)
        self.add_motion()
        self.server._motion_package_due()
        intents = [(item["display_session"], item["state"]) for _, item in self.server.spatial._intents]
        self.assertEqual(intents[-1], ("claude:A", "thinking"))
        self.assertEqual(intents.count(("claude:A", "thinking")), 1)

    def click(self, clip):
        return next(r for r in self.server.spatial.reactions()["click"] if r["clip"] == clip)


if __name__ == "__main__":
    unittest.main()
