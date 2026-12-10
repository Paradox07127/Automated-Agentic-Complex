"""Unit tests for mocap HTTP service (mocap/server.py & backend_mock.py)."""
import base64
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap.server import BackendRouter, Worker, make_handler  # noqa: E402


class MocapServerTests(unittest.TestCase):
    def setUp(self):
        self.token = 'test-mocap-token'
        self.router = BackendRouter(mode='mock')
        self.worker = Worker(self.router)
        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), make_handler(self.worker, self.token))
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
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
        code, _, raw = self._req('GET', '/v1/health')
        self.assertEqual(code, 200)
        doc = json.loads(raw.decode('utf-8'))
        self.assertTrue(doc['ok'])
        self.assertEqual(doc['backend'], 'mock')
        self.assertEqual(doc['schema'], 'endfield-mocap-sequence/v1')

    def test_analyze_binary_and_json(self):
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
            self.assertIn('face_controls_json', npz)

        b64 = base64.b64encode(b'fake-video-json').decode('ascii')
        code2, _, raw2 = self._req(
            'POST',
            '/v1/analyze',
            body=json.dumps({'video_b64': b64, 'include_hands': False, 'include_face': False, 'max_seconds': 0.5}).encode('utf-8'),
            headers={'Content-Type': 'application/json'},
        )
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

    def test_rejects_bad_request(self):
        code, _, _ = self._req('POST', '/v1/analyze?engine=nonexistent', body=b'abc')
        self.assertEqual(code, 400)

    def test_live_frame_and_stream_reset(self):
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


class NoWeightsTests(unittest.TestCase):
    def test_auto_without_weights_reports_them_missing_and_never_serves_mock_motion(self):
        with tempfile.TemporaryDirectory() as empty:
            router = BackendRouter(mode='auto', weights_dir=empty, aux_weights_dir=empty, instanthmr_dir=empty,
                                   gemx_repo=empty, fah_repo=empty, device='cpu')
        self.assertNotIn('mock', router.backends)
        doc = router.health()
        self.assertFalse(doc['ok'])
        self.assertEqual(doc['reason'], 'weights_missing')


class AutoBackendTests(unittest.TestCase):
    def _router(self, cuda):
        class Ready:
            weights_ready = True
            face_ready = False
            device = 'x'

            def __init__(self, **kwargs):
                pass

        class Instant(Ready):
            name = 'instant'

        class Gemx(Ready):
            name = 'gemx_fah'
        torch = mock.Mock()
        torch.cuda.is_available.return_value = cuda
        with mock.patch('mocap.server.InstantHmrBackend', Instant), mock.patch('mocap.server.GemxFahBackend', Gemx), \
                mock.patch.dict(sys.modules, {'torch': torch}):
            return BackendRouter(mode='auto')

    def test_auto_serves_gemx_fah_only_where_cuda_runs_it(self):
        self.assertEqual(self._router(cuda=True).default_backend, 'gemx_fah')
        router = self._router(cuda=False)
        self.assertEqual(router.default_backend, 'instant')
        self.assertIn('gemx_fah', router.backends)


if __name__ == '__main__':
    unittest.main()
