import io
import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server  # noqa: E402

TOKEN = 'test-token'
J = 30


class FakeBackend:
    """SOMA-30-shaped zeros."""
    model_name = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
    device = 'cpu'
    min_steps = 1
    max_steps = 10
    default_steps = 4
    default_weights = (2.0, 2.0)
    max_segments = 3
    supports_keyframes = False
    styles = []

    def __init__(self):
        self.requests = []

    def generate(self, segments, seed, steps, weights, root, effectors, keyframes=(), style=None):
        self.requests.append(dict(segments=segments, seed=seed, steps=steps, weights=weights, root=root, effectors=effectors,
                                  keyframes=keyframes, style=style))
        frames = sum(n for _, n in segments)
        motion = {'posed_joints': np.zeros((1, frames, J, 3), 'f4'), 'global_rot_mats': np.tile(np.eye(3, dtype='f4'), (1, frames, J, 1, 1)),
                  'foot_contacts': np.zeros((1, frames, 4), 'f4')}
        return motion, 12.5, 345.6


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.backend = FakeBackend()
        self.httpd = server.serve(self.backend, TOKEN, '127.0.0.1', 0, server.TIMEOUT_S)
        threading.Thread(target=self.httpd.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}'

    def call(self, path, body=None, token=TOKEN, raw=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(self.url+path, data=data, method='POST' if data is not None else 'GET')
        if token is not None:
            req.add_header('Authorization', f'Bearer {token}')
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, dict(r.headers), r.read()
        except urllib.error.HTTPError as e:
            with e:
                return e.code, dict(e.headers), e.read()

    def test_missing_or_wrong_token_is_401(self):
        for token in [None, 'wrong', TOKEN+'x']:
            self.assertEqual(self.call('/v1/health', token=token)[0], 401)
            self.assertEqual(self.call('/v1/skeleton', token=token)[0], 401)
            self.assertEqual(self.call('/v1/warm', token=token, raw=b'')[0], 401)
            self.assertEqual(self.call('/v1/generate', {'prompt': 'a', 'seconds': 2}, token=token)[0], 401)
        self.assertEqual(self.backend.requests, [])

    def test_bad_body_is_400(self):
        bad = [
            {'seconds': 2},
            {'prompt': 'a'*301, 'seconds': 2},
            {'prompt': 'a', 'seconds': 0.5},
            {'prompt': 'a', 'seconds': 2, 'steps': 11},
            {'segments': [{'prompt': 'a', 'seconds': 1}]*4},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'root': [{'t': 3, 'x': 0, 'z': 0}]}},
        ]
        for body in bad:
            with self.subTest(body=body):
                status, _, reply = self.call('/v1/generate', body)
                self.assertEqual(status, 400)
                self.assertIn('error', json.loads(reply))
        self.assertEqual(self.call('/v1/generate', raw=b'{not json')[0], 400)
        self.assertEqual(self.call('/v1/generate', raw=b'\xff\xfe')[0], 400)
        huge = b'{"prompt": "a", "seconds": 1' + b'0'*400 + b'}'
        self.assertEqual(self.call('/v1/generate', raw=huge)[0], 400)
        self.assertEqual(self.backend.requests, [])

    def test_a_request_reaches_the_model_in_frames_and_the_motion_comes_back_whole(self):
        body = {'prompt': 'a person waves their right hand', 'seconds': 4, 'seed': 7, 'steps': 6,
                'constraints': {'root': [{'t': 0, 'x': 0, 'z': 0, 'yaw': 0}, {'t': 4, 'x': 0.5, 'z': 1}],
                                'effectors': [{'joint': 'RightHand', 't': 2, 'pos': [0.2, 1.3, 0.4]}]}}
        status, headers, reply = self.call('/v1/generate', body)
        self.assertEqual(status, 200)
        self.assertEqual(headers['Content-Type'], 'application/octet-stream')
        with np.load(io.BytesIO(reply), allow_pickle=False) as z:
            self.assertEqual(int(z['fps']), 30)
            self.assertEqual(z['posed_joints'].shape, (1, 120, J, 3))
            self.assertEqual(z['global_rot_mats'].shape, (1, 120, J, 3, 3))
            self.assertEqual(z['foot_contacts'].shape, (1, 120, 4))
        self.assertEqual(self.backend.requests, [{'segments': [('a person waves their right hand', 120)], 'seed': 7, 'steps': 6, 'weights': (2.0, 2.0),
            'root': [{'frame': 0, 'x': 0.0, 'z': 0.0, 'yaw': 0.0}, {'frame': 119, 'x': 0.5, 'z': 1.0, 'yaw': None}],
            'effectors': [{'joint': 'RightHand', 'frame': 60, 'pos': [0.2, 1.3, 0.4]}], 'keyframes': [], 'style': None}])


