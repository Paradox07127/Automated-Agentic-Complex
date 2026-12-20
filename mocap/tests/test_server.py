"""Unit tests for mocap HTTP service (mocap/server.py & backend_mock.py)."""
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock
import urllib.error
import urllib.request
import weakref
from http.server import ThreadingHTTPServer

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap import server  # noqa: E402
from mocap.face_mapper import HeadRoiFaceTracker  # noqa: E402
from mocap.server import BackendRouter, Worker, make_handler  # noqa: E402


class MocapServerTests(unittest.TestCase):
    def setUp(self):
        self.token = 'test-mocap-token'
        self.router = BackendRouter(mode='mock')
        self.worker = Worker(self.router)
        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), make_handler(self.worker, self.token))
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()

    def _req(self, method, path, body=None, headers=None, token=None):
        hdrs = dict(headers or {})
        tok = self.token if token is None else token
        if tok:
            hdrs['Authorization'] = f'Bearer {tok}'
        req = urllib.request.Request(f'http://127.0.0.1:{self.port}{path}', data=body, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as err:
            return err.code, dict(err.headers), err.read()

    def test_auth_required_and_health(self):
        code, _, _ = self._req('GET', '/v1/health', token='wrong')
        self.assertEqual(code, 401)
        self.assertEqual(self._req('POST', '/v1/analyze', body=b'video', token='')[0], 401)
        code, _, raw = self._req('GET', '/v1/health')
        self.assertEqual(code, 200)
        doc = json.loads(raw.decode('utf-8'))
        self.assertTrue(doc['ok'])
        self.assertEqual(doc['backend'], 'mock')
        self.assertEqual(doc['schema'], 'endfield-mocap-sequence/v1')

    def _serve_main(self, *argv):
        handlers = []

        class Started(ThreadingHTTPServer):
            def __init__(srv, address, handler):
                handlers.append(handler)
                super().__init__(('127.0.0.1', 0), handler)

            def serve_forever(srv, poll_interval=0.5):
                raise KeyboardInterrupt
        with mock.patch.object(server, 'ThreadingHTTPServer', Started), mock.patch('builtins.print'):
            self.assertEqual(server.main(['--backend', 'mock', '--port', '0', *argv]), 0)
        srv = ThreadingHTTPServer(('127.0.0.1', 0), handlers[0])
        threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.port = srv.server_address[1]

    def test_service_started_without_a_token_file_takes_requests_without_authorization(self):
        self._serve_main()
        self.assertEqual(self._req('GET', '/v1/health', token='')[0], 200)
        self.assertEqual(self._req('POST', '/v1/analyze', body=b'video', token='')[0], 200)

    def test_service_started_with_a_token_file_checks_authorization(self):
        with tempfile.TemporaryDirectory() as tmp:
            token_file = Path(tmp) / 'token'
            token_file.write_text(self.token + '\n', encoding='utf-8')
            self._serve_main('--token-file', str(token_file))
        self.assertEqual(self._req('GET', '/v1/health', token='')[0], 401)
        self.assertEqual(self._req('GET', '/v1/health', token='wrong')[0], 401)
        self.assertEqual(self._req('GET', '/v1/health')[0], 200)

    def test_analyze_honours_the_query_flags(self):
        code, hdrs, raw = self._req(
            'POST',
            '/v1/analyze?engine=auto&hands=1&face=1&max_seconds=1.0&ext=.mp4',
            body=b'fake-mp4-payload',
            headers={'Content-Type': 'application/octet-stream'},
        )
        self.assertEqual(code, 200, raw)
        self.assertEqual(hdrs.get('X-Mocap-Engine'), 'mock')
        with np.load(io.BytesIO(raw), allow_pickle=False) as npz:
            self.assertEqual(str(npz['format'].item()), 'soma77')
            self.assertEqual(int(npz['fps'].item()), 30)
            self.assertEqual(npz['joints3d'].shape[1:], (77, 3))
            self.assertEqual(npz['hands_left'].shape[1:], (21, 3))
            face = json.loads(npz['face_controls_json'].tobytes().decode('utf-8'))
            # The face rows carry the semantic channels alone; the retarget maps them onto the character's controls.
            self.assertTrue(all(set(row) == {'t', 'detected', 'semantic'} for row in face['frames']), face['frames'][0])

        code2, _, raw2 = self._req('POST', '/v1/analyze?hands=0&face=0&max_seconds=0.5', body=b'fake-video')
        self.assertEqual(code2, 200, raw2)
        with np.load(io.BytesIO(raw2), allow_pickle=False) as npz2:
            self.assertNotIn('hands_left', npz2)
            self.assertNotIn('face_controls_json', npz2)

    def test_an_upload_that_fails_to_write_leaves_no_temporary_file(self):
        real = tempfile.NamedTemporaryFile

        def full_disk(*args, **kwargs):
            stream = real(*args, **kwargs)
            stream.write = mock.Mock(side_effect=OSError(28, 'No space left on device'))
            return stream
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tempfile, 'tempdir', tmp), \
                mock.patch.object(tempfile, 'NamedTemporaryFile', full_disk):
            code, _, raw = self._req('POST', '/v1/analyze?ext=.mp4', body=b'fake-mp4-payload')
            self.assertEqual(code, 500, raw)
            self.assertEqual(os.listdir(tmp), [])

    def test_rejects_nonfinite_frame_intervals(self):
        for dt in ('nan', 'inf'):
            with self.subTest(dt=dt):
                code, _, _ = self._req('POST', f'/v1/frame?dt={dt}', body=b'\xff\xd8fake-jpeg')
                self.assertEqual(code, 400)

    def test_a_frame_that_timed_out_while_waiting_never_runs(self):
        gate, started, ran = threading.Event(), threading.Semaphore(0), []
        self.addCleanup(gate.set)
        mock_backend = self.router.backends['mock']
        real_step = mock_backend.step_frame

        def slow_step(img, *, stream_id, **kwargs):
            ran.append(stream_id)
            started.release()
            gate.wait(5)
            return real_step(img, stream_id=stream_id, **kwargs)
        mock_backend.step_frame = slow_step
        frame = b'\xff\xd8fake-jpeg'
        with mock.patch.object(server, 'FRAME_TIMEOUT_S', 0.3):
            first = threading.Thread(target=self._req, args=('POST', '/v1/frame?stream=first', frame))
            first.start()
            self.assertTrue(started.acquire(timeout=5))
            self.assertEqual(self._req('POST', '/v1/frame?stream=second', body=frame)[0], 504)
            gate.set()
            first.join(10)
            for _ in range(250):
                if self.worker.inflight == 0:
                    break
                time.sleep(0.02)
            self.assertEqual(self.worker.inflight, 0)
            self.assertEqual(self._req('POST', '/v1/frame?stream=third', body=frame)[0], 200)
        self.assertEqual(ran, ['first', 'third'])

    def test_live_frame_and_stream_reset(self):
        # Reset must run on the same worker as inference, even if its thread is renamed.
        calls = []
        backend = self.router.backends['mock']

        def record(method):
            def run(*args, **kwargs):
                calls.append(threading.current_thread())
                return method(*args, **kwargs)
            return run
        backend.step_frame = record(backend.step_frame)
        backend.reset_stream = record(backend.reset_stream)
        code, _, raw = self._req(
            'POST',
            '/v1/frame?engine=auto&hands=1&face=1&stream=tab1&dt=0.04',
            body=b'\xff\xd8\xff\xe0fake-jpeg',
            headers={'Content-Type': 'application/octet-stream'},
        )
        self.assertEqual(code, 200, raw)
        doc = json.loads(raw.decode('utf-8'))
        self.assertTrue(doc['ok'])
        self.assertEqual(doc['engine'], 'mock')
        self.assertEqual(doc['format'], 'soma77')
        self.assertEqual(len(doc['joints3d']), 77)
        self.assertEqual(len(doc['hands_left']), 21)
        self.assertIn('gaze_x', doc['face_semantic'])

        rcode, _, rraw = self._req(
            'POST',
            '/v1/stream/reset',
            body=json.dumps({'stream_id': 'tab1'}).encode('utf-8'),
            headers={'Content-Type': 'application/json'},
        )
        self.assertEqual(rcode, 200)
        self.assertTrue(json.loads(rraw.decode('utf-8'))['ok'])
        inference, reset = calls
        self.assertIs(inference, reset)
        self.assertEqual(self.worker.inflight, 0)

    def test_an_auto_frame_streams_when_the_clip_default_cannot(self):
        mock_backend = self.router.backends['mock']
        self.router.backends = {'gemx_fah': types.SimpleNamespace(name='gemx_fah'), 'mock': mock_backend}
        self.router.default_backend = 'gemx_fah'
        code, _, raw = self._req('POST', '/v1/frame?engine=auto', body=b'\xff\xd8fake-jpeg')
        self.assertEqual(code, 200, raw)
        self.assertEqual(json.loads(raw.decode('utf-8'))['engine'], 'mock')
        self.assertEqual(self._req('POST', '/v1/frame?engine=gemx_fah', body=b'\xff\xd8fake-jpeg')[0], 400)

    def test_an_idle_worker_keeps_no_finished_upload(self):
        class Upload:
            pass
        upload = Upload()
        kept = weakref.ref(upload)
        self.assertTrue(self.worker.reserve())
        job = self.worker.submit(lambda raw=upload: raw is not None)
        self.assertTrue(job.done.wait(5))
        del upload, job
        for _ in range(250):
            if kept() is None:
                break
            time.sleep(0.02)
        self.assertIsNone(kept())


