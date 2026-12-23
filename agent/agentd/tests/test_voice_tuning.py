"""Per-character voice tuning: its storage, the reference clip the voice tab plays, and the speech request body."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest import mock
from urllib.parse import parse_qs, urlsplit
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from api.speech import PREVIEW  # noqa: E402
from character.binding import Bindings  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from voice.providers.breeze_cpp import BreezeApiEngine, speech_fields  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import BREEZE_INSTRUCTIONS, EMPTY, EMPTY_BREEZE, VoiceTuning, request_fields  # noqa: E402
import support  # noqa: E402
from support import serve_in_thread, wait_for  # noqa: E402
import test_server as helpers  # noqa: E402
import test_speech as speech_helpers  # noqa: E402

FULL = {"profile": "turbo", "postprocess": "fix", "reference_id": "ref-2", "temperature": 0.7, "top_k": 30,
        "sample_steps": 16, "cfg_rate": 1.5, "loudness_db": 2.5}
BREEZE = {"reference_id": "mine-1", "emotion_strength": 2.3, "temperature": 0.7, "top_k": 40, "seed": 2**31 - 1}
REGISTRY = {
    "voice_a:zh": {"inference_parameters": {"temperature": 0.8, "top_k": 50}},
    "voice_a:zh@turbo": {"variant": "v5turbo", "postprocess": "fix", "version": "20261130.1",
                         "inference_parameters": {"temperature": 0.6, "top_k": 20, "sample_steps": 8, "cfg_rate": 0.5}},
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
        self.server.requests.append(("GET", url.path))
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
        self.server.requests.append(("POST", self.path))
        self.reply(404, b"{}")


class TuningTest(unittest.TestCase):
    def test_an_unreadable_file_is_moved_aside_with_its_bytes_and_a_save_writes_a_new_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, aside = Path(tmp) / "voice-tuning.json", Path(tmp) / "voice-tuning.json.unreadable"
            damaged = b'{"characters": {"aster": {"profile": "tur'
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

    def request(self, method, path, body=None):
        raw = b"" if body is None else json.dumps(body).encode()
        head = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:9\r\nConnection: close\r\nAuthorization: Bearer {support.UI}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(raw)}\r\n\r\n").encode()
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(head + raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)


class PreviewTest(RouteCase):

    def test_a_character_of_the_local_engine_is_not_previewed_through_the_remote_service(self):
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="gsv_cpp")
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY}),
                         (200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": "unsupported:no_reference"}))
        self.assertEqual(self.tts.requests, [])


    def test_a_breeze_preview_follows_the_emotion_and_its_strength_and_reads_numbers_as_a_reply_does(self):
        with mock.patch("voice.voice_provider.References.has_any", return_value=True):
            self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="breeze_api")
            relay = self.server.speech = SpeechRelay("http://127.0.0.1:9/breeze", 1, "voice", "zh",
                engine=lambda relay: BreezeApiEngine(relay, self.server.voice_tuning, None))
            asked = []
            with mock.patch("api.speech.engine_preview", lambda engine, request: asked.append(request) or {}):
                body = {"character": "aster", "text": "下午 3:20 见", "tuning": EMPTY}
                for chosen in ({"emotion": "happy"}, {}):
                    self.assertEqual(self.request("POST", "/voice/preview", body | chosen)[0], 200)
                self.assertEqual(self.request("POST", "/voice/preview", {**body, "emotion": "bored"})[0], 400)
        happy, calm = asked
        said = [speech_fields({**EMPTY_BREEZE, "emotion_strength": strength}, happy) for strength in (1, 1.5, 3)]
        self.assertEqual([fields["cfg_scale"] for fields in said], ["1", "1.5", "3"])
        self.assertEqual({fields["instruction"] for fields in said}, {BREEZE_INSTRUCTIONS["zh"]["happy"]})
        self.assertEqual(speech_fields(EMPTY_BREEZE, calm)["instruction"], "")
        self.assertEqual(happy.text, relay._request("下午 3:20 见").text)
        self.assertNotIn("3:20", happy.text)


class ReferenceTest(RouteCase):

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