class TextEncoderTest(unittest.TestCase):
    def test_an_unreadable_cache_file_starts_an_empty_cache(self):
        from text_encoder_mlx import EmbedCache
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'embed-cache.npz'
        path.write_bytes(b'not a zip')
        with mock.patch('sys.stderr', io.StringIO()) as err:
            cache = EmbedCache(path)
        self.assertEqual(len(cache), 0)
        self.assertIn(str(path), err.getvalue())


class BenchTest(unittest.TestCase):
    def test_a_redirect_to_another_origin_drops_the_token(self):
        import bench
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        seen = []

        class Target(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append(self.headers.get('Authorization'))
                self.send_response(200)
                self.send_header('Content-Length', '2')
                self.end_headers()
                self.wfile.write(b'{}')

        target = ThreadingHTTPServer(('127.0.0.1', 0), Target)

        class Origin(Target):
            def do_GET(self):
                self.send_response(302)
                self.send_header('Location', f'http://localhost:{target.server_address[1]}/v1/health')
                self.send_header('Content-Length', '0')
                self.end_headers()

        origin = ThreadingHTTPServer(('127.0.0.1', 0), Origin)
        for srv in (target, origin):
            threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
            self.addCleanup(srv.server_close)
            self.addCleanup(srv.shutdown)
        bench.Client(f'http://127.0.0.1:{origin.server_address[1]}', TOKEN).request('/v1/health', timeout=5)
        self.assertEqual(seen, [None])


class Download:
    """urlopen's response for body."""
    def __init__(self, body):
        self.stream, self.headers = io.BytesIO(body), {'Content-Length': str(len(body))}

    def read(self, n=-1):
        return self.stream.read(n)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class SetupFetchTest(unittest.TestCase):
    def setUp(self):
        import setup_windows
        self.setup = setup_windows
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def serve(self, files):
        """urlopen patched to answer each url of files with its bytes."""
        return mock.patch.object(self.setup.urllib.request, 'urlopen', lambda url, timeout: Download(files[url]))

    def test_a_hugging_face_repo_checks_each_lfs_file_against_its_listed_sha256(self):
        import hashlib
        repo, rev = 'org/model', 'abc'
        listing = {'siblings': [{'rfilename': '.gitattributes'}, {'rfilename': 'config.json'},
                                {'rfilename': 'model.safetensors', 'lfs': {'sha256': hashlib.sha256(b'weights').hexdigest()}}]}
        files = {f'https://huggingface.co/api/models/{repo}/revision/{rev}?blobs=true': json.dumps(listing).encode(),
                 self.setup.hf_url(repo, rev, 'config.json'): b'{}', self.setup.hf_url(repo, rev, 'model.safetensors'): b'tampered'}
        with self.serve(files), redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            self.setup.fetch_hf_repo(repo, rev, self.dir)
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ['config.json'])
        files[self.setup.hf_url(repo, rev, 'model.safetensors')] = b'weights'
        with self.serve(files), redirect_stdout(io.StringIO()):
            self.setup.fetch_hf_repo(repo, rev, self.dir)
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ['config.json', 'model.safetensors'])


class SegmentFramesTest(unittest.TestCase):
    def test_parts_that_last_ten_seconds_together_are_not_rounded_past_them(self):
        parts = [{'prompt': 'A person waves.', 'seconds': s} for s in (3.32, 3.32, 3.36)]
        segments = server.parse_generate({'segments': parts}, FakeBackend(), 8)['segments']
        self.assertEqual([n for _, n in segments], [100, 99, 101])

    def test_a_key_at_the_end_asked_for_is_in_the_motion_though_its_frames_end_earlier(self):
        parts = [{'prompt': 'A person walks.', 'seconds': 2.1}, {'prompt': 'A person bows.', 'seconds': 2.2}]
        got = server.parse_generate({'segments': parts, 'constraints': {'root': [{'t': 4.3, 'x': 1, 'z': 0}]}}, FakeBackend(), 8)
        self.assertEqual(got['root'][0]['frame'], 128)


class ActsTest(unittest.TestCase):
    def test_an_act_in_place_does_not_travel_and_a_turn_goes_to_the_route_model(self):
        import acts
        for text, travels, goes in (('A person walks to the left.', True, True),
                                    ('A person jogs on the spot with high knees.', False, False),
                                    ('A person turns left.', False, True),
                                    ('A person turns to the left.', False, True),
                                    ('A person waves.', False, False),
                                    ('A person is running with hands on hips.', True, True)):
            with self.subTest(text=text):
                self.assertEqual((acts.travels(text), acts.goes(text)), (travels, goes))


if __name__ == '__main__':
    unittest.main()
