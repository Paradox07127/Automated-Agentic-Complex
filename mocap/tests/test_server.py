"""Unit tests for the mocap HTTP service (mocap/server.py)."""
import contextlib
import gc
import json
import os
from pathlib import Path
import signal
import socket
import struct
import sys
import tempfile
import threading
import time
import tracemalloc
import types
import unittest
from unittest import mock
import urllib.error
import urllib.request
import weakref
from http.server import ThreadingHTTPServer

import numpy as np
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'mocap/tests'))

from mocap import server  # noqa: E402
from mocap.face_mapper import FaceModel, HeadRoiFaceTracker  # noqa: E402
from mock_service import MockBackend  # noqa: E402

FRAME = struct.pack('<5d', 0.04, 0, 0, 1, 1) + b'\xff\xd8\xff\xe0fake-jpeg'


class MocapServerTests(unittest.TestCase):
    def setUp(self):
        self.token = 'test-mocap-token'
        self.enterContext(mock.patch.object(server, 'InstantHmrBackend', MockBackend))
        self.enterContext(mock.patch.object(server, '_decode', bytes))
        self.backend = MockBackend()
        self.srv = server.Server(('127.0.0.1', 0), server.make_handler(self.backend, self.token))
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

    def _serve_main(self, *argv, then=lambda: None):
        """Runs main, calling then while it serves on self.port."""
        def serve(srv):
            threading.Thread(target=ThreadingHTTPServer.serve_forever, args=(srv, 0.02), daemon=True).start()
            port, self.port = self.port, srv.server_address[1]
            try:
                then()
            finally:
                self.port = port
                srv.shutdown()

        class Started(server.Server):
            def __init__(srv, address, handler):
                super().__init__(('127.0.0.1', 0), handler)

            serve_forever = serve
        with mock.patch.object(server, 'Server', Started), mock.patch('builtins.print'):
            self.assertEqual(server.main(['--port', '0', *argv]), 0)

    def test_its_models_load_before_anything_is_asked_of_it(self):
        self.assertTrue(self.backend.loaded.wait(5))

    def test_it_starts_without_asking_the_dns_for_its_own_name(self):
        with mock.patch('socket.getfqdn', side_effect=AssertionError('asked the DNS')):
            server.Server(('127.0.0.1', 0), None).server_close()

    def test_service_started_with_a_token_file_checks_authorization(self):
        def requests():
            self.assertEqual(self._req('GET', '/v1/health', token='')[0], 401)
            self.assertEqual(self._req('GET', '/v1/health', token='wrong')[0], 401)
            self.assertEqual(self._req('GET', '/v1/health')[0], 200)
        with tempfile.TemporaryDirectory() as tmp:
            token_file = Path(tmp) / 'token'
            token_file.write_text(self.token + '\n', encoding='utf-8')
            self._serve_main('--token-file', str(token_file), then=requests)

    def test_a_stop_signal_removes_the_upload_being_analyzed(self):
        servers, seen, done = [], [], threading.Event()
        self.addCleanup(done.set)

        class Started(server.Server):
            def __init__(srv, address, handler):
                super().__init__(('127.0.0.1', 0), handler)
                servers.append(srv)

        def analyze(backend, video_path, **kwargs):
            seen.append(Path(video_path))
            signal.raise_signal(signal.SIGTERM)
            done.wait(10)
            raise ValueError('stopped')

        def post():
            while not servers:
                time.sleep(0.01)
            self.port = servers[0].server_address[1]
            self._req('POST', '/v1/analyze?ext=.mp4', body=b'fake-mp4-payload', token='')
        client, gave_up = threading.Thread(target=post, daemon=True), []

        def stop():  # a service that ignores the signal, so the test fails instead of hanging
            gave_up.append(True)
            servers[0].shutdown()
        give_up = threading.Timer(5, stop)
        previous = signal.signal(signal.SIGTERM, lambda signum, frame: None)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tempfile, 'tempdir', tmp), \
                mock.patch.object(server, 'Server', Started), mock.patch.object(MockBackend, 'analyze', analyze), \
                mock.patch('builtins.print'):
            client.start()
            give_up.start()
            self.assertEqual(server.main(['--port', '0']), 0)
            give_up.cancel()
            self.assertEqual(gave_up, [])
            self.assertEqual(len(seen), 1)
            self.assertEqual(seen[0].parents[2], Path(tmp))
            self.assertEqual(os.listdir(tmp), [])
            done.set()
            client.join(10)

    def test_a_request_from_a_web_page_is_refused(self):
        page = {'Origin': 'https://example.com'}
        self.assertEqual(self._req('GET', '/v1/health', headers=page)[0], 403)
        self.assertEqual(self._req('POST', '/v1/analyze', body=b'video', headers=page)[0], 403)
        self.assertEqual(self._refused(origin='https://example.com'), 403)
        self.assertEqual(self._req('GET', '/v1/health', headers={'Origin': 'null'})[0], 403)
        for host in ('example.com', f'rebound.example:{self.port}', '192.168.1.2'):
            with self.subTest(host=host):
                self.assertEqual(self._req('GET', '/v1/health', headers={'Host': host})[0], 403)
                self.assertEqual(self._req('POST', '/v1/analyze', body=b'video', headers={'Host': host})[0], 403)
        for host in (f'127.0.0.1:{self.port}', f'localhost:{self.port}', f'[::1]:{self.port}', '127.0.0.1'):
            with self.subTest(host=host):
                self.assertEqual(self._req('GET', '/v1/health', headers={'Host': host})[0], 200)
        self.assertEqual(self._req('POST', '/v1/analyze', body=b'video')[0], 200)
        with self._stream() as ws:
            ws.send(FRAME)
            self.assertEqual(json.loads(ws.recv(timeout=5)), {'region': [0.0, 0.0, 1.0, 1.0]})
            self.assertTrue(json.loads(ws.recv(timeout=5))['ok'])

    def test_an_upload_goes_to_a_file_as_it_comes(self):
        """Several at once would fill the memory."""
        body, largest, analyze = b'v' * (8 << 20), [], MockBackend.analyze

        def seen(backend, video_path, **options):
            largest.append(tracemalloc.get_traced_memory()[1])
            self.assertEqual(video_path.stat().st_size, len(body))
            return analyze(backend, video_path, **options)
        tracemalloc.start()
        self.addCleanup(tracemalloc.stop)
        with mock.patch.object(MockBackend, 'analyze', seen):
            self.assertEqual(self._req('POST', '/v1/analyze', body=body)[0], 200)
        self.assertLess(largest[0], len(body) / 2)

    def test_a_refused_request_closes_the_connection_so_its_body_is_never_read_as_a_request(self):
        inner = f'GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {self.token}\r\n\r\n'.encode()
        refused = {
            403: 'POST /v1/analyze HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://example.com\r\n',
            401: 'POST /v1/analyze HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong\r\n',
            404: f'POST /v1/other HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {self.token}\r\n',
        }
        for status, head in refused.items():
            with self.subTest(status=status), socket.create_connection(('127.0.0.1', self.port), timeout=2) as sock:
                sock.sendall(f'{head}Content-Length: {len(inner)}\r\n\r\n'.encode() + inner)
                answer = b''
                with contextlib.suppress(TimeoutError):  # a connection left open never ends the read
                    while chunk := sock.recv(65536):
                        answer += chunk
                self.assertTrue(answer.startswith(f'HTTP/1.1 {status} '.encode()), answer)
                self.assertIn(b'Connection: close', answer)
                self.assertEqual(answer.count(b'HTTP/1.1 '), 1, answer)

    def _stream(self, token=None, **kwargs):
        return connect(f'ws://127.0.0.1:{self.port}/v1/stream', compression=None, proxy=None, close_timeout=2,
                       additional_headers={'Authorization': f'Bearer {self.token if token is None else token}'}, **kwargs)

    def _refused(self, **kwargs):
        with self.assertRaises(InvalidStatus) as refused:
            self._stream(**kwargs)
        return refused.exception.response.status_code

    def test_a_stream_checks_the_token_before_it_opens(self):
        self.assertEqual(self._refused(token='wrong'), 401)

    def test_each_stream_starts_over_and_answers_with_the_options_last_sent(self):
        for _ in range(2):
            with self._stream() as ws:
                ws.send(FRAME)
                self.assertIn('region', json.loads(ws.recv(timeout=5)))
                doc = json.loads(ws.recv(timeout=5))
                self.assertEqual((doc['ok'], doc['new_person'], len(doc['joints3d'])), (True, True, 70))
                self.assertIn('gaze_x', doc['face_semantic'])
                ws.send('{"face": false}')
                ws.send(FRAME)
                self.assertIn('region', json.loads(ws.recv(timeout=5)))
                self.assertEqual(json.loads(ws.recv(timeout=5))['face_semantic'], {})

    def test_pictures_are_worked_on_together_and_poses_keep_their_order(self):
        for step in ('fit', 'pose'):
            going, work = threading.Event(), getattr(MockBackend, step)

            def slow(*args, **kwargs):
                going.wait(5)
                return work(*args, **kwargs)
            ahead = 1 if step == 'fit' else 2  # pictures asked for while the first is held up there
            with self.subTest(step=step), mock.patch.object(MockBackend, step, slow), self._stream() as ws:
                for _ in range(ahead):
                    ws.send(FRAME)
                    self.assertIn('region', json.loads(ws.recv(timeout=5)))  # no pose is ready
                ws.send(FRAME)
                with self.assertRaises(TimeoutError):  # each step has one: another picture would only grow old
                    ws.recv(timeout=0.2)
                going.set()
                answers = [json.loads(ws.recv(timeout=5)) for _ in range(ahead + 2)]
            poses = [a for a in answers if 'joints3d' in a]
            self.assertEqual([a['new_person'] for a in poses], [True] + [False] * ahead)
            self.assertEqual(set(poses[0]['timing_ms']), {'decode', 'find', 'fit', 'pose', 'wait'})

    def test_a_step_that_fails_ends_the_stream_after_the_poses_before_it(self):
        for step in ('find', 'fit', 'pose'):
            work, calls = getattr(MockBackend, step), []

            def failing(*args, **kwargs):
                calls.append(step)
                if len(calls) == 2:
                    raise ValueError('broken')
                return work(*args, **kwargs)
            with self.subTest(step=step), mock.patch.object(MockBackend, step, failing), self._stream() as ws:
                ws.send(FRAME)
                answers = [json.loads(ws.recv(timeout=5))]
                ws.send(FRAME)
                with contextlib.suppress(ConnectionClosed):
                    while True:
                        answers.append(json.loads(ws.recv(timeout=5)))
            self.assertEqual(sum('joints3d' in a for a in answers), 1)
            self.assertEqual(answers[-1], {'status': 400, 'error': 'broken'})


    def test_a_pose_that_waits_for_the_next_picture_is_sent_at_the_end(self):
        """With the time its own steps took, and before what ended the stream."""
        find, work = MockBackend.find, MockBackend.pose

        def pose(backend, stream, frame):
            held, stream['held'] = stream.get('held'), frame
            return work(backend, stream, held) if held else []
        for end in ('picture', 'message'):
            def slow_first(backend, stream, picture, **more):
                if picture == b'bad':
                    raise ValueError('broken')
                time.sleep(0.05 if stream['step'] < 0 else 0)
                return find(backend, stream, picture, **more)
            with self.subTest(end=end), mock.patch.multiple(MockBackend, pose=pose, find=slow_first), self._stream() as ws:
                ws.send(FRAME)
                ws.send(FRAME)
                ws.send(FRAME[:server.HEAD.size] + b'bad' if end == 'picture' else b'broken')
                answers = [a for a in self._answers(ws) if 'region' not in a]
            self.assertEqual([a.get('new_person') for a in answers], [True, False] + [None] * (end == 'picture'))
            self.assertGreater(answers[0]['timing_ms']['find'], 40)
            self.assertLess(answers[1]['timing_ms']['find'], 40)

    def test_no_pose_follows_one_that_failed(self):
        """It would be sent as that of the picture that failed."""
        def pose(backend, stream, frame):
            waiting = stream.setdefault('waiting', [])
            waiting += [frame] if frame else []
            answers = []
            while len(waiting) > bool(frame):
                told = waiting.pop(0)
                if told['step'] == 0:
                    raise ValueError('broken')
                answers.append({'detected_person': True, 'step': told['step']})
            return answers
        with mock.patch.object(MockBackend, 'pose', pose), self._stream() as ws:
            ws.send(FRAME)
            ws.send(FRAME)
            answers = [a for a in self._answers(ws) if 'region' not in a]
        self.assertEqual(answers, [{'status': 400, 'error': 'broken'}])

    def _answers(self, ws):
        """What comes until the stream closes."""
        answers = []
        with contextlib.suppress(ConnectionClosed):
            while True:
                answers.append(json.loads(ws.recv(timeout=5)))
        return answers

    def test_a_broken_message_ends_the_stream_after_the_poses_before_it(self):
        pose = MockBackend.pose

        def slow(*args):
            time.sleep(0.1)
            return pose(*args)
        with mock.patch.object(MockBackend, 'pose', slow), self._stream() as ws:
            ws.send(FRAME)
            ws.send(FRAME)
            ws.send(b'broken')
            answers = self._answers(ws)
        self.assertEqual(['joints3d' in a for a in answers].count(True), 2)
        self.assertEqual(ws.close_code, 1007)

    def test_nothing_follows_an_error(self):
        failed, send = threading.Event(), server.ServerConnection.send

        def sent(ws, message):
            send(ws, message)
            if 'error' in message:
                failed.set()
                time.sleep(0.2)  # between the error and the end of the stream
        find = MockBackend.find

        def late(backend, stream, *args, **kwargs):
            frame = find(backend, stream, *args, **kwargs)
            if frame['step'] == 1:
                failed.wait(5)
            return frame
        with mock.patch.object(server.ServerConnection, 'send', sent), mock.patch.object(MockBackend, 'find', late), \
                mock.patch.object(MockBackend, 'pose', side_effect=ValueError('broken')), self._stream() as ws:
            ws.send(FRAME)
            ws.send(FRAME)
            answers = self._answers(ws)
        self.assertEqual(['error' in a for a in answers], [False, True])

    def test_models_may_load_until_the_first_pose(self):
        pose, fit = MockBackend.pose, MockBackend.fit

        def nobody_at_first(backend, stream, frame):
            return [answer | ({'detected_person': False} if frame['step'] == 0 else {}) for answer in pose(backend, stream, frame)]

        def slow(backend, stream, frame, **options):
            time.sleep(0.2 if frame['step'] == 1 else 0)
            return fit(backend, stream, frame, **options)
        with mock.patch.object(server, 'FRAME_TIMEOUT_S', 0.05), mock.patch.object(MockBackend, 'pose', nobody_at_first), \
                mock.patch.object(MockBackend, 'fit', slow), self._stream() as ws:
            for _ in range(3):
                ws.send(FRAME)
                self.assertIn('region', json.loads(ws.recv(timeout=5)))
                self.assertIn('joints3d', json.loads(ws.recv(timeout=5)))

    def test_a_pose_comes_within_one_wait_of_its_region(self):
        """agentd waits a little longer than that for it."""
        def slow(work):
            def run(backend, stream, frame, **options):
                time.sleep(0.6 if frame['step'] == 1 else 0)
                return work(backend, stream, frame, **options)
            return run
        with mock.patch.object(server, 'FRAME_TIMEOUT_S', 0.9), mock.patch.object(MockBackend, 'fit', slow(MockBackend.fit)), \
                mock.patch.object(MockBackend, 'pose', slow(MockBackend.pose)), self._stream() as ws:
            ws.send(FRAME)
            ws.recv(timeout=5), ws.recv(timeout=5)
            ws.send(FRAME)
            self.assertEqual(self._answers(ws)[-1], {'status': 504, 'error': 'timeout'})
        with mock.patch.object(server, 'FRAME_TIMEOUT_S', 0.3), mock.patch.object(MockBackend, 'pose', slow(MockBackend.pose)), \
                self._stream() as ws:
            ws.send(FRAME)
            ws.send(FRAME)  # it came before the first pose was out
            self.assertEqual(self._answers(ws)[-1], {'status': 504, 'error': 'timeout'})

    def test_a_stopped_stream_works_on_no_more_pictures_and_every_step_counts_as_busy(self):
        for held in ('find', 'fit', 'pose'):
            begun, going, calls = threading.Event(), threading.Event(), []

            def watched(step, work):
                def run(*args, **kwargs):
                    calls.append(step)
                    if step == held:
                        begun.set()
                        going.wait(5)
                    return work(*args, **kwargs)
                return run
            steps = {step: watched(step, getattr(MockBackend, step)) for step in ('find', 'fit', 'pose')}
            with self.subTest(held=held), mock.patch.multiple(MockBackend, **steps):
                with self._stream() as ws:
                    ws.send(FRAME)
                    ws.send(FRAME)
                    self.assertTrue(begun.wait(5))
                    self.assertTrue(json.loads(self._req('GET', '/v1/health')[2])['busy'])
                    if held != 'find':
                        while calls.count('find') < 2:
                            time.sleep(0.01)
                before = list(calls)
                going.set()
                while json.loads(self._req('GET', '/v1/health')[2])['busy']:
                    time.sleep(0.01)
                time.sleep(0.1)
                self.assertEqual(calls, before)