class DecodeVideoTests(unittest.TestCase):
    def test_a_read_that_raises_still_releases_the_capture(self):
        from mocap import backend_instant
        cap = mock.Mock()
        cap.isOpened.return_value = True
        cap.get.return_value = 30.0
        cap.read.side_effect = RuntimeError('decoder failed')
        cv2 = types.SimpleNamespace(VideoCapture=mock.Mock(return_value=cap), CAP_PROP_FPS=5)
        with mock.patch.dict(sys.modules, {'cv2': cv2}), self.assertRaises(RuntimeError):
            list(backend_instant._decode_video_frames('clip.mp4'))
        cap.release.assert_called_once_with()

    def test_frames_are_decoded_one_at_a_time(self):
        from mocap import backend_instant
        cap = mock.Mock()
        cap.isOpened.return_value = True
        cap.get.return_value = 30.0
        cap.read.return_value = (True, np.zeros((8, 8, 3), np.uint8))
        cv2 = types.SimpleNamespace(VideoCapture=mock.Mock(return_value=cap), CAP_PROP_FPS=5)
        with mock.patch.dict(sys.modules, {'cv2': cv2}):
            frames = backend_instant._decode_video_frames('clip.mp4', max_seconds=1.0)
            next(frames)
            self.assertEqual(cap.read.call_count, 1)
            frames.close()
        cap.release.assert_called_once_with()


