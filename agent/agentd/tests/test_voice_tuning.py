"""Per-character voice tuning: validation, storage, the character page's voice routes and the speech request body."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
from urllib.parse import parse_qs, urlsplit
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from api.speech import PREVIEW  # noqa: E402
from character.binding import Bindings  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from brain.markers import EMOTIONS  # noqa: E402
from voice.providers.breeze_cpp import speech_fields  # noqa: E402
from voice.tuning import BREEZE_EXPRESSIVE_CFG, EMOTION_STRENGTH, EMPTY, EMPTY_BREEZE, VoiceTuning, request_fields  # noqa: E402
import support  # noqa: E402
from support import serve_in_thread, wait_for  # noqa: E402
import test_gsv_api_engine as api_helpers  # noqa: E402
import test_openai_speech_engine as openai_helpers  # noqa: E402
import test_server as helpers  # noqa: E402
import test_speech as speech_helpers  # noqa: E402
from test_voice_test import stream  # noqa: E402
from voice.providers.gsv_api import GsvApiEngine  # noqa: E402
from voice.providers.openai_speech import OpenAiSpeechEngine  # noqa: E402

FULL = {"profile": "turbo", "postprocess": "fix", "reference_id": "ref-2", "temperature": 0.7, "top_k": 30,
        "sample_steps": 16, "cfg_rate": 1.5, "loudness_db": 2.5}
BREEZE = {"reference_id": "mine-1", "emotion_strength": 2.3, "temperature": 0.7, "top_k": 40, "seed": 2**31 - 1,
          "instructions": {"zh": {"happy": "用开心的语气说"}, "en": {}}}
REGISTRY = {
    "voice_a:zh": {"inference_parameters": {"temperature": 0.8, "top_k": 50}},
    "voice_a:zh@turbo": {"variant": "v5turbo", "postprocess": "fix", "version": "20261130.1",
                         "inference_parameters": {"temperature": 0.6, "top_k": 20, "sample_steps": 8, "cfg_rate": 0.5}},
    "voice_a:zh-Hans": {}, "voice_a:ja": {}, "voice_b:zh": {},
}


def wav(frames, rate=24000, width=2, channels=1):
    out = io.BytesIO()
    with wave.open(out, "wb") as clip:
        clip.setnchannels(channels)
        clip.setsampwidth(width)
        clip.setframerate(rate)
        clip.writeframes(frames)
    return out.getvalue()


class FakeTTS(ThreadingHTTPServer):
    def __init__(self):
        self.statuses = {}  # path -> status other than 200
        self.bodies = {}  # path -> the 200 body sent instead of its own
        self.audio = wav(b"\x01\x00\x02\x00")
        self.requests = []
        super().__init__(("127.0.0.1", 0), _TTSHandler)


class _TTSHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def reply(self, status, raw):
        self.send_response(status)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        url = urlsplit(self.path)
        query = {name: values[0] for name, values in parse_qs(url.query).items()}
        self.server.requests.append(("GET", url.path, query, self.headers.get("Authorization")))
        status = self.server.statuses.get(url.path, 200)
        if status != 200:
            return self.reply(status, b'{"error":"x"}')
        if url.path in self.server.bodies:
            return self.reply(200, self.server.bodies[url.path])
        if url.path == "/tts/health":
            return self.reply(200, json.dumps({"status": "running", "registry": REGISTRY}).encode())
        if url.path == "/tts/references":
            profile = query.get("model_profile", "")
            return self.reply(200, json.dumps({"default_reference_id": f"ref-{profile or 'base'}", "references": [
                {"id": f"ref-{profile or 'base'}", "duration_s": 3.5, "text": "你好"}]}).encode())
        if url.path == "/tts/reference_audio":
            return self.reply(200, self.server.audio)
        self.reply(404, b"{}")

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(("POST", self.path, body, self.headers.get("Authorization")))
        status = self.server.statuses.get(self.path, 200)
        if status != 200:
            return self.reply(status, b"{}")
        self.send_response(200)
        self.end_headers()
        for line in stream():
            self.wfile.write((json.dumps(line) + "\n").encode())


class TuningTest(unittest.TestCase):
    def test_an_unreadable_file_is_moved_aside_with_its_bytes_and_a_save_writes_a_new_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, aside = Path(tmp) / "voice-tuning.json", Path(tmp) / "voice-tuning.json.unreadable"
            aside.write_bytes(b"an older unreadable file")
            damaged = b'{"characters": {"aster": {"profile": "tur'
            path.write_bytes(damaged)
            with self.assertLogs("voice.tuning", "WARNING"):
                store = VoiceTuning(tmp)
            self.assertEqual(aside.read_bytes(), damaged)
            self.assertFalse(path.exists())
            store.put("aster", FULL)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {"characters": {"aster": FULL}, "breeze": {}})
            self.assertEqual(aside.read_bytes(), damaged)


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

    def test_short_expressive_clauses_cap_breeze_cfg_so_laughter_and_sighs_are_not_swallowed(self):
        strong = {**EMPTY_BREEZE, "emotion_strength": 2.4}

        def cfg(tuning, text, emotion):
            request = SimpleNamespace(text=text, emotion=emotion, text_language="zh", language="zh")
            return float(speech_fields(tuning, request)["cfg_scale"])

        for clause in ("[笑]", "[笑] 好呀。", "[叹气] 算了。", "[laugh] Sure!", "[Sigh] Okay.", "(laugh) Ha.", "(sigh) Oh."):
            with self.subTest(clause=clause):
                self.assertEqual(cfg(strong, clause, "happy"), BREEZE_EXPRESSIVE_CFG)
                self.assertEqual(cfg(EMPTY_BREEZE, clause, "happy"), BREEZE_EXPRESSIVE_CFG)
        # Longer clauses and plain clauses without expressive cues keep the character's configured cfg.
        self.assertEqual(cfg(strong, "[笑] 今天天气真好，我们一起去公园散步顺便买杯咖啡吧。", "happy"), 2.4)
        self.assertEqual(cfg(strong, "好呀。", "happy"), 2.4)
        self.assertEqual(cfg(EMPTY_BREEZE, "好呀。", "happy"), EMOTION_STRENGTH)
        # Calm / no emotion always stays at 1.
        self.assertEqual(cfg(strong, "好呀。", "calm"), 1.0)
        self.assertEqual(cfg(strong, "好呀。", None), 1.0)


class RouteCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_dir = Path(tmp.name)
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), helpers.HOOK, support.UI, events_token=helpers.EVENTS)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.character = "birch"
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game")
        self.server.voice_tuning = VoiceTuning(self.state_dir)
        self.tts = FakeTTS()
        thread = serve_in_thread(self.tts)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.tts.server_close)
        self.addCleanup(self.tts.shutdown)
        self.server.speech = SpeechRelay(f"http://127.0.0.1:{self.tts.server_port}/tts", epoch=1, character="voice_b",
                                         language="zh", token="tts-token")

    def request(self, method, path, body=None, token=support.UI):
        raw = b"" if body is None else json.dumps(body).encode()
        head = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:9\r\nConnection: close\r\nAuthorization: Bearer {token}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(raw)}\r\n\r\n").encode()
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(head + raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)


class CharacterVoiceRoutesTest(RouteCase):
    def test_put_saves_and_get_reads_it_back(self):
        self.assertEqual(self.request("PUT", "/characters/aster/voice", {"tuning": FULL}),
                         (200, {"tuning": FULL, "gsv_api": None, "openai_speech": None}))
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["tuning"], FULL)
        self.assertEqual(VoiceTuning(self.state_dir).get("aster"), FULL)
        self.assertEqual(self.request("GET", "/characters/birch/voice")[1]["tuning"], EMPTY)

    def test_breeze_put_saves_and_get_reads_it_back_with_the_engine_defaults(self):
        self.assertEqual(self.request("PUT", "/characters/aster/voice/breeze", {"tuning": BREEZE}), (200, {"tuning": BREEZE}))
        status, reply = self.request("GET", "/characters/aster/voice/breeze")
        self.assertEqual((status, reply["tuning"], reply["defaults"]["emotion_strength"]), (200, BREEZE, 1.5))
        instructions = reply["defaults"]["instructions"]
        self.assertEqual({language: set(table) for language, table in instructions.items()},
                         {"zh": EMOTIONS - {"calm"}, "en": EMOTIONS - {"calm"}}, "calm is cloned without one")
        self.assertEqual(VoiceTuning(self.state_dir).breeze("aster"), BREEZE)
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["tuning"], EMPTY)
        self.assertEqual(self.request("GET", "/characters/birch/voice/breeze")[1]["tuning"], EMPTY_BREEZE)


class PreviewTest(RouteCase):
    def test_preview_speaks_in_the_character_s_voice_under_the_tuning(self):
        status, reply = self.request("POST", "/voice/preview", {"character": "aster", "text": "早上好。", "tuning": FULL})
        self.assertEqual(status, 200)
        self.assertEqual(set(reply), {"ok", "reason", "first_audio_ms", "total_ms", "audio_ms", "rtf", "sample_rate",
                                      "pcm_base64"})
        self.assertTrue(reply["ok"])
        self.assertIsNone(reply["reason"])
        self.assertEqual(reply["sample_rate"], 48000)
        self.assertEqual(base64.b64decode(reply["pcm_base64"]), b"\x00" * 16)
        self.assertEqual(reply["audio_ms"], 0)  # 8 samples
        self.assertIsNone(reply["rtf"])
        body = self.tts.requests[-1][2]
        self.assertEqual((body["character"], body["language"], body["text"]), ("voice_a", "zh", "早上好。"))
        self.assertEqual({k: body[k] for k in ("model_profile", "postprocess", "reference_id", "inference_overrides")},
                         request_fields(FULL))

    def test_a_character_of_the_local_engine_is_not_previewed_through_the_remote_service(self):
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="gsv_cpp")
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY}),
                         (200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": "unsupported:no_model"}))
        self.assertEqual(self.tts.requests, [])


class ReferenceTest(RouteCase):
    def test_reference_audio_decodes_to_s16le(self):
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&profile=turbo&id=ref-turbo"),
                         (200, {"sample_rate": 24000, "pcm_base64": base64.b64encode(b"\x01\x00\x02\x00").decode()}))
        self.assertEqual(self.tts.requests[-1][1:3], ("/tts/reference_audio", {
            "character": "voice_a", "language": "zh", "model_profile": "turbo", "id": "ref-turbo"}))
        self.request("GET", "/voice/reference?character=aster&id=ref-base")
        self.assertEqual(self.tts.requests[-1][2], {"character": "voice_a", "language": "zh", "id": "ref-base"})

    def test_a_stereo_reference_is_mixed_to_mono_and_a_broken_one_is_still_bad_audio(self):
        left = list(range(-300, 300, 2))
        frames = struct.pack(f"<{2 * len(left)}h", *(s for v in left for s in (v, v + 2)))
        self.tts.audio = wav(frames, channels=2)
        mono = struct.pack(f"<{len(left)}h", *(v + 1 for v in left))
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=ref-base"),
                         (200, {"sample_rate": 24000, "pcm_base64": base64.b64encode(mono).decode()}))
        whole = wav(frames, channels=2)
        cut = [whole[:-1], whole[:-2], wav(mono)[:-1]]  # a header promising more frames than the data holds
        for broken in (b"RIFF not a wav", wav(b"\x01\x02\x03", width=1), *cut):
            self.tts.audio = broken
            self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=ref-base"),
                             (502, {"error": "bad_audio"}))


class GsvApiRoutesTest(RouteCase):
    """Under gsv_api her voice is the record the voice tab saves, spoken by the running GsvApiEngine."""

    def setUp(self):
        super().setUp()
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="gsv_api")
        self.service = api_helpers.FakeService()
        thread = serve_in_thread(self.service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.service.server_close)
        self.addCleanup(self.service.shutdown)
        self.server.speech = SpeechRelay(f"http://127.0.0.1:{self.service.server_port}", epoch=1, character="voice_b",
                                         language="zh", token="api-token",
                                         engine=lambda relay: GsvApiEngine(relay, lambda cid: self.server.bindings.interface(cid, "gsv_api")))

    def test_her_first_interface_voice_voices_the_on_screen_character_and_clearing_it_silences_her(self):
        self.server.rebuild_voice = lambda cid: None
        self.server.character, self.server.character_voice_enabled = "cedar", False  # cedar's package has no voice
        self.request("PUT", "/characters/cedar/voice", {"tuning": EMPTY, "gsv_api": api_helpers.VOICE})
        self.assertTrue(self.server.character_voice_enabled)
        status, reply = self.request("PUT", "/characters/cedar/voice", {"tuning": EMPTY, "gsv_api": None})
        self.assertEqual(status, 200, reply)
        self.assertFalse(self.server.character_voice_enabled)

    def test_preview_speaks_her_saved_voice_under_the_tuning(self):
        self.server.bindings.set("aster", gsv_api=api_helpers.VOICE)
        status, reply = self.request("POST", "/voice/preview", {"character": "aster", "text": "早上好。",
                                                                "tuning": {**EMPTY, "temperature": 0.7, "sample_steps": 16}})
        self.assertEqual(status, 200)
        self.assertEqual(set(reply), set(PREVIEW))
        self.assertEqual((reply["ok"], reply["reason"], reply["sample_rate"]), (True, None, 48000), reply)
        self.assertTrue(base64.b64decode(reply["pcm_base64"]))
        body = [sent for method, _, sent, _ in self.service.requests if method == "POST"][0]
        self.assertEqual((body["text"], body["ref_audio_path"], body["temperature"], body["sample_steps"]),
                         ("早上好。", "/data/ref/voice_b.wav", 0.7, 16))
        self.assertNotIn("cfg_rate", body)


class OpenAiRoutesTest(RouteCase):
    """Under openai_speech the voice tab lists the service's voices and saves the one she speaks in."""

    def setUp(self):
        super().setUp()
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game",
                                        voice_provider="openai_speech")
        self.service = openai_helpers.FakeService()
        thread = serve_in_thread(self.service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.service.server_close)
        self.addCleanup(self.service.shutdown)
        self.url = f"http://127.0.0.1:{self.service.server_port}"
        self.server.speech = SpeechRelay(self.url, epoch=1, character="voice_b", language="zh", token="openai-token",
                                         engine=lambda relay: OpenAiSpeechEngine(relay, lambda cid: self.server.bindings.interface(cid, "openai_speech")))

    def test_a_voice_without_a_model_is_not_saved_and_says_why(self):
        for model in ("", "  "):
            with self.subTest(model=model):
                body = {"tuning": FULL, "openai_speech": {"model": model, "voice": "af_heart"}}
                self.assertEqual(self.request("PUT", "/characters/aster/voice", body),
                                 (400, {"error": "invalid_payload", "field": "openai_speech",
                                        "detail": "请填写模型名称：语音服务需要它才能发声"}))
        self.assertFalse((self.state_dir / "character-bindings.json").exists())
        self.assertFalse((self.state_dir / "voice-tuning.json").exists())