class FaceTests(unittest.TestCase):
    def test_a_picture_without_a_face_gives_no_face_and_the_next_one_starts_from_none(self):
        model = mock.Mock(ready=True)
        tracker, picture = HeadRoiFaceTracker(model), np.zeros((300, 300, 3), np.uint8)
        blink = types.SimpleNamespace(category_name='eyeBlinkLeft', score=1.0)
        seen, nobody = types.SimpleNamespace(face_blendshapes=[[blink]]), types.SimpleNamespace(face_blendshapes=[])
        model.detect.side_effect = [seen, nobody, seen]
        first, lost, again = [tracker.step_bgr(picture) for _ in range(3)]
        self.assertGreater(first['blink_l'], 0.5)
        self.assertEqual((lost, again), (None, first))

    def test_a_smaller_picture_after_a_head_at_the_edge_is_read_whole(self):
        model = mock.Mock(ready=True)
        model.detect.return_value = types.SimpleNamespace(face_blendshapes=[])
        tracker = HeadRoiFaceTracker(model)
        tracker.step_bgr(np.zeros((1000, 1000, 3), np.uint8), (500, 400, 1000, 1000))
        tracker.step_bgr(np.zeros((300, 400, 3), np.uint8))
        self.assertEqual(model.detect.call_args.args[0].shape, (300, 400, 3))

    def test_a_face_model_is_told_as_there_while_it_loads_and_no_longer_once_it_cannot(self):
        told = []

        class Vision(types.ModuleType):
            def __getattr__(self, name):
                told.append(model.ready)
                raise RuntimeError('broken')
        with tempfile.NamedTemporaryFile() as task, mock.patch('builtins.print'), \
                mock.patch.dict(sys.modules, {'mediapipe': types.ModuleType('mediapipe'), 'mediapipe.tasks': Vision('mediapipe.tasks')}):
            model = FaceModel(Path(task.name))
            model.load()
            self.assertIsNone(HeadRoiFaceTracker(model).step_bgr(np.zeros((300, 300, 3), np.uint8)))
        self.assertEqual((told[0], model.ready), (True, False))


