"""Per-character voice tuning: validation, storage, the character page's voice routes and the speech request body."""
import base64
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import socket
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
from voice.speech import SpeechRelay, connect, health as tts_health  # noqa: E402
from brain.markers import EMOTIONS  # noqa: E402
from voice.tuning import (BREEZE_EXPRESSIVE_CFG, EMOTION_STRENGTH, EMPTY, EMPTY_BREEZE, VoiceTuning,  # noqa: E402
                          breeze_clause_cfg, is_short_expressive_clause, request_fields, valid, valid_breeze)
import support  # noqa: E402
from support import serve_in_thread, wait_for  # noqa: E402
import test_gsv_api_engine as api_helpers  # noqa: E402
import test_openai_speech_engine as openai_helpers  # noqa: E402
import test_server as helpers  # noqa: E402
import test_speech as speech_helpers  # noqa: E402
from test_voice_test import stream  # noqa: E402
from voice.providers.gsv_api import GsvApiEngine  # noqa: E402
from voice.providers.openai_speech import OpenAiSpeechEngine  # noqa: E402
from voice.voice_provider import NoVoice, unsupported  # noqa: E402

FULL = {"profile": "turbo", "postprocess": "fix", "reference_id": "ref-2", "temperature": 0.7, "top_k": 30,
        "sample_steps": 16, "cfg_rate": 1.5, "loudness_db": 2.5}
BREEZE = {"reference_id": "mine-1", "emotion_strength": 2.3, "temperature": 0.7, "top_k": 40, "seed": 2**31 - 1,
          "instructions": {"zh": {"happy": "用开心的语气说"}, "en": {}}}
NO_INTERFACE = {"gsv_api": None, "openai_speech": None, "openai_voices": []}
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
    def test_valid_takes_every_key_set_or_null(self):
        self.assertTrue(valid(EMPTY))
        self.assertTrue(valid(FULL))
        self.assertTrue(valid({**FULL, "postprocess": "none", "temperature": 2, "cfg_rate": 0, "top_k": 100,
                               "sample_steps": 1, "profile": "a" * 32}))
        for loudness in (-12, -0.5, 0, 0.5, 6, 11.5, 12):
            with self.subTest(loudness=loudness):
                self.assertTrue(valid({**EMPTY, "loudness_db": loudness}))

    def test_valid_rejects_missing_unknown_mistyped_and_out_of_range(self):
        bad = [[], {**EMPTY, "seed": None}, {**EMPTY, "profile": "Turbo"}, {**EMPTY, "postprocess": "on"},
               {**EMPTY, "reference_id": 3}, {**EMPTY, "temperature": 2.01}, {**EMPTY, "top_k": 5.0}, {**EMPTY, "top_k": True},
               {**EMPTY, "loudness_db": 13}, {**EMPTY, "loudness_db": -12.5}, {**EMPTY, "loudness_db": 0.3},
               {**EMPTY, "loudness_db": "6"}, {**EMPTY, "loudness_db": True}, {**EMPTY, "loudness_db": float("nan")}]
        for tuning in bad:
            with self.subTest(tuning=tuning):
                self.assertFalse(valid(tuning))

    def test_request_fields_send_only_set_values(self):
        self.assertEqual(request_fields(EMPTY), {})
        self.assertEqual(request_fields(FULL), {
            "model_profile": "turbo", "postprocess": "fix", "reference_id": "ref-2",
            "inference_overrides": {"temperature": 0.7, "top_k": 30, "sample_steps": 16, "cfg_rate": 1.5}})
        self.assertEqual(request_fields({**EMPTY, "postprocess": "none", "top_k": 5}),
                         {"postprocess": "none", "inference_overrides": {"top_k": 5}})

    def test_store_reads_empty_and_writes_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = VoiceTuning(tmp)
            self.assertEqual(store.get("aster"), EMPTY)
            store.put("aster", FULL)
            self.assertEqual(store.get("aster"), FULL)
            self.assertEqual(json.loads((Path(tmp) / "voice-tuning.json").read_text(encoding="utf-8")),
                             {"characters": {"aster": FULL}, "breeze": {}})
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["voice-tuning.json"])
            self.assertEqual(VoiceTuning(tmp).get("aster"), FULL)
            self.assertEqual(VoiceTuning(tmp).get("birch"), EMPTY)

    def test_a_damaged_file_reads_as_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "voice-tuning.json"
            for text in ('{"characters": {"aster": {', '[]', '{}', '{"characters": []}'):
                with self.subTest(text=text):
                    path.write_text(text, encoding="utf-8")
                    with self.assertLogs("voice.tuning", "WARNING"):
                        store = VoiceTuning(tmp)
                    self.assertEqual(store.get("aster"), EMPTY)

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

    def test_an_unreadable_file_that_cannot_be_moved_aside_starts_without_tuning(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "voice-tuning.json"
            (Path(tmp) / "voice-tuning.json.unreadable").mkdir()
            path.write_bytes(b'{"characters": {')
            with self.assertLogs("voice.tuning", "WARNING"):
                store = VoiceTuning(tmp)
            self.assertEqual(store.get("aster"), EMPTY)
            self.assertEqual(path.read_bytes(), b'{"characters": {')

    def test_a_damaged_field_reads_as_unset_and_an_unknown_one_is_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "voice-tuning.json").write_text(json.dumps({"renamed": 1, "characters": {
                "aster": {"profile": "turbo", "top_k": "30", "temperature": 9, "seed": 1}, "birch": "turbo"}}),
                encoding="utf-8")
            store = VoiceTuning(tmp)
            self.assertEqual(store.get("aster"), {**EMPTY, "profile": "turbo"})
            self.assertEqual(request_fields(store.get("aster")), {"model_profile": "turbo"})
            self.assertEqual(store.get("birch"), EMPTY)


