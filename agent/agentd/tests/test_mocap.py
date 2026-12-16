"""Tests for the agentd mocap domain package and live HTTP roundtrip against mocap/server.py mock backend."""
import base64
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from types import SimpleNamespace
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
from mocap.service import MocapService, MocapStore  # noqa: E402
from mocap.settings import MocapSettings  # noqa: E402

CHARACTERS_PY = REPO / "characters/Tests/Python"
sys.path.append(str(REPO / "characters"))
sys.path.append(str(CHARACTERS_PY))
from agentic_complex_build import keys_v2  # noqa: E402
from agentic_complex_build.mocap_retarget import MocapRetarget  # noqa: E402
from test_mocap_retarget import mocap_package, seed_secondary  # noqa: E402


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
            self.assertTrue(doc["has_hands"])
            code, off = _req(self.server, "POST", "/mocap/live/frame", {
                "jpeg_b64": b64, "stream_id": "screen-1", "include_hands": False,
            })
            self.assertEqual(code, 200, off)
            self.assertFalse(json.loads(off)["has_hands"])
            self.assertTrue(doc["pose"]["active"])
            self.assertGreater(len(doc["pose"]["bones"]), 15)
            self.assertIsInstance(doc["pose"]["face"], list)

            scode, sraw = _req(self.server, "POST", "/mocap/live/stop", {"stream_id": "screen-1"})
            self.assertEqual(scode, 200, sraw)
            self.assertEqual(json.loads(sraw), {"ok": True, "pose": {"active": False}})

    def test_stopping_during_inference_discards_the_late_pose(self):
        service = self.server.mocap

        def analyze(*args, **kwargs):
            service.stop_live(stream_id=kwargs["stream_id"])
            return {}

        with patch.dict(plugins.resolved, motion_capture=True), patch.object(service.client, "analyze_frame", analyze), \
                patch.object(service.client, "reset_stream"):
            code, raw = _req(self.server, "POST", "/mocap/live/frame", {
                "jpeg_b64": base64.b64encode(b"image").decode(), "stream_id": "screen-1"})
        self.assertEqual((code, json.loads(raw)), (409, {"error": "stream_ended"}))


class MocapHealthTests(unittest.TestCase):
    def test_a_service_without_weights_is_not_ready_and_says_why(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        client = SimpleNamespace(health=lambda url, token: {"ok": False, "reason": "weights_missing", "backend": "instant",
                                                            "weights_ready": False})
        service = MocapService(MocapSettings(Path(tmp.name), MemorySecrets()), lambda: None, Path(tmp.name),
                               service_url="http://127.0.0.1:1", client=client)
        health = service.health()
        self.assertEqual((health["ok"], health["reason"]), (False, "weights_missing"))

    def test_the_hand_model_readiness_reaches_the_settings_page(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for ready in (True, False):
            client = SimpleNamespace(health=lambda url, token: {"ok": True, "weights_ready": True, "hands_ready": ready})
            service = MocapService(MocapSettings(Path(tmp.name), MemorySecrets()), lambda: None, Path(tmp.name),
                                   service_url="http://127.0.0.1:1", client=client)
            self.assertIs(service.health()["hands_ready"], ready)


class CaptureCharacterTests(unittest.TestCase):
    def test_a_capture_is_retargeted_for_the_character_it_started_on(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "sample.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42test-video")
            current, retargeted = ["a"], []

            def analyze(*args, **kwargs):
                current[0] = "b"  # switched to another character before the reply
                return b"npz", {}

            def retarget(package, cache_dir):
                retargeted.append(package.id)
                fit = lambda npz, clip_id, anime_style, include_hands: ({"length": 1.0}, b"keys", None, {"frames": 30, "hand_frames": 0})  # noqa: E731
                return type("Fit", (), {"rig_package": package.id + "@1.0.0", "retarget_npz": staticmethod(fit)})()
            packages = {cid: SimpleNamespace(id=cid, key=(cid, "1.0.0", cid, None)) for cid in "ab"}
            service = MocapService(MocapSettings(root, MemorySecrets()), lambda: packages[current[0]], root / "cache",
                                   service_url="http://127.0.0.1:1", retarget=retarget,
                                   client=type("Client", (), {"analyze": staticmethod(analyze)})())
            service.capture_video(root / "sample.mp4")
            self.assertEqual(retargeted, ["a"])

    def test_only_the_current_packages_retarget_is_kept(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "sample.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42test-video")
            # The same character after an overlay change is another key.
            packages = [SimpleNamespace(id="a", key=("a", "1.0.0", "a", revision)) for revision in (None, 1, 1)]
            current, made = [0], []

            def retarget(package, cache_dir):
                made.append(package.key)
                fit = lambda npz, clip_id, anime_style, include_hands: ({"length": 1.0}, b"keys", None, {"frames": 30, "hand_frames": 0})  # noqa: E731
                return type("Fit", (), {"rig_package": "a@1.0.0", "retarget_npz": staticmethod(fit)})()
            service = MocapService(MocapSettings(root, MemorySecrets()), lambda: packages[current[0]], root / "cache",
                                   service_url="http://127.0.0.1:1", retarget=retarget,
                                   client=type("Client", (), {"analyze": staticmethod(lambda *a, **k: (b"npz", {}))})())
            for current[0] in range(3):
                service.capture_video(root / "sample.mp4")
            self.assertEqual(made, [packages[0].key, packages[1].key])
            self.assertEqual(list(service._retargets), [packages[1].key])


class MocapStoreTests(unittest.TestCase):
    def test_clips_are_files_and_the_oldest_goes_past_kept(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "clips"
            store = MocapStore(root, kept=2)
            ids = [f"mc-{n:016x}" for n in range(3)]
            for n, clip_id in enumerate(ids):
                store.put(clip_id, b"meta%d" % n, b"keys%d" % n, b"face%d" % n if n != 1 else None)
            self.assertIsNone(store.get(ids[0]))
            self.assertEqual(sorted(path.name for path in root.iterdir()), ids[1:])
            self.assertEqual(store.get(ids[1])[:3], (b"meta1", b"keys1", None))
            self.assertEqual(store.get(ids[2])[:3], (b"meta2", b"keys2", b"face2"))

    def test_a_new_store_drops_the_clips_of_the_last_run(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "clips"
            MocapStore(root).put("mc-0000000000000000", b"{}", b"keys")
            store = MocapStore(root)
            self.assertIsNone(store.get("mc-0000000000000000"))
            self.assertEqual(list(root.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
