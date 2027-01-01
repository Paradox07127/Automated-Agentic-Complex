"""Per-character voice tuning: its storage, the reference clip the voice tab plays, and the speech request body."""
import base64
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest import mock
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.speech import PREVIEW  # noqa: E402
from character.binding import Bindings  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from voice.providers.breeze_cpp import BreezeApiEngine, speech_fields  # noqa: E402
from voice.providers.gsv_api import GsvApiEngine  # noqa: E402
from voice.tuning import BREEZE_INSTRUCTIONS, EMPTY, EMPTY_BREEZE, VoiceTuning, request_fields, wav_reply  # noqa: E402
import support  # noqa: E402
from support import fetch, serve_in_thread, wait_for  # noqa: E402
import test_speech as speech_helpers  # noqa: E402

FULL = {"reference_id": "ref-2", "temperature": 0.7, "top_k": 30,
        "sample_steps": 16, "cfg_rate": 1.5, "loudness_db": 2.5}
BREEZE = {"reference_id": "mine-1", "emotion_strength": 2.3, "temperature": 0.7, "top_k": 40, "seed": 2**31 - 1,
          "emotion_references": {"happy": "mine-1"}}
def wav(frames, rate=24000, width=2, channels=1):
    out = io.BytesIO()
    with wave.open(out, "wb") as clip:
        clip.setnchannels(channels)
        clip.setsampwidth(width)
        clip.setframerate(rate)
        clip.writeframes(frames)
    return out.getvalue()


class TuningTest(unittest.TestCase):
    def test_an_unreadable_file_is_moved_aside_with_its_bytes_and_a_save_writes_a_new_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, aside = Path(tmp) / "voice-tuning.json", Path(tmp) / "voice-tuning.json.unreadable"
            damaged = b'{"characters": {"aster": {"reference_id": "tur'
            path.write_bytes(damaged)
            with self.assertLogs("voice.tuning", "WARNING"):
                store = VoiceTuning(tmp)
            self.assertEqual(aside.read_bytes(), damaged)
            self.assertFalse(path.exists())
            store.put("aster", FULL)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {"characters": {"aster": FULL}, "breeze": {}})
            path.write_bytes(b"{}")
            with self.assertLogs("voice.tuning", "WARNING"):
                VoiceTuning(tmp)
            self.assertEqual((aside.read_bytes(), aside.with_name(aside.name + "-2").read_bytes()), (damaged, b"{}"))

    def test_a_save_after_a_refused_read_keeps_every_character(self):
        with tempfile.TemporaryDirectory() as tmp:
            VoiceTuning(tmp).put("birch", FULL)
            whole = (Path(tmp) / "voice-tuning.json").read_bytes()
            with mock.patch.object(Path, "read_bytes", side_effect=PermissionError(13, "in use")), \
                    self.assertLogs("voice.tuning", "WARNING"):
                store = VoiceTuning(tmp)
                self.assertRaises(PermissionError, store.put, "aster", FULL)
            self.assertEqual([(p.name, p.read_bytes()) for p in Path(tmp).iterdir()], [("voice-tuning.json", whole)])
            store.put("aster", FULL)
            again = VoiceTuning(tmp)
            self.assertEqual((again.get("aster"), again.get("birch")), (FULL, FULL))


    def test_a_saved_value_out_of_its_range_reads_as_unset(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "voice-tuning.json"
            path.write_text(json.dumps({"characters": {"aster": {**FULL, "top_k": 101}}, "breeze": {"aster": {**BREEZE, "seed": -1}}}),
                            encoding="utf-8")
            store = VoiceTuning(tmp)
            self.assertEqual((store.get("aster"), store.breeze("aster")), ({**FULL, "top_k": None}, {**BREEZE, "seed": None}))


class BreezeTuningTest(unittest.TestCase):
    def test_breeze_tuning_is_stored_beside_the_gsv_tuning_and_neither_save_drops_the_other(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = VoiceTuning(tmp)
            self.assertEqual(store.breeze("aster"), EMPTY_BREEZE)
            store.put_breeze("aster", BREEZE)
            store.put("aster", FULL)
            self.assertEqual(json.loads((Path(tmp) / "voice-tuning.json").read_text(encoding="utf-8")),
                             {"characters": {"aster": FULL}, "breeze": {"aster": BREEZE}})
            again = VoiceTuning(tmp)
            self.assertEqual((again.get("aster"), again.breeze("aster"), again.breeze("birch")), (FULL, BREEZE, EMPTY_BREEZE))

    def test_emotion_instructions_saved_by_an_earlier_version_are_neither_read_nor_lost(self):
        old = {**BREEZE, "instructions": {"zh": {"happy": "笑着说"}}}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "voice-tuning.json"
            path.write_text(json.dumps({"characters": {}, "breeze": {"aster": old}}), encoding="utf-8")
            store = VoiceTuning(tmp)
            self.assertEqual(store.breeze("aster"), BREEZE)
            request = mock.Mock(emotion="happy", text="你好。", text_language="zh")
            self.assertEqual(speech_fields(store.breeze("aster"), request)["instruction"], BREEZE_INSTRUCTIONS["zh"]["happy"])
            store.put_breeze("aster", {**BREEZE, "top_k": 7})
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["breeze"]["aster"], {**old, "top_k": 7})


class RouteCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_dir = Path(tmp.name)
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), support.HOOK, support.UI, events_token=support.EVENTS)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.character = "birch"
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game")
        self.server.voice_tuning = VoiceTuning(self.state_dir)
        self.server.speech = support.speech_relay(None, epoch=1, engine=mock.Mock())


