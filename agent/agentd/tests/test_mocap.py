"""Tests for the agentd mocap domain package and live HTTP roundtrip against mocap/server.py mock backend."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

AGENTD = Path(__file__).resolve().parents[1]
REPO = AGENTD.parents[1]
if str(AGENTD) not in sys.path:
    sys.path.insert(0, str(AGENTD))
if str(AGENTD / "tests") not in sys.path:
    sys.path.insert(0, str(AGENTD / "tests"))

import support  # noqa: E402
from api.handler import Handler  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra import plugins  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from mocap.media import extract_video_url_from_html, validate_video_url  # noqa: E402
from mocap.service import MocapService, ServiceError, check_capture_body  # noqa: E402
from mocap.settings import MocapSettings  # noqa: E402
from test_motion_tool import motion_fixture  # noqa: E402

CHARACTERS_PY = REPO / "characters/Tests/Python"
sys.path.append(str(REPO / "characters"))
sys.path.append(str(CHARACTERS_PY))
from agentic_complex_build import keys_v2  # noqa: E402
from agentic_complex_build.mocap_retarget import MocapRetarget  # noqa: E402
from test_import_generated import twisted_rig  # noqa: E402


def _req(server, method, path, body=None):
    payload = json.dumps(body).encode("utf-8") if body is not None else b""
    raw = (
        f"{method} {path} HTTP/1.1\r\nHost: localhost:48810\r\nAuthorization: Bearer {server.ui_token}\r\n"
        f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n\r\n"
    ).encode("utf-8") + payload
    handler = Handler.__new__(Handler)
    handler.server = server
    handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
    handler.handle_one_request()
    head, resp_body = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
    return int(head.split()[1]), resp_body


class MocapRoutesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.pkg = root / "pkg"
        motion_fixture(self.pkg, rig=twisted_rig())
        self.state = root / "state"
        self.state.mkdir()

        self.token = "mocap-secret"
        tok_file = root / "mocap.token"
        tok_file.write_text(self.token + "\n", encoding="utf-8")
        self.proc = subprocess.Popen(
            [
                sys.executable,
                str(REPO / "mocap/server.py"),
                "--backend", "mock",
                "--port", "0",
                "--token-file", str(tok_file),
            ],
            cwd=str(REPO),
            env={**os.environ, "PYTHONPATH": str(REPO)},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        line = self.proc.stdout.readline()
        m = re.search(r"http://127\.0\.0\.1:(\d+)", line)
        if not m:
            err = self.proc.stderr.read()
            self.proc.kill()
            raise RuntimeError(f"mocap server failed to start: {line!r} {err!r}")
        self.mport = int(m.group(1))

        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        self.server = server
        self.secrets = MemorySecrets()
        self.settings = MocapSettings(self.state, self.secrets)
        server.mocap = MocapService(
            self.settings,
            lambda: self.pkg,
            root / "cache",
            service_url=f"http://127.0.0.1:{self.mport}",
            retarget=MocapRetarget,
        )

    def tearDown(self):
        self.server.server_close()
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        if self.proc.stdout:
            self.proc.stdout.close()
        if self.proc.stderr:
            self.proc.stderr.close()
        self.tmp.cleanup()

    def test_plugin_off_blocks_mocap_routes(self):
        with patch.dict(plugins.resolved, motion_capture=False):
            code, raw = _req(self.server, "GET", "/mocap/settings")
            self.assertEqual((code, json.loads(raw)), (409, {"error": "plugin_off", "plugin": "motion_capture"}))

    def test_settings_health_capture_and_clip_fetch(self):
        with patch.dict(plugins.resolved, motion_capture=True):
            code, raw = _req(self.server, "PUT", "/mocap/settings", {
                "engine": "instant",
                "anime_style": True,
                "include_hands": True,
                "include_face": True,
                "token": self.token,
            })
            self.assertEqual(code, 200)
            cfg = json.loads(raw)
            self.assertEqual(cfg["engine"], "instant")
            self.assertTrue(cfg["token_set"])

            hcode, hraw = _req(self.server, "GET", "/mocap/health")
            self.assertEqual(hcode, 200)
            health = json.loads(hraw)
            self.assertTrue(health["ok"])
            self.assertEqual(health["service_backend"], "mock")

            video = Path(self.tmp.name) / "sample.mp4"
            video.write_bytes(b"\x00\x00\x00\x18ftypmp42test-video")
            ccode, craw = _req(self.server, "POST", "/mocap/capture", {
                "video_path": str(video),
                "engine": "auto",
                "include_hands": True,
                "include_face": True,
                "anime_style": True,
                "max_seconds": 1.0,
            })
            self.assertEqual(ccode, 200, craw)
            clip = json.loads(craw)["clip"]
            self.assertRegex(clip["id"], r"^mc-[0-9a-f]{16}$")
            self.assertTrue(clip["has_face"])
            self.assertGreater(clip["face_frames"], 0)
            self.assertLessEqual(clip["quality"]["finger_lateral_max_deg"], 5.0)
            self.assertEqual(clip["quality"]["self_collision_frames"], 0)

            for part, key in (("meta", "meta_sha256"), ("keys", "keys_sha256")):
                pcode, praw = _req(self.server, "GET", f"/mocap/clips/{clip['id']}/{part}")
                self.assertEqual(pcode, 200)
                self.assertEqual(hashlib.sha256(praw).hexdigest(), clip[key])
                if part == "keys":
                    self.assertTrue(praw.startswith(keys_v2.MAGIC1))

            fcode, fraw = _req(self.server, "GET", f"/mocap/clips/{clip['id']}/face")
            self.assertEqual(fcode, 200)
            fdoc = json.loads(fraw)
            self.assertEqual(fdoc["schema"], "endfield-mocap-face/v1")
            self.assertEqual(len(fdoc["frames"]), clip["frames"])

            bcode, _ = _req(self.server, "POST", "/mocap/capture", {"video_path": "/nonexistent/file.mp4"})
            self.assertEqual(bcode, 400)

    def test_video_url_validation_html_extract_and_route(self):
        self.assertIsNotNone(check_capture_body({"video_path": "/a.mp4", "video_url": "https://example.com/a.mp4"}))
        self.assertIsNone(check_capture_body({"video_url": "https://example.com/a.mp4"}))
        for bad in ("ftp://example.com/a.mp4", "http://127.0.0.1/a.mp4", "http://localhost/a.mp4", "http://169.254.169.254/a.mp4"):
            with self.subTest(bad=bad):
                with self.assertRaises(ServiceError):
                    validate_video_url(bad)
        with patch("mocap.media.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]):
            self.assertEqual(validate_video_url("https://example.com/dance.mp4"), "https://example.com/dance.mp4")
        html_doc = '<html><head><meta property="og:video" content="/stream/clip.mp4"></head></html>'
        self.assertEqual(extract_video_url_from_html(html_doc, "https://example.com/watch"), "https://example.com/stream/clip.mp4")
        with patch.dict(plugins.resolved, motion_capture=True):
            _req(self.server, "PUT", "/mocap/settings", {"token": self.token})
            with patch("mocap.media.fetch_video_url", return_value=(b"\x00\x00\x00\x18ftypmp42web-video", ".mp4")):
                code, raw = _req(self.server, "POST", "/mocap/capture", {"video_url": "https://example.com/watch"})
                self.assertEqual(code, 200, raw)
                self.assertRegex(json.loads(raw)["clip"]["id"], r"^mc-[0-9a-f]{16}$")

    def test_live_frame_and_stop_roundtrip(self):
        with patch.dict(plugins.resolved, motion_capture=True):
            _req(self.server, "PUT", "/mocap/settings", {"token": self.token, "include_hands": True, "include_face": True})
            b64 = base64.b64encode(b"\xff\xd8\xff\xe0fake-jpeg-frame").decode("ascii")
            code, raw = _req(self.server, "POST", "/mocap/live/frame", {
                "jpeg_b64": b64,
                "stream_id": "screen-1",
                "engine": "auto",
                "include_hands": True,
                "include_face": True,
                "anime_style": True,
                "dt": 0.04,
            })
            self.assertEqual(code, 200, raw)
            doc = json.loads(raw)
            self.assertTrue(doc["ok"])
            self.assertTrue(doc["detected_face"])
            self.assertTrue(doc["pose"]["active"])
            self.assertGreater(len(doc["pose"]["bones"]), 15)
            self.assertIsInstance(doc["pose"]["face"], list)

            scode, sraw = _req(self.server, "POST", "/mocap/live/stop", {"stream_id": "screen-1"})
            self.assertEqual(scode, 200, sraw)
            self.assertEqual(json.loads(sraw), {"ok": True, "pose": {"active": False}})


if __name__ == "__main__":
    unittest.main()