class BreezeTuningTest(unittest.TestCase):
    def test_valid_breeze_takes_every_key_set_or_null(self):
        self.assertTrue(valid_breeze(EMPTY_BREEZE))
        self.assertTrue(valid_breeze(BREEZE))
        self.assertTrue(valid_breeze({**BREEZE, "emotion_strength": 1, "temperature": 2, "top_k": 1, "seed": 0,
                                      "instructions": {"en": {"happy": "", "sad": "x" * 200}}}))
        self.assertTrue(valid_breeze({**BREEZE, "emotion_strength": 3.0, "temperature": 0.1, "top_k": 100}))

    def test_valid_breeze_rejects_each_bad_value(self):
        bad = [("reference_id", 3), ("emotion_strength", 3.1), ("emotion_strength", 0.9), ("emotion_strength", 1.25),
               ("emotion_strength", True), ("emotion_strength", float("nan")), ("temperature", 0.05),
               ("temperature", 2.1), ("temperature", "1"), ("top_k", 0), ("top_k", 101), ("top_k", 5.0), ("top_k", True),
               ("seed", -1), ("seed", 2**31), ("seed", 1.0), ("seed", True), ("instructions", []),
               ("instructions", {"ja": {}}), ("instructions", {"zh": []}), ("instructions", {"zh": {"joyful": "x"}}),
               ("instructions", {"zh": {"happy": "x" * 201}}), ("instructions", {"zh": {"happy": 1}}),
               ("instructions", {"zh": {"calm": "平静地说"}}), ("instructions", {"en": {"calm": ""}})]
        for field, value in bad:
            with self.subTest(field=field, value=value):
                self.assertFalse(valid_breeze({**EMPTY_BREEZE, field: value}))
        for tuning in ([], {**EMPTY_BREEZE, "cfg_rate": None}, {k: v for k, v in EMPTY_BREEZE.items() if k != "seed"}):
            with self.subTest(tuning=tuning):
                self.assertFalse(valid_breeze(tuning))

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

    def test_a_damaged_breeze_field_reads_as_unset(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "voice-tuning.json"
            path.write_text(json.dumps({"characters": {}, "breeze": {
                "aster": {"top_k": 30, "emotion_strength": 9, "seed": "1", "instructions": {"zh": {"happy": 1}}},
                "birch": 3}}), encoding="utf-8")
            store = VoiceTuning(tmp)
            self.assertEqual((store.breeze("aster"), store.breeze("birch")), ({**EMPTY_BREEZE, "top_k": 30}, EMPTY_BREEZE))
            path.write_text(json.dumps({"characters": {"aster": FULL}, "breeze": []}), encoding="utf-8")
            store = VoiceTuning(tmp)
            self.assertEqual((store.get("aster"), store.breeze("aster")), (FULL, EMPTY_BREEZE))

    def test_short_expressive_clauses_cap_breeze_cfg_so_laughter_and_sighs_are_not_swallowed(self):
        strong = {**EMPTY_BREEZE, "emotion_strength": 2.4}
        for clause in ("[笑]", "[笑] 好呀。", "[叹气] 算了。", "[laugh] Sure!", "[Sigh] Okay.", "(laugh) Ha.", "(sigh) Oh."):
            with self.subTest(clause=clause):
                self.assertTrue(is_short_expressive_clause(clause))
                self.assertEqual(breeze_clause_cfg(strong, clause, "happy"), BREEZE_EXPRESSIVE_CFG)
                self.assertEqual(breeze_clause_cfg(EMPTY_BREEZE, clause, "happy"), BREEZE_EXPRESSIVE_CFG)
        # Longer clauses and plain clauses without expressive cues keep the character's configured cfg.
        long_clause = "[笑] 今天天气真好，我们一起去公园散步顺便买杯咖啡吧。"
        self.assertFalse(is_short_expressive_clause(long_clause))
        self.assertEqual(breeze_clause_cfg(strong, long_clause, "happy"), 2.4)
        self.assertEqual(breeze_clause_cfg(strong, "好呀。", "happy"), 2.4)
        self.assertEqual(breeze_clause_cfg(EMPTY_BREEZE, "好呀。", "happy"), EMOTION_STRENGTH)
        # Calm / no emotion always stays at 1.0.
        self.assertEqual(breeze_clause_cfg(strong, "好呀。", "calm"), 1.0)
        self.assertEqual(breeze_clause_cfg(strong, "好呀。", None), 1.0)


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
    def test_a_service_reply_over_a_mebibyte_is_a_failed_read(self):
        health = json.dumps({"status": "running", "registry": REGISTRY}).encode()
        for path, body in (("/tts/health", health), ("/tts/references", b'{"default_reference_id": null, "references": []}')):
            with self.subTest(path=path):
                self.tts.bodies = {path: body + b" " * (1 << 20)}
                self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["service"],
                                 {"reason": "bad_response", "profiles": []})
        self.tts.bodies = {"/tts/health": health + b" " * (1 << 20)}
        conn = connect("http", "127.0.0.1", self.tts.server_port, 5)
        self.addCleanup(conn.close)
        with self.assertRaises(http.client.HTTPException):
            tts_health(conn, "/tts", None)

    def test_get_lists_the_profiles_of_the_character_s_own_voice(self):
        status, reply = self.request("GET", "/characters/aster/voice")
        self.assertEqual(status, 200)
        self.assertEqual(reply, {"tuning": EMPTY, "language": "zh", "service": {"reason": None, "profiles": [
            {"id": "", "variant": "v5dev", "postprocess": None, "version": None,
             "defaults": {"temperature": 0.8, "top_k": 50, "sample_steps": None, "cfg_rate": None},
             "default_reference_id": "ref-base", "references": [{"id": "ref-base", "duration_s": 3.5, "text": "你好"}]},
            {"id": "turbo", "variant": "v5turbo", "postprocess": "fix", "version": "20261130.1",
             "defaults": {"temperature": 0.6, "top_k": 20, "sample_steps": 8, "cfg_rate": 0.5},
             "default_reference_id": "ref-turbo", "references": [{"id": "ref-turbo", "duration_s": 3.5, "text": "你好"}]},
        ]}, "gsv_api": None, "openai_speech": None, "openai_voices": []})
        self.assertEqual([(path, query) for _, path, query, _ in self.tts.requests], [
            ("/tts/health", {}), ("/tts/references", {"character": "voice_a", "language": "zh"}),
            ("/tts/references", {"character": "voice_a", "language": "zh", "model_profile": "turbo"})])
        self.assertEqual({auth for *_, auth in self.tts.requests}, {"Bearer tts-token"})

    def test_get_without_voice_tts_or_service(self):
        self.assertEqual(self.request("GET", "/characters/cedar/voice"),
                         (200, {"tuning": EMPTY, "language": None, "service": {"profiles": [], "reason": "no_voice"},
                                **NO_INTERFACE}))
        self.assertEqual(self.request("GET", "/characters/nobody/voice"), (404, {"error": "unknown_character"}))
        self.tts.statuses["/tts/references"] = 500
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["service"],
                         {"profiles": [], "reason": "http_500"})
        self.tts.statuses["/tts/health"] = 401
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["service"],
                         {"profiles": [], "reason": "http_401"})
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            port = closed.getsockname()[1]
        self.server.speech = SpeechRelay(f"http://127.0.0.1:{port}", epoch=1, character="voice_b", language="zh")
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["service"],
                         {"profiles": [], "reason": "unreachable"})
        self.server.speech = None
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1],
                         {"tuning": EMPTY, "language": "zh", "service": {"profiles": [], "reason": "no_tts"}, **NO_INTERFACE})

    def test_a_stopped_tts_is_started_on_demand_and_asked_again(self):
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            port = closed.getsockname()[1]
        relay = SpeechRelay(f"http://127.0.0.1:{port}/tts", epoch=1, character="voice_b", language="zh", token="tts-token")
        live = self.tts.server_port

        class Ensurer:
            asked = 0

            def request(self):
                self.asked += 1

            def wait_ready(self, timeout):
                relay.port = live  # the service is up now
                return True
        relay.ensurer = ensurer = Ensurer()
        self.server.speech = relay
        self.assertIsNone(self.request("GET", "/characters/aster/voice")[1]["service"]["reason"])
        relay.port = port
        self.assertTrue(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY})[1]["ok"])
        self.assertEqual(ensurer.asked, 2)

    def test_with_no_voice_on_screen_the_tab_reads_the_service_at_its_address_with_the_saved_token(self):
        self.server.speech = None  # the on-screen character has no voice, so no relay was built
        self.server.tts_urls = {"tts": f"http://127.0.0.1:{self.tts.server_port}/tts"}
        self.server.tts_credentials = {"tts": SimpleNamespace(get=lambda: "saved-token")}
        self.assertIsNone(self.request("GET", "/characters/aster/voice")[1]["service"]["reason"])
        self.assertTrue(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY})[1]["ok"])
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=ref-base")[0], 200)
        self.assertEqual({auth for *_, auth in self.tts.requests}, {"Bearer saved-token"})
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="gsv_api")
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY}),
                         (503, {"error": "no_tts"}), "another provider never speaks through the lip-sync service")

    def test_put_saves_and_get_reads_it_back(self):
        self.assertEqual(self.request("PUT", "/characters/aster/voice", {"tuning": FULL}),
                         (200, {"tuning": FULL, "gsv_api": None, "openai_speech": None}))
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["tuning"], FULL)
        self.assertEqual(VoiceTuning(self.state_dir).get("aster"), FULL)
        self.assertEqual(self.request("GET", "/characters/birch/voice")[1]["tuning"], EMPTY)

    def test_put_rejects_invalid_tuning_and_unknown_character(self):
        for body in (None, {}, {"tuning": FULL, "extra": 1}, {"tuning": {**FULL, "top_k": 0}},
                     {"tuning": {**FULL, "seed": 1}}, {"tuning": {k: v for k, v in FULL.items() if k != "profile"}}):
            with self.subTest(body=body):
                self.assertEqual(self.request("PUT", "/characters/aster/voice", body),
                                 (400, {"error": "invalid_payload"}))
        self.assertEqual(self.request("PUT", "/characters/nobody/voice", {"tuning": FULL}),
                         (404, {"error": "unknown_character"}))
        self.assertFalse((self.state_dir / "voice-tuning.json").exists())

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

    def test_breeze_put_rejects_invalid_tuning_and_unknown_character(self):
        for body in (None, {}, {"tuning": BREEZE, "extra": 1}, {"tuning": {**BREEZE, "top_k": 0}}, {"tuning": FULL}):
            with self.subTest(body=body):
                self.assertEqual(self.request("PUT", "/characters/aster/voice/breeze", body),
                                 (400, {"error": "invalid_payload"}))
        self.assertEqual(self.request("PUT", "/characters/nobody/voice/breeze", {"tuning": BREEZE}),
                         (404, {"error": "unknown_character"}))
        self.assertEqual(self.request("GET", "/characters/nobody/voice/breeze"), (404, {"error": "unknown_character"}))
        self.assertFalse((self.state_dir / "voice-tuning.json").exists())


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

    def test_rtf_is_total_over_audio(self):
        from voice import voice_test

        def check(*_args, chunks, **_kw):
            chunks.append(b"\x00" * 96000)  # one second
            return {"ok": True, "first_audio_ms": 300, "total_ms": 1234, "reason": None}
        with mock.patch.object(voice_test, "check", check):
            reply = voice_test.preview("http://127.0.0.1:9", None, "voice_a", "zh", "早", {})
        self.assertEqual((reply["audio_ms"], reply["rtf"]), (1000, 1.23))

    def test_preview_sends_no_unset_field(self):
        self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY})
        body = self.tts.requests[-1][2]
        self.assertFalse({"model_profile", "postprocess", "reference_id", "inference_overrides"} & set(body))

    def test_a_character_of_the_local_engine_is_not_previewed_through_the_remote_service(self):
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="gsv_cpp")
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY}),
                         (200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": "unsupported:no_model"}))
        self.assertEqual(self.tts.requests, [])

    def test_preview_failures(self):
        self.tts.statuses["/tts/speech_stream"] = 500
        reply = self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY})[1]
        self.assertEqual(reply, {"ok": False, "reason": "http_500", "first_audio_ms": None, "total_ms": None,
                                 "audio_ms": None, "rtf": None, "sample_rate": None, "pcm_base64": None})
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "cedar", "text": "早", "tuning": EMPTY}),
                         (200, {"ok": False, "reason": "no_voice", "first_audio_ms": None, "total_ms": None,
                                "audio_ms": None, "rtf": None, "sample_rate": None, "pcm_base64": None}))
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "nobody", "text": "早", "tuning": EMPTY}),
                         (404, {"error": "unknown_character"}))
        for body in ({"character": "aster", "text": "", "tuning": EMPTY},
                     {"character": "aster", "text": " \n", "tuning": EMPTY},
                     {"character": "aster", "text": "早" * 201, "tuning": EMPTY},
                     {"character": "aster", "text": "早", "tuning": {**EMPTY, "cfg_rate": 9}},
                     {"character": "aster", "text": "早"}, {"text": "早", "tuning": EMPTY}):
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/voice/preview", body), (400, {"error": "invalid_payload"}))
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "aster", "text": "早" * 200,
                                                                 "tuning": EMPTY})[0], 200)
        self.server.speech = None
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY}),
                         (503, {"error": "no_tts"}))


