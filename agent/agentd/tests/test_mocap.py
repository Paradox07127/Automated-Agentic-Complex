"""Tests for the agentd mocap domain package and live HTTP roundtrip against mocap/server.py mock backend."""
import contextlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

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
from mocap.service import MocapClient, MocapService, MocapStore, ServiceError  # noqa: E402
from mocap.settings import MocapSettings  # noqa: E402

CHARACTERS_PY = REPO / "characters/Tests/Python"
sys.path.append(str(REPO / "characters"))
sys.path.append(str(CHARACTERS_PY))
from agentic_complex_build import keys_v2  # noqa: E402
from agentic_complex_build.mocap_retarget import MocapRetarget  # noqa: E402
from test_mocap_retarget import mocap_package, seed_secondary  # noqa: E402

FRAME = struct.pack("<5d", 0.04, 0, 0, 1, 1) + b"\xff\xd8\xff\xe0fake-jpeg"  # as mocap/server.py takes it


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
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.pkg = mocap_package(root / "pkg")
        seed_secondary(self.pkg, root / "cache")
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
        self.addCleanup(self.stop_mocap)
        line = self.proc.stdout.readline()
        m = re.search(r"http://127\.0\.0\.1:(\d+)", line)
        if not m:
            err = self.proc.stderr.read()
            raise RuntimeError(f"mocap server failed to start: {line!r} {err!r}")
        self.mport = int(m.group(1))

        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        self.server = server
        self.addCleanup(server.server_close)
        self.secrets = MemorySecrets()
        self.settings = MocapSettings(self.state, self.secrets)
        server.mocap = MocapService(
            self.settings,
            lambda: self.pkg,
            root / "cache",
            service_url=f"http://127.0.0.1:{self.mport}",
            retarget=MocapRetarget,
        )

    def stop_mocap(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.proc.stdout.close()
        self.proc.stderr.close()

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
            self.assertTrue(clip["has_hands"])
            self.assertTrue(clip["has_face"])
            self.assertGreater(clip["face_frames"], 0)
            self.assertLessEqual(clip["quality"]["finger_lateral_max_deg"], 5.0)
            self.assertEqual(clip["quality"]["self_collision_frames"], 0)

            self.assertEqual(clip["package"], "fixture@1.0.0")
            for part in ("meta", "keys"):
                pcode, praw = _req(self.server, "GET", f"/mocap/clips/{clip['id']}/{part}")
                self.assertEqual(pcode, 200)
                if part == "keys":
                    self.assertTrue(praw.startswith(keys_v2.MAGIC1))

            fcode, fraw = _req(self.server, "GET", f"/mocap/clips/{clip['id']}/face")
            self.assertEqual(fcode, 200)
            fdoc = json.loads(fraw)
            self.assertEqual(fdoc["schema"], "endfield-mocap-face/v1")
            self.assertEqual(len(fdoc["frames"]), clip["frames"])

            bcode, _ = _req(self.server, "POST", "/mocap/capture", {"video_path": "/nonexistent/file.mp4"})
            self.assertEqual(bcode, 400)

    def _live(self):
        """A socket of the live route, agentd serving on a real port."""
        server = AgentdServer(("127.0.0.1", 0), "hook", support.UI)
        server.mocap = self.server.mocap
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        ws = connect(f"ws://127.0.0.1:{server.server_port}/mocap/live/stream", compression=None, proxy=None, close_timeout=2,
                     additional_headers={"Authorization": f"Bearer {server.ui_token}"})
        self.addCleanup(ws.close)
        return ws

    def _take(self, ws):
        return json.loads(ws.recv(timeout=10))

    def test_a_live_picture_asks_for_the_next_before_its_pose_is_fitted(self):
        fitting = threading.Event()
        step = MocapRetarget.step_live

        def held(*args, **kwargs):
            self.assertTrue(fitting.wait(10))
            return step(*args, **kwargs)
        self.settings.update({"token": self.token, "include_hands": True, "include_face": True})
        with patch.dict(plugins.resolved, motion_capture=True), patch.object(MocapRetarget, "step_live", held):
            ws = self._live()
            ws.send(FRAME)
            self.assertEqual(self._take(ws), {"next": [0, 0, 1, 1]})
            fitting.set()
            doc = self._take(ws)
            self.assertEqual((doc["detected_person"], doc["detected_face"], doc["has_hands"]), (True, True, True))
            self.assertTrue(doc["pose"]["active"])
            self.assertGreater(len(doc["pose"]["bones"]), 15)
            self.assertIsInstance(doc["pose"]["face"], list)
            self.assertEqual(set(doc["timing_ms"]), {"analyze", "retarget", "total"})
            ws.send('{"include_hands": false}')
            ws.send(FRAME)
            self.assertEqual(self._take(ws), {"next": [0, 0, 1, 1]})
            self.assertFalse(self._take(ws)["has_hands"])

    def test_a_live_stream_says_why_it_ended(self):
        with patch.dict(plugins.resolved, motion_capture=True):
            ws = self._live()  # no token saved: the service refuses it
            self.assertEqual(self._take(ws), {"error": "http_401"})
            self.settings.update({"token": self.token})
            ws = self._live()
            self.proc.kill()
            self.proc.wait(5)
            self.assertEqual(self._take(ws), {"error": "unreachable"})
            self.assertEqual(self._take(self._live()), {"error": "unreachable"})
            self.server.mocap.service_url = None
            self.assertEqual(self._take(self._live()), {"error": "no_service"})

    def test_a_picture_taken_before_the_stream_stopped_is_not_sent_once_the_service_is_up(self):
        up, ended, sent = threading.Event(), threading.Event(), []
        mocap = self.server.mocap
        mocap.ensurer = SimpleNamespace(request=lambda owner=None: None, wait_ready=up.wait)  # a cold start
        live = mocap.live_stream

        def watched(ws):
            try:
                return live(ws)
            finally:
                ended.set()

        class Upstream(contextlib.nullcontext):
            def send(self, message):
                sent.append(message)

            def recv(self, timeout):
                raise ConnectionClosed(None, None)
        with patch.dict(plugins.resolved, motion_capture=True), patch.object(mocap, "live_stream", watched), \
                patch.object(mocap.client, "stream", lambda *args: Upstream()):
            ws = self._live()
            ws.send(FRAME)
            ws.close()  # the user stops following while the service still starts
            up.set()
            self.assertTrue(ended.wait(10))
        self.assertEqual([m for m in sent if isinstance(m, bytes)], [])


class LoopbackTests(unittest.TestCase):
    def test_a_service_on_this_machine_is_never_reached_through_a_proxy_of_the_environment(self):
        proxied = support.environment_proxy(self)
        with socket.create_server(("127.0.0.1", 0)) as gone:
            port = gone.getsockname()[1]  # nothing listens there any more
        with self.assertRaises(ServiceError):
            MocapClient().analyze(f"http://127.0.0.1:{port}", None, b"video", timeout=1)
        self.assertFalse(proxied())


class CaptureCharacterTests(unittest.TestCase):

    def test_a_capture_that_ends_after_a_reset_keeps_no_clip(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "sample.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42test-video")
            made = {"frames": 30, "fps": 30, "hand_frames": 0}
            fit = lambda npz, clip_id, anime_style, include_hands: ({"length": 1.0}, b"keys", None, made)  # noqa: E731
            retarget = lambda package, cache_dir: type("Fit", (), {"rig_package": "a@1.0.0", "retarget_npz": staticmethod(fit)})()  # noqa: E731
            service = MocapService(MocapSettings(root, MemorySecrets()), lambda: SimpleNamespace(id="a", key=("a",)),
                                   root / "cache", service_url="http://127.0.0.1:1", retarget=retarget)
            with patch.object(service.client, "analyze", lambda *a, **k: (b"npz", {})):
                kept = service.capture_video(root / "sample.mp4")["id"]
            self.assertIsNotNone(service.store.get(kept))

            def analyze(*args, **kwargs):
                service.store.clear()  # the user resets everything while the video is analysed
                return b"npz", {}
            with patch.object(service.client, "analyze", analyze), self.assertRaises(ServiceError):
                service.capture_video(root / "sample.mp4")
            self.assertEqual(list((root / "cache" / "clips").iterdir()), [])

            read = Path.read_bytes

            def reset_while_read(path):
                service.store.clear()  # the user resets everything while the video file is read
                return read(path)
            with patch.object(service.client, "analyze", lambda *a, **k: (b"npz", {})):
                with patch.object(Path, "read_bytes", reset_while_read), self.assertRaises(ServiceError) as caught:
                    service.capture_video(root / "sample.mp4")
                self.assertEqual((caught.exception.reason, list((root / "cache" / "clips").iterdir())), ("reset", []))
                self.assertIsNotNone(service.store.get(service.capture_video(root / "sample.mp4")["id"]))


class MocapStoreTests(unittest.TestCase):
    def test_a_new_store_drops_the_clips_of_the_last_run(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "clips"
            MocapStore(root).put("mc-0000000000000000", b"{}", b"keys", generation=0)
            store = MocapStore(root)
            self.assertIsNone(store.get("mc-0000000000000000"))
            self.assertEqual(list(root.iterdir()), [])

    def test_clear_tries_a_held_clip_again_and_counts_what_it_could_not_delete(self):
        rmtree, held, fails = shutil.rmtree, [], 0

        def scanner(path, *args, **kwargs):  # another process holds the clips for the first few tries
            if len(held) < fails:
                held.append(path)
                return
            rmtree(path, *args, **kwargs)
        with tempfile.TemporaryDirectory() as directory, patch("mocap.service.CLEAR_WAIT", 0), \
                patch("mocap.service.shutil.rmtree", scanner):
            store = MocapStore(Path(directory) / "clips")
            for fails, left in ((2, 0), (99, 3)):
                held.clear()
                store.put("mc-0000000000000000", b"{}", b"keys", b"face", generation=store.generation)
                store.clear()
                self.assertEqual((store.left, store.get("mc-0000000000000000")), (left, None))
                self.assertEqual(len([path for path in store.root.rglob("*") if path.is_file()]), left)


if __name__ == "__main__":
    unittest.main()