class FaceTrackerTests(unittest.TestCase):
    def test_a_missing_mediapipe_or_a_bad_task_file_is_reported_on_first_use(self):
        with tempfile.TemporaryDirectory() as tmp:
            task = Path(tmp) / 'face_landmarker.task'
            task.write_bytes(b'not a model')
            frame = np.zeros((8, 8, 3), np.uint8)
            with mock.patch.dict(sys.modules, {'mediapipe': None}), mock.patch('sys.stderr', io.StringIO()) as err:
                tracker = HeadRoiFaceTracker(task)
                self.assertEqual(err.getvalue(), '')
                self.assertEqual(set(tracker.step_bgr(frame)), {'t', 'detected', 'semantic'})
            self.assertFalse(tracker.ready)
            self.assertIn('no face tracking', err.getvalue())
            create = mock.Mock(side_effect=RuntimeError('bad task file'))
            vision = types.SimpleNamespace(FaceLandmarkerOptions=lambda **kw: kw, FaceLandmarker=types.SimpleNamespace(create_from_options=create))
            tasks_python = types.SimpleNamespace(BaseOptions=lambda **kw: kw, vision=vision)
            fake = {'cv2': types.ModuleType('cv2'), 'mediapipe': types.ModuleType('mediapipe'),
                    'mediapipe.tasks': types.SimpleNamespace(python=tasks_python), 'mediapipe.tasks.python': tasks_python,
                    'mediapipe.tasks.python.vision': vision}
            with mock.patch.dict(sys.modules, fake), mock.patch('sys.stderr', io.StringIO()) as err:
                tracker = HeadRoiFaceTracker(task)
                create.assert_not_called()
                self.assertFalse(tracker.step_bgr(frame)['detected'])
                tracker.step_bgr(frame)
            create.assert_called_once()
            self.assertFalse(tracker.ready)
            self.assertIn('bad task file', err.getvalue())

    def test_a_live_stream_builds_no_face_tracker_until_a_frame_asks_for_face(self):
        from mocap.backend_instant import InstantHmrBackend
        with tempfile.TemporaryDirectory() as empty:
            be = InstantHmrBackend(weights_dir=empty)
        be._pose_filter_cls = lambda kind: None
        self.assertIsNone(be._get_stream('tab1', 0.0)['face'])


