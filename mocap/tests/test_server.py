"""Unit tests for mocap HTTP service (mocap/server.py & backend_mock.py)."""
import contextlib
import io
import json
import math
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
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
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap import server  # noqa: E402
from mocap.backend_mock import MockMocapBackend  # noqa: E402
from mocap.face_mapper import HeadRoiFaceTracker  # noqa: E402
from mocap.server import BackendRouter, Worker, make_handler  # noqa: E402

FRAME = struct.pack('<5d', 0.04, 0, 0, 1, 1) + b'\xff\xd8\xff\xe0fake-jpeg'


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
            self.assertEqual(server.main(['--backend', 'mock', '--port', '0', *argv]), 0)

    def test_service_started_without_a_token_file_takes_requests_without_authorization(self):
        def requests():
            self.assertEqual(self._req('GET', '/v1/health', token='')[0], 200)
            self.assertEqual(self._req('POST', '/v1/analyze', body=b'video', token='')[0], 200)
        self._serve_main(then=requests)

    def test_service_started_with_a_token_file_checks_authorization(self):
        def requests():
            self.assertEqual(self._req('GET', '/v1/health', token='')[0], 401)
            self.assertEqual(self._req('GET', '/v1/health', token='wrong')[0], 401)
            self.assertEqual(self._req('GET', '/v1/health')[0], 200)
        with tempfile.TemporaryDirectory() as tmp:
            token_file = Path(tmp) / 'token'
            token_file.write_text(self.token + '\n', encoding='utf-8')
            self._serve_main('--token-file', str(token_file), then=requests)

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

    def test_a_start_removes_the_uploads_no_running_service_keeps_and_no_other_file(self):
        seen, release, real = [], threading.Event(), MockMocapBackend.analyze
        self.addCleanup(release.set)

        def analyze(backend, video_path, **kwargs):
            seen.append(Path(video_path))
            release.wait(10)
            return real(backend, video_path, **kwargs)

        def upload_while_another_service_starts():
            client = threading.Thread(target=self._req, args=('POST', '/v1/analyze?ext=.mp4'),
                                      kwargs={'body': b'fake-mp4-payload', 'token': ''}, daemon=True)
            client.start()
            for _ in range(250):
                if seen:
                    break
                time.sleep(0.02)
            self.assertEqual(len(seen), 1)
            self._serve_main()
            self.assertTrue(seen[0].exists())
            release.set()
            client.join(10)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tempfile, 'tempdir', tmp), \
                mock.patch.object(MockMocapBackend, 'analyze', analyze):
            killed, lock = server._open_upload_folder(tmp)  # a run that was killed mid-analysis: no one holds its lock
            lock.close()
            Path(killed, f'{server.UPLOAD_PREFIX}a.mp4').write_bytes(b'video')
            day_ago = time.time() - 25 * 3600
            for name, when in ((f'{server.UPLOAD_PREFIX}old.mp4', day_ago), (f'{server.UPLOAD_PREFIX}new.mp4', time.time()),
                               ('abc.mp4', day_ago), ('upload.mov', time.time())):
                Path(tmp, name).write_bytes(b'video')
                os.utime(Path(tmp, name), (when, when))
            self._serve_main(then=upload_while_another_service_starts)
            self.assertEqual(sorted(os.listdir(tmp)), ['abc.mp4', f'{server.UPLOAD_PREFIX}new.mp4',
                                                       f'{server.UPLOAD_PREFIX}old.mp4', 'upload.mov'])

    @unittest.skipIf(os.name == 'nt', 'a link to a folder needs a privilege on Windows')
    def test_a_folder_swapped_for_a_link_loses_nothing_behind_the_link(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as theirs:
            for name in ('doc.txt', server.UPLOAD_MARK, server.UPLOAD_LOCK, server.UPLOAD_PREFIX + 'clip.mp4'):
                Path(theirs, name).write_bytes(b'theirs')
            kept = sorted(os.listdir(theirs))
            # At exit: this run's own folder was moved away and its name now links to someone's folder.
            folder, lock = server._open_upload_folder(root)
            os.rename(folder, folder + '.moved')
            os.symlink(theirs, folder)
            server._drop_own_uploads(folder, lock)
            self.assertEqual(sorted(os.listdir(theirs)), kept)
            # At a start: a left folder is swapped for the link after it was judged this run's.
            os.unlink(folder)
            shutil.rmtree(folder + '.moved')
            left, lock = server._open_upload_folder(root)
            lock.close()
            judged = server._abandoned

            def swap(handle):
                found = judged(handle)
                os.rename(left, left + '.moved')
                os.symlink(theirs, left)
                return found
            with mock.patch.object(server, '_abandoned', swap):
                server._drop_abandoned_uploads(root)
            self.assertEqual(sorted(os.listdir(theirs)), kept)
            self.assertTrue(os.path.islink(left))

    def test_a_start_removes_only_upload_folders_a_run_made_and_left(self):
        def tree(root):
            return {str(p.relative_to(root)): p.read_bytes() if p.is_file() else None for p in Path(root).rglob('*')}

        def made(root, *names, release=True):
            folder, lock = server._open_upload_folder(root)
            self.addCleanup(lock.close)
            for name in names:
                Path(folder, name).write_bytes(b'video')
            if release:
                lock.close()
            return Path(folder).name
        with tempfile.TemporaryDirectory() as root:
            two_days_ago = time.time() - 48 * 3600
            project = Path(root, f'{server.UPLOAD_PREFIX}project')  # a user's folder that happens to take the prefix
            project.mkdir()
            (project / 'notes.txt').write_text('mine', encoding='utf-8')
            (project / 'video.mp4').write_bytes(b'mine')
            os.utime(project, (two_days_ago, two_days_ago))
            unlocked = Path(root, f'{server.UPLOAD_PREFIX}x')  # holds a file named lock that no one holds
            unlocked.mkdir()
            (unlocked / server.UPLOAD_LOCK).touch()
            (unlocked / 'notes.txt').write_text('mine', encoding='utf-8')
            unmarked = Path(root, f'{server.UPLOAD_PREFIX}older')  # only names a run writes, but no mark
            unmarked.mkdir()
            (unmarked / server.UPLOAD_LOCK).touch()
            (unmarked / f'{server.UPLOAD_PREFIX}a.mp4').write_bytes(b'video')
            left = made(root, f'{server.UPLOAD_PREFIX}a.mp4', f'{server.UPLOAD_PREFIX}b.mov')
            held = made(root, f'{server.UPLOAD_PREFIX}a.mp4', release=False)
            extra = made(root, f'{server.UPLOAD_PREFIX}a.mp4', 'notes.txt')
            Path(root, made(root), server.UPLOAD_MARK).write_bytes(b'someone else\n')
            loose = Path(root, f'{server.UPLOAD_PREFIX}old.mp4')  # cannot be told from a user's file of that name
            loose.write_bytes(b'video')
            os.utime(loose, (two_days_ago, two_days_ago))
            before = tree(root)
            self.assertTrue(any(name.startswith(left + os.sep) for name in before))

            server._drop_abandoned_uploads(root)

            self.assertEqual(tree(root), {name: data for name, data in before.items()
                                          if name != left and not name.startswith(left + os.sep)})
            self.assertTrue(Path(root, held).is_dir() and Path(root, extra).is_dir() and project.is_dir())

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
                mock.patch.object(server, 'Server', Started), mock.patch.object(MockMocapBackend, 'analyze', analyze), \
                mock.patch('builtins.print'):
            client.start()
            give_up.start()
            self.assertEqual(server.main(['--backend', 'mock', '--port', '0']), 0)
            give_up.cancel()
            self.assertEqual(gave_up, [])
            self.assertEqual(len(seen), 1)
            self.assertTrue(seen[0].name.startswith(server.UPLOAD_PREFIX))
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
            self.assertTrue(json.loads(ws.recv(timeout=5))['ok'])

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

    def test_closing_a_stream_drops_its_state_while_both_slots_are_taken(self):
        backend = self.router.backends['mock']
        with self._stream() as ws:
            ws.send(FRAME)
            self.assertTrue(json.loads(ws.recv(timeout=5))['ok'])
            self.assertEqual(len(backend._streams), 1)
            self._idle()
            self.assertTrue(self.worker.reserve() and self.worker.reserve())
        for _ in range(250):
            if not backend._streams:
                break
            time.sleep(0.02)
        self.assertEqual(backend._streams, {})
        self.assertEqual(self.worker.inflight, 2)
        self.worker.release()
        self.worker.release()

    def test_a_handshake_the_websocket_library_cannot_read_is_answered_at_once_and_queues_no_reset(self):
        resets, backend = [], self.router.backends['mock']
        real_reset = backend.reset_stream
        backend.reset_stream = lambda stream_id: resets.append(stream_id) or real_reset(stream_id=stream_id)
        upgrade =(f'Host: 127.0.0.1:{self.port}\r\nAuthorization: Bearer {self.token}\r\nUpgrade: websocket\r\n'
                   'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n')
        for request in (f'GET /v1/stream HTTP/1.0\r\n{upgrade}\r\n', f'GET /v1/stream HTTP/1.1\r\n{upgrade}Content-Length: 0\r\n\r\n'):
            with self.subTest(request=request.split('\r\n')[0]), socket.create_connection(('127.0.0.1', self.port)) as sock:
                sock.settimeout(2)
                sock.sendall(request.encode('latin-1'))
                self.assertEqual(sock.recv(4096).split(b'\r\n')[0].split(b' ')[1], b'400')
        self.assertEqual(self._req('GET', '/v1/stream')[0], 426)
        with self._stream() as ws:  # jobs run in turn: a reset the bad handshakes queued would run before this frame
            ws.send(FRAME)
            self.assertTrue(json.loads(ws.recv(timeout=5))['ok'])
        for _ in range(250):
            if not backend._streams:
                break
            time.sleep(0.02)
        self.assertEqual(backend._streams, {})
        self.assertEqual(len(resets), 1)
        self._idle()

    def _stream(self, query='', token=None, **kwargs):
        return connect(f'ws://127.0.0.1:{self.port}/v1/stream{query}', compression=None, proxy=None, close_timeout=2,
                       additional_headers={'Authorization': f'Bearer {self.token if token is None else token}'}, **kwargs)

    def _refused(self, query='', token=None, **kwargs):
        with self.assertRaises(InvalidStatus) as refused:
            self._stream(query, token, **kwargs)
        return refused.exception.response.status_code

    def _idle(self):
        for _ in range(250):
            if self.worker.inflight == 0:
                return
            time.sleep(0.02)
        self.fail('the worker is still busy')

    def test_a_stream_checks_the_token_and_the_engine_before_it_opens(self):
        self.assertEqual(self._refused(token='wrong'), 401)
        self.assertEqual(self._refused('?engine=gemx_fah'), 400)
        code, _, raw = self._req('GET', '/v1/stream')
        self.assertEqual(code, 426, raw)

    def test_a_malformed_message_closes_the_stream(self):
        for message in (b'short', struct.pack('<5d', math.nan, 0, 0, 1, 1) + FRAME[40:], struct.pack('<5d', 0.03, 0.5, 0, 0.5, 1) + FRAME[40:], '{"hands": true}', 'not json',
                        '{"hands": "false", "face": "false"}', '{"hands": 0, "face": false}', FRAME[:40]):
            with self.subTest(message=message), self._stream() as ws:
                ws.send(message)
                with self.assertRaises(ConnectionClosed) as closed:
                    ws.recv(timeout=5)
                self.assertEqual(closed.exception.rcvd.code, 1007)

    def test_a_first_frame_waits_for_the_models_and_a_later_one_that_timed_out_never_runs(self):
        gate, started, ran = threading.Event(), threading.Semaphore(0), []
        self.addCleanup(gate.set)
        backend = self.router.backends['mock']
        real_step = backend.step_frame

        def slow_step(img, *, dt, **kwargs):
            ran.append(dt)
            if dt == 0.03:  # as if the models were loading
                started.release()
                gate.wait(5)
            return real_step(img, dt=dt, **kwargs)
        backend.step_frame = slow_step

        def frame(dt):
            return struct.pack('<5d', dt, 0, 0, 1, 1) + b'\xff\xd8fake-jpeg'
        with mock.patch.object(server, 'FRAME_TIMEOUT_S', 0.3), self._stream() as first, self._stream() as second:
            second.send(frame(0.02))
            self.assertTrue(json.loads(second.recv(timeout=5))['ok'])
            first.send(frame(0.03))
            self.assertTrue(started.acquire(timeout=5))
            second.send(frame(0.04))
            self.assertEqual(json.loads(second.recv(timeout=5)), {'status': 504, 'error': 'timeout'})
            gate.set()
            self.assertTrue(json.loads(first.recv(timeout=5))['ok'])
            self._idle()
            with self._stream() as third:
                third.send(frame(0.05))
                self.assertTrue(json.loads(third.recv(timeout=5))['ok'])
        self.assertEqual(ran, [0.02, 0.03, 0.05])

    def test_a_stream_answers_each_frame_in_turn_with_the_options_last_sent(self):
        # The stream's state is dropped on the worker inference runs on, once the connection closes.
        calls, backend = [], self.router.backends['mock']

        def record(name, method):
            def run(*args, **kwargs):
                calls.append((name, threading.current_thread(), kwargs))
                return method(*args, **kwargs)
            return run
        backend.step_frame = record('step', backend.step_frame)
        backend.reset_stream = record('reset', backend.reset_stream)
        with self._stream('?engine=auto') as ws:
            ws.send(FRAME)
            doc = json.loads(ws.recv(timeout=5))
            self.assertEqual((doc['ok'], doc['engine'], doc['format'], len(doc['joints3d'])), (True, 'mock', 'soma77', 77))
            self.assertNotIn('hands_left', doc)
            self.assertIn('gaze_x', doc['face_semantic'])
            ws.send('{"hands": false, "face": false}')
            ws.send(FRAME)
            self.assertEqual(json.loads(ws.recv(timeout=5))['face_semantic'], {})
        for _ in range(250):
            if len(calls) == 3:
                break
            time.sleep(0.02)
        self.assertEqual([name for name, _, _ in calls], ['step', 'step', 'reset'])
        self.assertEqual(len({thread for _, thread, _ in calls}), 1)
        self.assertEqual({kwargs['stream_id'] for _, _, kwargs in calls[:2]}, {calls[2][2]['stream_id']})
        self.assertEqual(backend._streams, {})
        self._idle()

    def test_an_auto_stream_runs_when_the_clip_default_cannot(self):
        mock_backend = self.router.backends['mock']
        self.router.backends = {'gemx_fah': types.SimpleNamespace(name='gemx_fah'), 'mock': mock_backend}
        self.router.default_backend = 'gemx_fah'
        with self._stream('?engine=auto') as ws:
            ws.send(FRAME)
            self.assertEqual(json.loads(ws.recv(timeout=5))['engine'], 'mock')
        self.assertEqual(self._refused('?engine=gemx_fah'), 400)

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


class ListenTests(unittest.TestCase):
    def test_where_the_system_has_exclusive_port_use_the_service_takes_it_instead_of_sharing_the_port(self):
        sock = mock.Mock()
        sock.getsockname.return_value = ('127.0.0.1', 48840)
        with mock.patch.object(socket, 'SO_EXCLUSIVEADDRUSE', -5, create=True):
            srv = server.Server(('127.0.0.1', 0), make_handler(None, None), bind_and_activate=False)
            srv.socket.close()
            srv.socket = sock
            srv.server_bind()
        options = [c.args for c in sock.setsockopt.call_args_list]
        self.assertIn((socket.SOL_SOCKET, -5, 1), options)
        self.assertNotIn(socket.SO_REUSEADDR, [o[1] for o in options])

    def test_elsewhere_the_port_is_bound_as_before(self):
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.skipTest('the system has exclusive port use')
        with server.Server(('127.0.0.1', 0), make_handler(None, None)) as srv:
            self.assertTrue(srv.socket.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR))