class SpeechBodyTest(unittest.TestCase):
    def test_spoken_lines_carry_the_on_screen_character_s_tuning(self):
        tts = speech_helpers.FakeTTS()
        serve_in_thread(tts)
        self.addCleanup(tts.server_close)
        self.addCleanup(tts.shutdown)
        relay = SpeechRelay(f"http://127.0.0.1:{tts.server_port}", epoch=1, character="voice_a", language="zh")
        with tempfile.TemporaryDirectory() as tmp:
            store = VoiceTuning(tmp)
            store.put("aster", {**EMPTY, "profile": "turbo", "top_k": 30})
            server = mock.Mock(character="aster")
            relay.tuning = lambda: request_fields(store.get(server.character))
            relay.speak("line-1", "一")
            self.assertTrue(wait_for(lambda: len(tts.bodies) == 1))
            server.character = "birch"
            relay.speak("line-2", "二")
            self.assertTrue(wait_for(lambda: len(tts.bodies) == 2))
            store.put("birch", {**EMPTY, "postprocess": "none"})
            relay.speak("line-3", "三")
            self.assertTrue(wait_for(lambda: len(tts.bodies) == 3))
        first, second, third = (body for _, body in tts.bodies)
        self.assertEqual((first["model_profile"], first["inference_overrides"]), ("turbo", {"top_k": 30}))
        self.assertNotIn("postprocess", first)
        self.assertNotIn("reference_id", first)
        self.assertFalse({"model_profile", "postprocess", "reference_id", "inference_overrides"} & set(second))
        self.assertEqual(third["postprocess"], "none")
        self.assertNotIn("model_profile", third)


if __name__ == "__main__":
    unittest.main()