class BackendConstructionTests(unittest.TestCase):
    def test_instant_backend_loads_no_model_before_its_first_use(self):
        from mocap.backend_instant import InstantHmrBackend
        with tempfile.TemporaryDirectory() as tmp:
            for name in ('instanthmr-medium-fit1.onnx', 'mhr-body.onnx', 'yolox_tiny.onnx'):
                (Path(tmp) / name).write_bytes(b'')
            with mock.patch.dict(sys.modules, {'cv2': None, 'onnxruntime': None}):
                be = InstantHmrBackend(weights_dir=tmp)
        self.assertTrue(be.weights_ready)
        self.assertFalse(be._loaded)

    def test_gemx_is_ready_with_the_body_inputs_it_opens_and_without_fah(self):
        from mocap.backend_gemx_fah import GemxFahBackend
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'gemx').mkdir()
            (root / 'gemx/motion_native77_e774_s292175.ckpt').write_bytes(b'')
            for rel in ('fah/fah/model.pt', 'fah/fah/config.json', 'sam-3d-body-dinov3/model_config.yaml'):
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_bytes(b'')
            self.assertFalse(GemxFahBackend(weights_dir=root).weights_ready)
            (root / 'gemx/body_s240000.ckpt').write_bytes(b'')
            self.assertFalse(GemxFahBackend(weights_dir=root).weights_ready)
            (root / 'gemx/yolox_humanart.onnx').write_bytes(b'')
            (root / 'soma').mkdir()
            shutil.rmtree(root / 'fah')
            gx = GemxFahBackend(weights_dir=root)
            self.assertTrue(gx.weights_ready)
            self.assertFalse(gx.hands_ready)


class NoWeightsTests(unittest.TestCase):
    def test_auto_without_weights_reports_them_missing_and_never_serves_mock_motion(self):
        with tempfile.TemporaryDirectory() as empty:
            router = BackendRouter(mode='auto', weights_dir=empty, aux_weights_dir=empty, instanthmr_dir=empty,
                                   gemx_repo=empty, fah_repo=empty, device='cpu')
        self.assertNotIn('mock', router.backends)
        doc = router.health()
        self.assertFalse(doc['ok'])
        self.assertEqual(doc['reason'], 'weights_missing')


if __name__ == '__main__':
    unittest.main()