class WorkerTests(unittest.TestCase):
    def test_a_failed_job_lets_go_of_the_video_it_was_given(self):
        class Video:
            pass

        def attempt():
            video = Video()
            seen = weakref.ref(video)

            def run(held=video):
                raise ValueError('bad_video')
            self.assertEqual(worker.run(run, 5), (400, {'error': 'bad_video'}))
            return seen
        worker = server.Worker()
        seen = attempt()
        gc.collect()
        self.assertIsNone(seen())

    def test_a_job_given_up_lets_go_of_its_picture_while_another_still_runs(self):
        going, worker, picture = threading.Event(), server.Worker(), np.zeros(1)
        self.addCleanup(going.set)
        self.assertEqual(worker.run(going.wait, 0.01)[0], 504)
        seen = weakref.ref(picture)
        self.assertEqual(worker.run(lambda held=picture: held, 0.01)[0], 504)
        del picture
        self.assertIsNone(seen())


class DecodeVideoTests(unittest.TestCase):
    @staticmethod
    def _decode(fps, times):
        """The source frame index each decoded frame shows, for a clip that says it has `fps` and shows its frames at `times`."""
        from mocap import backend_instant
        cap = mock.Mock()
        cap.isOpened.return_value = True
        cap.get.side_effect = lambda prop: fps if prop == 'fps' else 1000 * times[cap.read.call_count - 1]
        cap.read.side_effect = [(True, np.full((4, 4, 3), i, np.uint8)) for i in range(len(times))] + [(False, None)]
        cv2 = types.SimpleNamespace(VideoCapture=mock.Mock(return_value=cap), CAP_PROP_FPS='fps', CAP_PROP_POS_MSEC='msec')
        with mock.patch.dict(sys.modules, {'cv2': cv2}):
            return [int(bgr[0, 0, 0]) for bgr in backend_instant._decode_video_frames('clip.mp4', 15.0)]

    def test_a_slower_source_is_resampled_to_the_target_fps(self):
        shown = self._decode(24.0, np.arange(48) / 24)
        self.assertEqual(len(shown) / 30, 2.0)
        self.assertEqual((shown[0], shown[-1]), (0, 47))

    def test_each_frame_shows_for_as_long_as_the_file_says(self):
        shown = self._decode(10.0, [0.0, 0.5, 0.6, 1.0])
        self.assertEqual([shown.count(i) for i in range(4)], [15, 3, 12, 3])

    def test_times_rounded_to_the_millisecond_neither_drop_nor_repeat_a_frame(self):
        self.assertEqual(self._decode(30.0, [round(i / 30, 3) for i in range(30)]), list(range(30)))

    def test_one_frame_that_shows_for_long_is_refused_before_anything_works_on_it(self):
        with self.assertRaisesRegex(ValueError, 'video_too_short'):
            self._decode(0.01, [0.0])

    def test_frames_without_times_follow_one_another_at_the_rate_of_the_file(self):
        self.assertEqual(self._decode(15.0, [0.0] * 4), [0, 0, 1, 1, 2, 2, 3, 3])


class NoWeightsTests(unittest.TestCase):
    def test_a_service_without_weights_reports_them_missing(self):
        with tempfile.TemporaryDirectory() as empty:
            backend = server.InstantHmrBackend(weights_dir=Path(empty))
        srv = server.Server(('127.0.0.1', 0), server.make_handler(backend, None))
        self.addCleanup(srv.server_close)
        threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
        self.addCleanup(srv.shutdown)
        with urllib.request.urlopen(f'http://127.0.0.1:{srv.server_address[1]}/v1/health', timeout=10) as resp:
            doc = json.load(resp)
        self.assertEqual((doc['ok'], doc['reason']), (False, 'weights_missing'))


if __name__ == '__main__':
    unittest.main()
