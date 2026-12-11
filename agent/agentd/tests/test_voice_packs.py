"""POST /voice/packs: entry checks, the upload to the TTS service, its NDJSON progress and result, and the binding."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import socket
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from character.binding import Bindings  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from voice import packs  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import VoiceTuning  # noqa: E402
import support  # noqa: E402
from support import serve_in_thread  # noqa: E402
import test_server as helpers  # noqa: E402


class FakeTTS(ThreadingHTTPServer):
    def __init__(self):
        self.reply = (200, {"voice_id": "voice_b2", "version": "20261130.1", "languages": {"zh": {"profiles": [""]}},
                            "bytes": 0})
        self.requests = []  # (method, path, headers, body bytes)
        super().__init__(("127.0.0.1", 0), _TTSHandler)


class _TTSHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def answer(self, status, body):
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self.server.requests.append(("GET", self.path, dict(self.headers), b""))
        self.answer(200 if self.path == "/tts/health" else 404, {"status": "running", "registry": {}})

    def do_PUT(self):
        left, body = int(self.headers["Content-Length"]), bytearray()
        while left:
            chunk = self.rfile.read(min(left, 1 << 16))
            body += chunk
            left -= len(chunk)
        self.server.requests.append(("PUT", self.path, dict(self.headers), bytes(body)))
        self.answer(*self.server.reply)


def pack(directory, voice=None, first="voice.json", name="voice_b2-20261130.1.endfield-voice", filler=3 << 20):
    """A pack file at directory/name: voice.json (or a member named first) and a zh/s1.ckpt of filler bytes."""
    voice = {"schema": "endfield-voice-pack/v1", "voice_id": "voice_b2", "version": "20261130.1",
             "languages": {"zh": {}, "ja": {}}} if voice is None else voice
    path = Path(directory) / name
    with tarfile.open(path, "w", format=tarfile.USTAR_FORMAT) as tar:
        for member, raw in ((first, json.dumps(voice).encode()), ("zh/s1.ckpt", os.urandom(filler))):
            info = tarfile.TarInfo(member)
            info.size = len(raw)
            tar.addfile(info, io.BytesIO(raw))
    return path


def closed_port():
    with socket.socket() as closed:
        closed.bind(("127.0.0.1", 0))
        return closed.getsockname()[1]


class PackRouteCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_dir = Path(tmp.name) / "state"
        self.state_dir.mkdir()
        self.dir = Path(tmp.name)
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

    def request(self, body):
        """(status, content type, the JSON reply or the NDJSON lines)."""
        raw = json.dumps(body).encode()
        head = (f"POST /voice/packs HTTP/1.1\r\nHost: 127.0.0.1:9\r\nConnection: close\r\n"
                f"Authorization: Bearer {support.UI}\r\nContent-Type: application/json\r\n"
                f"Content-Length: {len(raw)}\r\n\r\n").encode()
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(head + raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        status = int(headers.split()[1])
        kind = next(line.split(b":", 1)[1].strip().decode() for line in headers.split(b"\r\n")
                    if line.lower().startswith(b"content-type:"))
        if kind == "application/x-ndjson":
            return status, kind, [json.loads(line) for line in response.splitlines()]
        return status, kind, json.loads(response)

    def saved(self):
        return json.loads((self.state_dir / "character-bindings.json").read_text(encoding="utf-8"))


class UploadTest(PackRouteCase):
    def test_upload_sends_the_pack_reports_progress_and_binds_the_current_character(self):
        path = pack(self.dir)
        status, kind, lines = self.request({"path": str(path), "character": "birch"})
        self.assertEqual((status, kind), (200, "application/x-ndjson"))
        put = [r for r in self.tts.requests if r[0] == "PUT"]
        self.assertEqual(len(put), 1)
        _, url, headers, body = put[0]
        self.assertEqual(url, "/tts/voices/voice_b2")
        self.assertEqual(body, path.read_bytes())
        self.assertEqual(headers["Content-Length"], str(path.stat().st_size))
        self.assertEqual(headers["Authorization"], "Bearer tts-token")
        upload = [line["fraction"] for line in lines if line.get("stage") == "upload"]
        self.assertGreater(len(upload), 1)
        self.assertEqual(upload, sorted(upload))
        self.assertTrue(all(b - a >= 0.01 for a, b in zip([0.0] + upload, upload[:-1])))  # the last one: the end
        self.assertEqual(upload[-1], 1)
        self.assertEqual(lines[len(upload):], [
            {"event": "progress", "stage": "install", "fraction": 0},
            {"event": "progress", "stage": "install", "fraction": 1},
            {"event": "result", "ok": True, "voice_id": "voice_b2", "version": "20261130.1", "languages": ["ja", "zh"],
             "bound": {"voice_id": "voice_b2", "language": "zh"}}])
        self.assertEqual(self.saved(), {"revision": 1, "characters": {
            "birch": {"voice": {"voice_id": "voice_b2", "language": "zh"}}}})
        self.assertEqual(self.server.bindings.voice("birch"), ("voice_b2", "zh"))
        self.assertEqual(self.server.bindings.revision, 1)
        self.assertEqual((self.server.speech.character, self.server.speech.language), ("voice_b2", "zh"))
        self.assertTrue(self.server.character_voice_enabled)

    def test_another_character_is_bound_and_the_relay_keeps_its_voice(self):
        self.request({"path": str(pack(self.dir)), "character": "cedar"})
        self.assertEqual(self.server.bindings.voice("cedar"), ("voice_b2", "zh"))
        self.assertEqual((self.server.speech.character, self.server.speech.language), ("voice_b", "zh"))

    def test_language_is_the_bound_one_then_zh_then_the_first(self):
        self.server.bindings.set_voice("birch", "voice_b", "ja")
        cases = (("birch", {"zh": {}, "ja": {}}, "ja"),  # the bound language
                 ("birch", {"zh": {}}, "zh"),  # ja is not in the pack
                 ("cedar", {"ja": {}, "zh": {}}, "zh"),  # no voice yet
                 ("aster", {"ja": {}}, "ja"))  # no zh in the pack
        for cid, languages, expected in cases:
            with self.subTest(cid=cid, languages=languages):
                voice = {"voice_id": "voice_b2", "version": "1", "languages": languages}
                lines = self.request({"path": str(pack(self.dir, voice)), "character": cid})[2]
                self.assertEqual(lines[-1]["bound"], {"voice_id": "voice_b2", "language": expected})
                self.assertEqual(self.server.bindings.voice(cid), ("voice_b2", expected))
        self.assertEqual(self.saved()["revision"], 5)
        self.assertEqual(packs.language(["ja"], None), "ja")

    def test_a_stopped_tts_is_started_before_the_upload(self):
        relay = self.server.speech
        live, relay.port = relay.port, closed_port()

        class Ensurer:
            asked = 0

            def request(self):
                self.asked += 1

            def wait_ready(self, timeout):
                relay.port = live
                return True
        relay.ensurer = ensurer = Ensurer()
        lines = self.request({"path": str(pack(self.dir)), "character": "birch"})[2]
        self.assertTrue(lines[-1]["ok"])
        self.assertEqual(ensurer.asked, 1)

    def test_with_no_voice_on_screen_her_first_pack_goes_to_the_service_at_its_address(self):
        from voice.voice_provider import NoVoice
        self.server.speech = None  # cedar's package has no voice, so no relay was built
        self.server.character, self.server.character_voice_enabled = "cedar", False
        self.server.voice, self.server.voice_kind = NoVoice("unsupported:no_voice"), "gsv_remote"
        self.server.tts_urls = {"tts": f"http://127.0.0.1:{self.tts.server_port}/tts"}
        self.server.tts_credentials = {"tts": SimpleNamespace(get=lambda: "saved-token")}
        followed = []
        self.server.rebuild_voice = followed.append
        lines = self.request({"path": str(pack(self.dir)), "character": "cedar"})[2]
        self.assertTrue(lines[-1]["ok"], lines)
        self.assertEqual({headers["Authorization"] for _, _, headers, _ in self.tts.requests}, {"Bearer saved-token"})
        self.assertEqual(self.server.bindings.voice("cedar"), ("voice_b2", "zh"))
        self.assertTrue(self.server.character_voice_enabled)
        self.assertEqual(followed, ["cedar"], "her voice is built at once")


class FailureTest(PackRouteCase):
    def test_service_errors_become_the_result_code(self):
        cases = ((409, {"error": "base_mismatch", "detail": "gsv-v5-pretrained/s2Gv5turbo.pth"}, "base_mismatch",
                  "gsv-v5-pretrained/s2Gv5turbo.pth"),
                 (507, {"error": "disk_full"}, "disk_full", None),
                 (401, {"error": "unauthorized"}, "http_401", None),
                 (500, {"detail": "boom"}, "http_500", None))
        for status, reply, code, detail in cases:
            with self.subTest(status=status):
                self.tts.reply = (status, reply)
                lines = self.request({"path": str(pack(self.dir)), "character": "birch"})[2]
                self.assertEqual(lines[-1], {"event": "result", "ok": False, "error": code, "detail": detail})
        self.assertFalse((self.state_dir / "character-bindings.json").exists())
        self.assertEqual((self.server.speech.character, self.server.speech.language), ("voice_b", "zh"))

    def test_unreachable_tts(self):
        self.server.speech = SpeechRelay(f"http://127.0.0.1:{closed_port()}", epoch=1, character="voice_b", language="zh")
        status, _, lines = self.request({"path": str(pack(self.dir)), "character": "birch"})
        self.assertEqual((status, lines), (200, [{"event": "result", "ok": False, "error": "unreachable",
                                                  "detail": None}]))
        self.assertFalse((self.state_dir / "character-bindings.json").exists())

    def test_the_local_engine_takes_no_pack(self):
        self.server.speech = SpeechRelay(None, epoch=1, character="voice_b", language="zh", engine=lambda relay: None)
        self.assertEqual(self.request({"path": str(pack(self.dir)), "character": "birch"}),
                         (409, "application/json", {"error": "local_engine"}))
        self.assertFalse((self.state_dir / "character-bindings.json").exists())

    def test_entry_errors_never_reach_the_tts(self):
        good = str(pack(self.dir))
        renamed = self.dir / "voice_b2.tar"
        renamed.write_bytes(Path(good).read_bytes())
        cases = (({"path": "voice_b2-20261130.1.endfield-voice", "character": "birch"}, 400, "invalid_payload"),
                 ({"path": str(renamed), "character": "birch"}, 400, "invalid_payload"),
                 ({"path": str(self.dir / "none.endfield-voice"), "character": "birch"}, 400, "invalid_payload"),
                 ({"path": good}, 400, "invalid_payload"),
                 ({"path": good, "character": "birch", "extra": 1}, 400, "invalid_payload"),
                 ({"path": str(pack(self.dir, first="readme.txt", name="a.endfield-voice")), "character": "birch"},
                  400, "invalid_pack"),
                 ({"path": str(pack(self.dir, {"voice_id": "Vb!", "version": "1", "languages": {"zh": {}}},
                                    name="b.endfield-voice")), "character": "birch"}, 400, "invalid_pack"),
                 ({"path": good, "character": "nobody"}, 404, "unknown_character"))
        for body, status, code in cases:
            with self.subTest(body=body):
                reply = self.request(body)
                self.assertEqual(reply[:2], (status, "application/json"))
                self.assertEqual(reply[2]["error"], code)
        self.server.speech = None
        self.assertEqual(self.request({"path": good, "character": "birch"})[::2], (503, {"error": "no_tts"}))
        self.assertEqual(self.tts.requests, [])


if __name__ == "__main__":
    unittest.main()