class ReferenceTest(RouteCase):
    def test_reference_audio_decodes_to_s16le(self):
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&profile=turbo&id=ref-turbo"),
                         (200, {"sample_rate": 24000, "pcm_base64": base64.b64encode(b"\x01\x00\x02\x00").decode()}))
        self.assertEqual(self.tts.requests[-1][1:3], ("/tts/reference_audio", {
            "character": "voice_a", "language": "zh", "model_profile": "turbo", "id": "ref-turbo"}))
        self.request("GET", "/voice/reference?character=aster&id=ref-base")
        self.assertEqual(self.tts.requests[-1][2], {"character": "voice_a", "language": "zh", "id": "ref-base"})

    def test_reference_errors(self):
        for query in ("", "?character=aster", "?id=x", "?character=aster&id=x&profile=Bad!"):
            with self.subTest(query=query):
                self.assertEqual(self.request("GET", "/voice/reference" + query), (400, {"error": "invalid_payload"}))
        self.assertEqual(self.request("GET", "/voice/reference?character=nobody&id=x"),
                         (404, {"error": "unknown_character"}))
        self.tts.statuses["/tts/reference_audio"] = 404
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=x"), (502, {"error": "http_404"}))
        del self.tts.statuses["/tts/reference_audio"]
        self.tts.audio = wav(b"\x00" * 8, channels=2)
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=x"), (502, {"error": "bad_audio"}))
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            port = closed.getsockname()[1]
        self.server.speech = SpeechRelay(f"http://127.0.0.1:{port}", epoch=1, character="voice_b", language="zh")
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=x"), (502, {"error": "unreachable"}))
        self.server.speech = None
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=x"), (503, {"error": "no_tts"}))