class FrameDecodeTests(unittest.TestCase):
    @staticmethod
    def _decode(height, width):
        cv2 = types.SimpleNamespace(IMREAD_COLOR=1, imdecode=lambda buf, flags: np.broadcast_to(np.uint8(0), (height, width, 3)))
        with mock.patch.dict(sys.modules, {'cv2': cv2}):
            return server._decode(types.SimpleNamespace(name='instant'), b'\xff\xd8fake-jpeg')

    def test_a_frame_over_the_pixel_cap_is_refused_and_one_at_it_passes(self):
        self.assertEqual(self._decode(2160, 3840).shape, (2160, 3840, 3))
        self.assertEqual(self._decode(3840, 2160).shape, (3840, 2160, 3))
        for height, width in ((2161, 3840), (8192, 8192)):
            with self.subTest(size=(height, width)), self.assertRaisesRegex(ValueError, '^image_too_large$'):
                self._decode(height, width)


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

    @staticmethod
    def _decode(src_fps, count, **kwargs):
        """The source frame index each decoded frame shows, for a clip of `count` frames at `src_fps`."""
        from mocap import backend_instant
        cap = mock.Mock()
        cap.isOpened.return_value = True
        cap.get.return_value = src_fps
        cap.read.side_effect = [(True, np.full((4, 4, 3), i, np.uint8)) for i in range(count)] + [(False, None)]
        cv2 = types.SimpleNamespace(VideoCapture=mock.Mock(return_value=cap), CAP_PROP_FPS=5)
        with mock.patch.dict(sys.modules, {'cv2': cv2}):
            return [int(bgr[0, 0, 0]) for bgr in backend_instant._decode_video_frames('clip.mp4', target_fps=30, **kwargs)]

    def test_a_slower_source_is_resampled_to_the_target_fps(self):
        shown = self._decode(24.0, 48)
        self.assertEqual(len(shown) / 30, 2.0)
        self.assertEqual((shown[0], shown[-1]), (0, 47))
        self.assertEqual(shown, [i * 24 // 30 for i in range(60)])

    def test_a_faster_source_gives_every_second_frame(self):
        shown = self._decode(60.0, 120)
        self.assertEqual(shown, list(range(0, 120, 2)))

    def test_max_seconds_still_caps_a_resampled_source(self):
        shown = self._decode(24.0, 48, max_seconds=1.0)
        self.assertEqual(len(shown), 30)
        self.assertEqual((shown[0], shown[-1]), (0, 23))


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
