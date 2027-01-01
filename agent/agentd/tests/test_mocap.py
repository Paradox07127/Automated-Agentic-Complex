"""Tests for the agentd mocap domain package and live HTTP roundtrip against mocap/server.py with a mock backend."""
from collections import deque
import contextlib
import json
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

from websockets.exceptions import ConnectionClosed
from websockets.protocol import State
from websockets.sync.client import connect

AGENTD = Path(__file__).resolve().parents[1]
REPO = AGENTD.parents[1]

import support  # noqa: E402
from components.service import LISTENING  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra import plugins  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from infra.service_http import call  # noqa: E402
from mocap.service import ANALYZE_TIMEOUT, LIVE_TIMEOUT, MocapService, ServiceError  # noqa: E402
from mocap.settings import MocapSettings  # noqa: E402
from motion.performer import Performer  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402

CHARACTERS_PY = REPO / "characters/Tests/Python"
sys.path.append(str(REPO / "characters"))
sys.path.append(str(CHARACTERS_PY))
from agentic_complex_build import keys_v2  # noqa: E402
from agentic_complex_build.mocap_retarget import MocapRetarget  # noqa: E402
from test_mocap_retarget import mocap_package, seed_secondary  # noqa: E402

FRAME = struct.pack("<5d", 0.04, 0, 0, 1, 1) + b"\xff\xd8\xff\xe0fake-jpeg"  # as mocap/server.py takes it


def her_motions(state, package):
    """The Performer whose motions a captured one joins; it makes none of its own."""
    return Performer(MotionSettings(state, MemorySecrets()), lambda *args: None, package, Path(state) / "rig-cache",
                     offer=lambda spec: (True, None))


class MocapRoutesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.pkg = mocap_package(root / "pkg")
        seed_secondary(self.pkg, root / "fits")
        self.state = root / "state"
        self.state.mkdir()

        self.token = "mocap-secret"
        tok_file = root / "mocap.token"
        tok_file.write_text(self.token + "\n", encoding="utf-8")
        self.proc = subprocess.Popen(
            [
                sys.executable, "-IB",
                str(REPO / "mocap/tests/mock_service.py"),
                "--port", "0",
                "--token-file", str(tok_file),
            ],
            cwd=str(REPO),
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        self.addCleanup(self.stop_mocap)
        line = self.proc.stdout.readline()
        listening = LISTENING.match(line)
        self.assertIsNotNone(listening, f"unrecognized mocap startup line: {line!r}")

        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        self.server = server
        self.addCleanup(server.server_close)
        self.secrets = MemorySecrets()
        self.settings = MocapSettings(self.state, self.secrets)
        server.motion = her_motions(self.state, lambda: self.pkg)
        server.mocap = MocapService(
            self.settings,
            lambda: self.pkg,
            server.motion,
            root / "fits",
            service_url=f"http://{listening[1]}",
            retarget=MocapRetarget,
            hold=lambda on: self.held.append(on),
        )
        self.held = []

    def stop_mocap(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.proc.stdout.close()

    def test_a_captured_motion_joins_her_motions_with_motion_generation_off(self):
        with patch.dict(plugins.resolved, motion_capture=True, motion_generation=False):
            code, raw = support.fetch(self.server, "PUT", "/mocap/settings", {"include_hands": False, "token": self.token})
            self.assertEqual((code, raw), (200, {"include_hands": False, "include_face": True, "token_set": True, "token_elsewhere": False}))
            self.assertEqual(MocapSettings(self.state, self.secrets).include_hands, False)

            hcode, hraw = support.fetch(self.server, "GET", "/mocap/health")
            self.assertEqual(hcode, 200)
            self.assertTrue(hraw["ok"])

            video = Path(self.tmp.name) / "Spin.mp4"
            video.write_bytes(b"\x00\x00\x00\x18ftypmp42test-video")
            ccode, craw = support.fetch(self.server, "POST", "/mocap/capture", {"video_path": str(video), "max_seconds": 1.0})
            self.assertEqual(ccode, 200, craw)
            motion = craw["motion"]
            pcode, files = support.fetch(self.server, "GET", f"/motions/{motion['id']}/files")
            self.assertEqual(pcode, 200)
            self.assertEqual(json.loads(Path(files["meta"]).read_bytes())["name"], motion["id"])
            self.assertTrue(Path(files["keys"]).read_bytes().startswith(keys_v2.MAGIC1))

            code, raw = support.fetch(self.server, "PUT", f"/motions/library/{motion['id']}", {"kept": True})
            self.assertEqual(code, 200, raw)
            _, raw = support.fetch(self.server, "GET", "/motions/library")
            row, = raw["motions"]
            self.assertEqual((row["id"], row["prompt"], row["source"], row["kept"]), (motion["id"], "Spin", "capture", True))
            self.assertEqual(self.server.motion.library_prompts(), [])  # the name of a file is no motion she knows in words

            bcode, _ = support.fetch(self.server, "POST", "/mocap/capture", {"video_path": "/nonexistent/file.mp4"})
            self.assertEqual(bcode, 400)

    def test_a_video_without_a_person_is_refused_by_that_name(self):
        self.settings.update({"token": self.token})
        video = Path(self.tmp.name) / "Empty.mp4"
        video.write_bytes(b"nobody")
        with patch.dict(plugins.resolved, motion_capture=True):
            code, raw = support.fetch(self.server, "POST", "/mocap/capture", {"video_path": str(video)})
        self.assertEqual((code, raw), (400, {"error": "no_person"}))

    def _serving(self):
        """agentd on a real port."""
        server = AgentdServer(("127.0.0.1", 0), "hook", support.UI)
        server.mocap = self.server.mocap
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def _live(self):
        """A socket of the live route."""
        server = self._serving()
        ws = connect(f"ws://127.0.0.1:{server.server_port}/mocap/live/stream", compression=None, proxy=None, close_timeout=2,
                     additional_headers={"Authorization": f"Bearer {server.ui_token}"})
        self.addCleanup(ws.close)
        return ws

    def _take(self, ws):
        return json.loads(ws.recv(timeout=10))

    def test_a_request_that_opens_no_socket_does_not_reach_the_service(self):
        server = self._serving()
        server.daemon_threads = False  # server_close waits for the request
        request = urllib.request.Request(f"http://127.0.0.1:{server.server_port}/mocap/live/stream",
                                         headers={"Authorization": f"Bearer {server.ui_token}"})
        with patch.dict(plugins.resolved, motion_capture=True), patch.object(server.mocap, "live_stream") as follow:
            with self.assertRaises(urllib.error.HTTPError) as refused:
                urllib.request.urlopen(request, timeout=10)
            refused.exception.close()
            server.shutdown()
            server.server_close()
        self.assertEqual(refused.exception.code, 426)
        follow.assert_not_called()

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
            ws.send(FRAME)
            self.assertEqual(self._take(ws), {"next": [0, 0, 1, 1]})
            fitting.set()
            self.assertEqual(self._take(ws), {"held": True}, "before the pose it is for")
            self._take(ws)
            doc = self._take(ws)
            self.assertEqual((doc["detected_person"], doc["detected_face"], doc["has_hands"]), (True, True, True))
            self.assertTrue(doc["pose"]["active"])
            self.assertGreater(len(doc["pose"]["bones"]), 15)
            self.assertIsInstance(doc["pose"]["face"], list)
            self.assertEqual(set(doc["timing_ms"]), {"decode", "find", "fit", "pose", "wait", "analyze", "retarget", "total"})
            self.settings.update({"include_hands": False, "include_face": False})  # a switch turned while she follows
            ws.send(FRAME)
            self.assertEqual(self._take(ws), {"next": [0, 0, 1, 1]})
            doc = self._take(ws)
            self.assertFalse(doc["has_hands"])
            self.assertNotIn("face", doc["pose"])
            self.assertEqual(self.held, [True])
            ws.close()
            support.until(self, lambda: self.held == [True, False])

    def _poses(self, *answers, ws=None):
        """(reason, the seconds waited after the last answer) of a live stream whose service answers so and then nothing."""
        answers, silent, reason = iter(answers), [], []

        def recv(timeout):
            answer = next(answers, None)
            if answer is None:
                silent.append(timeout)
                raise TimeoutError
            return json.dumps(answer() if callable(answer) else answer)
        ws = ws or SimpleNamespace(send=lambda message: None, close=lambda: None, state=State.OPEN)
        live = {"include_hands": False, "include_face": False}
        self.server.mocap._send_poses(ws, SimpleNamespace(recv=recv), deque([(0.0, live)] * 9), reason)
        return reason, sum(silent)

    def test_a_failed_last_fit_is_told_at_once(self):
        pose = {"detected_person": True, "detected_face": False, "new_person": True, "dt": 0.04}
        with patch.object(MocapRetarget, "step_live", side_effect=ValueError):
            self.assertEqual(self._poses({"region": [0, 0, 1, 1]}, pose), (["retarget_failed"], 1))

    def test_an_answer_no_service_gives_ends_the_stream_by_that_name(self):
        for answer in ({"region": [0, 0, 10 ** 400, 1]}, {"error": "broken"}):
            with self.subTest(answer):
                self.assertEqual(self._poses(answer)[0], ["invalid_response"])

    def test_a_token_no_header_can_carry_is_refused(self):
        for token in ("密钥", "a\nb"):
            self.assertEqual(self.settings.update({"token": token}), (400, {"error": "invalid_token"}))
        self.assertEqual(self.settings.update({"token": " key \n"})[0], 200)
        self.assertEqual((self.settings.token(), self.settings.update({"token": ""})[1]["token_set"]), ("key", False))

    def test_she_is_herself_again_soon_after_the_poses_stop_coming(self):
        now, seen, told = [100.0], [], []
        pose = {"detected_person": True, "detected_face": False, "new_person": True, "dt": 0.04}

        def recv(timeout):
            if not seen:
                seen.append(pose)
                return json.dumps(pose)
            now[0] += timeout
            seen.append(list(self.held))
            raise TimeoutError
        ws, reason = SimpleNamespace(send=lambda message: told.append(json.loads(message)), close=lambda: None, state=State.OPEN), []
        with patch.object(MocapRetarget, "step_live", return_value={"active": True}), \
                patch("mocap.service.time", SimpleNamespace(monotonic=lambda: now[0], perf_counter=lambda: 0.0)):
            self.server.mocap._send_poses(ws, SimpleNamespace(recv=recv), deque([(0.0, {})]), reason)
        self.assertEqual(reason, ["timeout"])
        self.assertEqual(seen[3], [True, False])
        self.assertEqual([m["held"] for m in told if "held" in m], [True, False], "the shell hears it too, without another picture")

    def test_a_first_fit_that_ends_after_the_stream_does_not_take_her(self):
        pose = {"detected_person": True, "detected_face": False, "new_person": True, "dt": 0.04}
        ws = SimpleNamespace(send=lambda message: None, close=lambda: None, state=State.OPEN)

        def late(*args, **kwargs):
            ws.state = State.CLOSED
            return {"active": True}
        with patch.object(MocapRetarget, "step_live", late):
            self._poses(pose, ws=ws)
        self.assertEqual(self.held, [])

    def test_an_old_stream_that_ends_late_leaves_her_to_the_new_one(self):
        pose = {"detected_person": True, "detected_face": False, "new_person": True, "dt": 0.04}
        gone = {"detected_person": False, "detected_face": False}

        def another():
            self._poses(pose)
            self.assertEqual(self.held, [True])
            return gone
        with patch.object(MocapRetarget, "step_live", return_value={"active": True}):
            self._poses(pose, gone, another)
        self.assertEqual(self.held, [True, False])

    def test_somebody_else_in_the_picture_takes_her_over_where_she_stands(self):
        """The renderer is told, or she would leap into the other pose; a person's own later poses do not say so."""
        told, places = [], []
        ws = SimpleNamespace(send=lambda message: told.append(json.loads(message)), close=lambda: None, state=State.OPEN)

        def step(retarget, frame, state, **live):
            places.append(state.at.tolist())
            state.at = state.at + 0.25
            return {"active": True}
        same = {"detected_person": True, "detected_face": False, "new_person": False, "dt": 0.04}
        with patch.object(MocapRetarget, "step_live", step):
            self._poses(same | {"new_person": True}, same, same | {"new_person": True}, same, ws=ws)
        self.assertEqual([doc["pose"].get("new_person", False) for doc in told if "pose" in doc], [True, False, True, False])
        self.assertEqual(places, [[0, 0], [0.25, 0.25], [0.5, 0.5], [0.75, 0.75]])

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
        url = mocap.service_url

        @contextlib.contextmanager
        def running():  # a cold start of the installed service
            up.wait()
            yield url, None
        mocap.installed = SimpleNamespace(payload=lambda: True, running=running, close=lambda: None)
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

    def test_the_service_may_load_its_models_until_the_first_pose(self):
        region, nobody = {"region": [0, 0, 1, 1]}, {"detected_person": False, "detected_face": False}
        somebody = nobody | {"detected_person": True, "new_person": True, "dt": 0.04}
        silence = [None] * int(ANALYZE_TIMEOUT - 1)
        answers, taken = [*silence, region, *silence, nobody, *silence, region, *silence, somebody, region], threading.Semaphore(0)
        waits = []  # after the last answer

        class Upstream(contextlib.nullcontext):
            def send(self, message):
                if isinstance(message, bytes):
                    taken.release()

            def recv(self, timeout):
                if not answers:
                    waits.append(timeout)
                answer = answers.pop(0) if answers else None
                if answer is None:
                    raise TimeoutError
                if "region" not in answer:
                    taken.acquire(timeout=5)
                return json.dumps(answer)
        mocap = self.server.mocap
        with patch.dict(plugins.resolved, motion_capture=True), patch.object(mocap.client, "stream", lambda *args: Upstream()), \
                patch.object(MocapRetarget, "step_live", return_value={"active": True}):
            ws = self._live()
            ws.send(FRAME)
            ws.send(FRAME)
            with contextlib.suppress(ConnectionClosed):
                while "error" not in self._take(ws):
                    pass
        self.assertEqual(sum(waits), LIVE_TIMEOUT)


class HealthTests(unittest.TestCase):
    def test_body_capture_stays_available_without_the_face_model(self):
        with tempfile.TemporaryDirectory() as root:
            service = MocapService(MocapSettings(Path(root), MemorySecrets()), None, None, root, service_url="http://camera")
            for ready in (False, True):
                with self.subTest(ready=ready), patch.object(service.client, "health", return_value={"ok": True, "face_ready": ready}):
                    health = service.health()
                    self.assertTrue(health["ok"])
                    self.assertIs(health.get("face_ready"), ready)


class LoopbackTests(unittest.TestCase):
    def test_a_service_that_goes_away_while_it_answers_is_unreachable(self):
        for said in (b"", b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n9\r\nhalf"):
            with self.subTest(said), socket.create_server(("127.0.0.1", 0)) as service:
                def answer():
                    connection, _ = service.accept()
                    with connection:
                        connection.recv(65536)
                        connection.sendall(said)
                threading.Thread(target=answer, daemon=True).start()
                with self.assertRaisesRegex(ServiceError, "unreachable"):
                    call(f"http://127.0.0.1:{service.getsockname()[1]}", None, 5, limit=99, too_large="big")