class LocalEngineTest(RouteCase):
    """Under gsv_cpp the profile and the reference clips come from her package; aster's carries no model."""

    def setUp(self):
        super().setUp()
        self.server.bindings = Bindings(self.state_dir, self.server.characters, lambda: "game", voice_provider="gsv_cpp")
        self.server.speech = SpeechRelay(None, epoch=1, character="voice_b", language="zh", engine=lambda relay: None)

    def test_a_package_without_a_model_lists_no_profile(self):
        self.assertEqual(self.request("GET", "/characters/aster/voice"),
                         (200, {"tuning": EMPTY, "language": "zh", "service": {"profiles": [], "reason": None},
                                **NO_INTERFACE}))
        self.assertEqual(self.request("PUT", "/characters/aster/voice", {"tuning": FULL}),
                         (200, {"tuning": FULL, "gsv_api": None, "openai_speech": None}))

    def test_a_package_without_a_model_has_no_reference(self):
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=zh"), (404, {"error": "no_reference"}))
        self.assertEqual(self.tts.requests, [])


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
                                         engine=lambda relay: GsvApiEngine(relay, self.server.bindings.api_voice))

    def test_get_and_put_her_voice_without_profiles(self):
        self.assertEqual(self.request("GET", "/characters/aster/voice"),
                         (200, {"tuning": EMPTY, "language": "zh", "service": {"profiles": [], "reason": None},
                                **NO_INTERFACE}))
        self.assertEqual(self.request("PUT", "/characters/aster/voice", {"tuning": FULL, "gsv_api": api_helpers.VOICE}),
                         (200, {"tuning": FULL, "gsv_api": api_helpers.VOICE, "openai_speech": None}))
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["gsv_api"], api_helpers.VOICE)
        self.assertEqual(self.request("PUT", "/characters/aster/voice", {"tuning": FULL, "gsv_api": None}),
                         (200, {"tuning": FULL, "gsv_api": None, "openai_speech": None}))
        self.assertEqual(self.server.bindings.revision, 2)
        self.assertEqual(self.service.requests, [])

    def test_put_rejects_a_voice_that_does_not_hold(self):
        for body in ({"tuning": EMPTY, "gsv_api": {**api_helpers.VOICE, "prompt_lang": "en"}},
                     {"tuning": EMPTY, "gsv_api": {**api_helpers.VOICE, "gpt_weights": "x" * 1025}},
                     {"tuning": EMPTY, "openai_speech": {"model": "kokoro"}}, {"tuning": EMPTY, "other": None},
                     {"gsv_api": api_helpers.VOICE}):
            with self.subTest(body=body):
                self.assertEqual(self.request("PUT", "/characters/aster/voice", body), (400, {"error": "invalid_payload"}))
        self.assertFalse((self.state_dir / "character-bindings.json").exists())

    def test_a_change_to_the_on_screen_character_s_voice_is_followed_at_once(self):
        followed = []
        self.server.rebuild_voice = followed.append
        self.request("PUT", "/characters/aster/voice", {"tuning": EMPTY, "gsv_api": api_helpers.VOICE})
        self.assertEqual(followed, [])
        self.request("PUT", "/characters/birch/voice", {"tuning": EMPTY, "gsv_api": api_helpers.VOICE})
        self.assertEqual(followed, ["birch"])

    def test_her_first_interface_voice_voices_the_on_screen_character_and_clearing_it_silences_her(self):
        self.server.rebuild_voice = lambda cid: None
        self.server.character, self.server.character_voice_enabled = "cedar", False  # cedar's package has no voice
        self.request("PUT", "/characters/cedar/voice", {"tuning": EMPTY, "gsv_api": api_helpers.VOICE})
        self.assertTrue(self.server.character_voice_enabled)

    def test_saving_or_clearing_the_voice_of_the_on_screen_character_turns_her_voice_on_or_off(self):
        self.server.character = "cedar"  # her package has no voice
        self.server.voice_kind, self.server.rebuild_voice = "gsv_api", lambda cid: None
        self.server.voice = NoVoice(unsupported(self.server.bindings, "cedar"))
        self.server.character_voice_enabled = self.server.bindings.voice("cedar") is not None
        self.assertFalse(self.server.character_voice_enabled)
        self.request("PUT", "/characters/cedar/voice", {"tuning": EMPTY, "gsv_api": api_helpers.VOICE})
        self.assertTrue(self.server.character_voice_enabled)
        self.server.voice = SimpleNamespace(close=lambda: None)  # what the rebuild made of her saved voice
        self.request("PUT", "/characters/cedar/voice", {"tuning": EMPTY, "gsv_api": None})
        self.assertFalse(self.server.character_voice_enabled)

    def test_preview_speaks_her_saved_voice_under_the_tuning(self):
        self.server.bindings.set_interface_voice("aster", gsv_api=api_helpers.VOICE)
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

    def test_a_character_without_her_voice_is_not_previewed(self):
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY}),
                         (200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": "unsupported:no_api_voice"}))
        self.assertEqual(self.service.requests, [])

    def test_the_test_line_is_spoken_for_the_on_screen_character(self):
        self.server.bindings.set_interface_voice("birch", gsv_api={**api_helpers.VOICE, "ref_audio_path": "/b.wav"})
        self.assertEqual(self.request("POST", "/voice/test", {})[1]["ok"], True)
        body = [sent for method, _, sent, _ in self.service.requests if method == "POST"][0]
        self.assertEqual((body["text"], body["ref_audio_path"]), ("你好。", "/b.wav"))

    def test_there_is_no_reference_to_read(self):
        self.assertEqual(self.request("GET", "/voice/reference?character=aster&id=zh"), (409, {"error": "local_engine"}))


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
                                         engine=lambda relay: OpenAiSpeechEngine(relay, self.server.bindings.openai_voice))

    def test_get_lists_the_service_s_voices(self):
        self.server.bindings.set_interface_voice("aster", openai_speech=openai_helpers.VOICE)
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1],
                         {"tuning": EMPTY, "language": "zh", "service": {"profiles": [], "reason": None}, "gsv_api": None,
                          "openai_speech": openai_helpers.VOICE, "openai_voices": ["af_heart", "zf_xiaoxiao"]})
        self.assertEqual(self.service.requests, [("GET", "/v1/audio/voices", None, "Bearer openai-token")])

    def test_without_a_voice_the_list_comes_from_her_interface_s_address_and_saved_token(self):
        self.server.speech = None
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["openai_voices"], [])
        self.server.tts_urls = {"tts_openai": self.url}
        self.server.tts_credentials = {"tts_openai": SimpleNamespace(get=lambda: "saved-token")}
        self.assertEqual(self.request("GET", "/characters/aster/voice")[1]["openai_voices"], ["af_heart", "zf_xiaoxiao"])
        self.assertEqual(self.service.requests, [("GET", "/v1/audio/voices", None, "Bearer saved-token")])

    def test_a_voice_without_a_model_is_not_saved_and_says_why(self):
        for model in ("", "  "):
            with self.subTest(model=model):
                body = {"tuning": FULL, "openai_speech": {"model": model, "voice": "af_heart"}}
                self.assertEqual(self.request("PUT", "/characters/aster/voice", body),
                                 (400, {"error": "invalid_payload", "field": "openai_speech",
                                        "detail": "请填写模型名称：语音服务需要它才能发声"}))
        self.assertFalse((self.state_dir / "character-bindings.json").exists())
        self.assertFalse((self.state_dir / "voice-tuning.json").exists())

    def test_preview_speaks_her_voice_and_leaves_the_tuning_out(self):
        self.server.bindings.set_interface_voice("aster", openai_speech=openai_helpers.VOICE)
        reply = self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": FULL})[1]
        self.assertEqual((reply["ok"], reply["sample_rate"]), (True, 48000), reply)
        self.assertEqual(self.service.requests, [("POST", "/v1/audio/speech", {
            "model": "kokoro", "input": "早", "voice": "zf_xiaoxiao", "response_format": "pcm", "stream": True},
            "Bearer openai-token")])

    def test_a_character_without_her_voice_is_not_previewed(self):
        self.server.bindings.set_interface_voice("aster", openai_speech={"model": "kokoro", "voice": ""})
        self.assertEqual(self.request("POST", "/voice/preview", {"character": "aster", "text": "早", "tuning": EMPTY}),
                         (200, {**dict.fromkeys(PREVIEW), "ok": False, "reason": "unsupported:no_openai_voice"}))
        self.assertEqual(self.service.requests, [])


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
