"""POST /voice/packs: entry checks, the upload to the TTS service, its NDJSON progress and result, and the binding."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from character.binding import Bindings  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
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


class FailureTest(PackRouteCase):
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

    def test_a_refusal_detail_masks_a_credential_and_keeps_plain_words(self):
        for detail, shown in (("invalid token sk-proj-abcdefghijklmnopqrstuvwxyz0123 for voice_b2",
                               "invalid token [已遮蔽:密钥] for voice_b2"),
                              ("voice.json lacks zh (port 9880, 3 retries)", "voice.json lacks zh (port 9880, 3 retries)")):
            with self.subTest(shown=shown):
                self.tts.reply = (422, {"error": "pack_rejected", "detail": detail})
                status, _, lines = self.request({"path": str(pack(self.dir)), "character": "birch"})
                self.assertEqual((status, lines[-1]),
                                 (200, {"event": "result", "ok": False, "error": "pack_rejected", "detail": shown}))


if __name__ == "__main__":
    unittest.main()