class PreviewTest(RouteCase):
    def test_a_character_without_a_reference_clip_is_not_previewed(self):
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="gsv_cpp")
        self.assertEqual(fetch(self.server, "POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY}),
                         (200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": "unsupported:no_reference"}))
        self.server.speech.engine.synthesize_clause.assert_not_called()

    def test_a_preview_on_a_gpt_sovits_service_names_the_missing_voice_and_reads_each_text_in_its_own_language(self):
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="gsv_api")
        self.server.speech = None
        body = {"character": "aster", "tuning": EMPTY}
        self.assertEqual(fetch(self.server, "POST", "/voice/preview", {**body, "text": "早"})[1].get("reason"), "unsupported:no_api_voice")
        self.server.bindings.set("aster", gsv_api={"gpt_weights": "a.ckpt", "sovits_weights": "a.pth", "ref_audio_path": "a.wav",
                                                   "prompt_text": "おはよう。", "prompt_lang": "ja"})
        self.server.speech = support.speech_relay("http://127.0.0.1:9", 1, engine=lambda relay: GsvApiEngine(relay, None))
        asked = []
        with mock.patch("api.speech.engine_preview", lambda engine, request: asked.append(request.text_language) or {}):
            for text in ("今天天气真不错。", "今日はいい天気ですね。", "Good morning to you.", "……"):
                fetch(self.server, "POST", "/voice/preview", {**body, "text": text})
            self.server.bindings.set("aster", gsv_api={"gpt_weights": "a.ckpt", "sovits_weights": "a.pth", "ref_audio_path": "a.wav",
                                                       "prompt_text": "早上好。", "prompt_lang": "zh"})
            with mock.patch.object(self.server.bindings, "voice", return_value=("voice_a", "ja")):
                fetch(self.server, "POST", "/voice/preview", {**body, "text": "今日はいい天気ですね。"})
        self.assertEqual(asked, ["zh", "ja", "en", None, "ja"])

    def test_a_breeze_preview_follows_the_emotion_and_its_strength_and_reads_numbers_as_a_reply_does(self):
        with mock.patch("voice.voice_provider.References.has_any", return_value=True):
            self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="breeze_api")
            relay = self.server.speech = support.speech_relay("http://127.0.0.1:9/breeze", 1,
                engine=lambda relay: BreezeApiEngine(relay, self.server.voice_tuning, None))
            asked, speaking = [], []

            def preview(engine, request):
                asked.append(request)
                speaking.append(self.server.speaking())
                return {}
            with mock.patch("api.speech.engine_preview", preview):
                body = {"character": "aster", "text": "下午 3:20 见", "tuning": EMPTY}
                for chosen in ({"emotion": "happy"}, {}):
                    self.assertEqual(fetch(self.server, "POST", "/voice/preview", body | chosen)[0], 200)
                self.assertEqual(fetch(self.server, "POST", "/voice/preview", {**body, "emotion": "bored"})[0], 400)
        self.assertEqual((speaking, self.server.speaking()), ([True, True], False))
        happy, calm = asked
        said = [speech_fields({**EMPTY_BREEZE, "emotion_strength": strength}, happy) for strength in (1, 1.5, 3)]
        self.assertEqual([fields["cfg_scale"] for fields in said], ["1", "1.5", "3"])
        self.assertEqual({fields["instruction"] for fields in said}, {BREEZE_INSTRUCTIONS["zh"]["happy"]})
        self.assertEqual(speech_fields(EMPTY_BREEZE, calm)["instruction"], "")
        self.assertEqual(happy.text, "下午 3点20分 见")


class ReferenceTest(unittest.TestCase):
    def test_a_stereo_reference_is_mixed_to_mono_and_a_broken_one_is_still_bad_audio(self):
        left = list(range(-300, 300, 2))
        frames = struct.pack(f"<{2 * len(left)}h", *(s for v in left for s in (v, v + 2)))
        mono = struct.pack(f"<{len(left)}h", *(v + 1 for v in left))
        whole = wav(frames, channels=2)
        self.assertEqual(wav_reply(whole), (None, {"sample_rate": 24000, "pcm_base64": base64.b64encode(mono).decode()}))
        cut = [whole[:-1], whole[:-2], wav(mono)[:-1],  # a header promising more frames than the data holds
               whole.replace(b"data", b"LIST" + struct.pack("<I", 5000) + b"data", 1)]  # a chunk longer than the file
        for broken in (b"RIFF not a wav", wav(b"\x01\x02\x03", width=1), *cut):
            self.assertEqual(wav_reply(broken), ("bad_audio", None))


class SpeechBodyTest(unittest.TestCase):
    def test_spoken_lines_carry_the_on_screen_character_s_tuning(self):
        tts = speech_helpers.FakeTTS()
        serve_in_thread(tts)
        self.addCleanup(tts.server_close)
        self.addCleanup(tts.shutdown)
        relay = support.speech_relay(f"http://127.0.0.1:{tts.server_port}", epoch=1, engine=speech_helpers.ServiceEngine)
        with tempfile.TemporaryDirectory() as tmp:
            store = VoiceTuning(tmp)
            store.put("aster", {**EMPTY, "top_k": 30})
            server = mock.Mock(character="aster")
            relay.tuning = lambda: request_fields(store.get(server.character))
            support.say_line(relay, "line-1", "一")
            self.assertTrue(wait_for(lambda: len(tts.bodies) == 1))
            server.character = "birch"
            support.say_line(relay, "line-2", "二")
            self.assertTrue(wait_for(lambda: len(tts.bodies) == 2))
            store.put("birch", {**EMPTY, "reference_id": "calm"})
            support.say_line(relay, "line-3", "三")
            self.assertTrue(wait_for(lambda: len(tts.bodies) == 3))
        first, second, third = (body for _, body in tts.bodies)
        self.assertEqual(first["inference_overrides"], {"top_k": 30})
        self.assertNotIn("reference_id", first)
        self.assertFalse({"reference_id", "inference_overrides"} & set(second))
        self.assertEqual(third["reference_id"], "calm")
