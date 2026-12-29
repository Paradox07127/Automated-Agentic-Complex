import io
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server  # noqa: E402
from text_encoder import LazyTextEncoder  # noqa: E402

TOKEN = 'test-token'
J = 30


class FakeBackend:
    """SOMA-30-shaped zeros."""
    model_name = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
    device = 'cpu'
    lora = None
    min_steps = 1
    max_steps = 10
    default_steps = 4
    default_weights = (2.0, 2.0)
    max_segments = 3
    constraints = True

    def __init__(self):
        self.requests = []
        self.text = LazyTextEncoder('', 'cpu')

    def generate(self, segments, seed, steps, weights, root, effectors):
        self.requests.append(dict(segments=segments, seed=seed, steps=steps, weights=weights, root=root, effectors=effectors))
        frames = sum(n for _, n in segments)
        motion = {'posed_joints': np.zeros((1, frames, J, 3), 'f4'), 'global_rot_mats': np.tile(np.eye(3, dtype='f4'), (1, frames, J, 1, 1)),
                  'foot_contacts': np.zeros((1, frames, 4), 'f4')}
        return motion, 12.5, 345.6


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.backend = FakeBackend()
        self.httpd = server.serve(self.backend, TOKEN, '127.0.0.1', 0, self.backend.default_steps)
        threading.Thread(target=self.httpd.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}'

    def test_it_starts_without_asking_the_dns_for_its_own_name(self):
        with mock.patch('socket.getfqdn', side_effect=AssertionError('asked the DNS')):
            server.serve(self.backend, TOKEN, '127.0.0.1', 0, 4).server_close()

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

    def test_a_model_without_constraints_says_so_and_refuses_them(self):
        self.backend.constraints, self.backend.default_weights = False, (5.0, None)
        health = json.loads(self.call('/v1/health')[2])
        self.assertEqual((health['capabilities']['root'], health['capabilities']['effectors'], sorted(health['parameters'])), (False, [], ['steps', 'text_weight']))
        body = {'prompt': 'walks', 'seconds': 2}
        self.assertEqual(self.call('/v1/generate', {**body, 'constraints': {'root': [{'t': 0, 'x': 0, 'z': 0}]}})[0], 400)
        self.assertEqual(self.call('/v1/generate', body)[0], 200)
        self.assertEqual(self.backend.requests[-1]['weights'], (5.0, None))

    def test_missing_or_wrong_token_is_401(self):
        for token in [None, 'wrong', TOKEN+'x']:
            self.assertEqual(self.call('/v1/health', token=token)[0], 401)
            self.assertEqual(self.call('/v1/skeleton', token=token)[0], 401)
            self.assertEqual(self.call('/v1/warm', token=token, raw=b'')[0], 401)
            self.assertEqual(self.call('/v1/generate', {'prompt': 'a', 'seconds': 2}, token=token)[0], 401)
        self.assertEqual(self.backend.requests[1:], [])  # after the service's own first run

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
        self.assertEqual(self.backend.requests[1:], [])  # after the service's own first run

    def test_a_request_reaches_the_model_in_frames_and_the_motion_comes_back_whole(self):
        # The demo identifies direct multilingual input even before the first prompt loads the model.
        text = json.loads(self.call('/v1/health')[2])['text_encoder']
        self.assertEqual((text['kind'], text['loaded']), ('multilingual', False))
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
        first, asked = self.backend.requests
        self.assertEqual(first['segments'], [('', 30)])  # the card is ready before the first request
        self.assertEqual(asked, {'segments': [('a person waves their right hand', 120)], 'seed': 7, 'steps': 6, 'weights': (2.0, 2.0),
            'root': [{'frame': 0, 'x': 0.0, 'z': 0.0, 'yaw': 0.0}, {'frame': 119, 'x': 0.5, 'z': 1.0, 'yaw': None}],
            'effectors': [{'joint': 'RightHand', 'frame': 60, 'pos': [0.2, 1.3, 0.4]}]})


# Starts motion/server.py, over a backend that loads nothing, as agentd does, and ends once that names its port.
PARENT = """import os, subprocess, sys
child = subprocess.Popen([sys.executable, '-I', '-c', '''
import sys, types
sys.path.insert(0, sys.argv.pop(1))
import server
class Backend:
    model_name, default_steps, min_steps, default_weights = 'none', 4, 1, (2.0, 2.0)
    def __init__(self, *args, **options): pass
    def generate(self, **request): pass
sys.modules['backend_ardy'] = types.SimpleNamespace(ArdyBackend=Backend)
server.main()
''', sys.argv[1], '--port', '0', '--parent-pid', str(os.getpid()), '--token-file', sys.argv[2], '--text-model', sys.argv[3]],
    stdout=subprocess.PIPE, text=True)
print(child.pid, child.stdout.readline(), flush=True)
"""


class StartTest(unittest.TestCase):
    @unittest.skipIf(sys.platform == 'win32', 'agentd ends the service with a job object there')
    def test_it_names_the_port_the_system_gave_it_and_ends_with_the_process_that_started_it(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        token = directory / 'token'
        token.write_text(TOKEN, encoding='utf-8')
        for name in server.TEXT_FILES:
            (directory / name).touch()
        out = subprocess.run([sys.executable, '-I', '-c', PARENT, str(Path(server.__file__).parent), str(token), str(directory)],
                             stdout=subprocess.PIPE, text=True, timeout=30).stdout
        pid, port = re.match(r'(\d+) listening on 127\.0\.0\.1:(\d+) ', out).groups()
        self.assertNotEqual(port, '0')
        deadline = time.monotonic() + 10
        with self.assertRaises(ProcessLookupError):
            while time.monotonic() < deadline:
                os.kill(int(pid), 0)
                time.sleep(0.05)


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


class WarmTest(unittest.TestCase):
    def test_an_encoder_loaded_ahead_has_read_a_prompt_and_reads_none_again_while_it_stays(self):
        read = []
        encoder = types.SimpleNamespace(embed_all=lambda texts: read.append(texts) or [(text, None) for text in texts])
        text = LazyTextEncoder('', 'cpu', idle_s=0, load=lambda: encoder)
        text.warm()
        self.assertEqual(len(read), 1)
        text.warm()
        self.assertEqual((text.encode('A person bows.'), len(read)), ('A person bows.', 2))

    def test_told_to_warm_it_loads_the_encoder_while_the_motion_model_still_loads(self):
        loading, listening = threading.Event(), []

        class Backend(FakeBackend):
            def __init__(self, device, text):
                super().__init__()
                listening.append(loading.wait(5))
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(sys.modules, backend_ardy=types.SimpleNamespace(ArdyBackend=Backend)), \
                mock.patch.object(server.LazyTextEncoder, 'warm', lambda text: loading.set()), \
                mock.patch.object(server.Server, 'serve_forever', server.Server.server_close), mock.patch('builtins.print'):
            for name in ('token', *server.TEXT_FILES):
                (Path(tmp) / name).write_text(TOKEN, encoding='utf-8')
            with mock.patch.object(sys, 'argv', ['server.py', '--token-file', f'{tmp}/token', '--port', '0', '--text-model', tmp, '--warm']):
                server.main()
        self.assertEqual(listening, [True])


class ActsTest(unittest.TestCase):
    def test_an_english_act_in_place_does_not_travel_and_a_turn_goes_to_the_route_model(self):
        text = LazyTextEncoder('', 'cpu')  # no model: the words alone tell
        for travels, goes, prompts in (
                (True, True, ('A person walks to the left.', 'A person is running with hands on hips.', 'A person walks forward.',
                              'A person skips happily.', 'A person moves to the right.', 'A person strides ahead.',
                              'A person slides to the left.', 'A person backs away.', 'A person moves quickly across the room.',
                              'A person rushes over.', 'A person takes a bow, then heads to the door.', 'A person hops two steps back.')),
                (False, True, ('A person turns left.', 'A person turns to the left.')),
                (False, False, ('A person jogs on the spot with high knees.', 'A person waves.', 'A person steps on a box.',
                                'A person skips a rope.', 'A person is running late and looks at their watch.',
                                'A person moves their hand to the right.', 'A person turns their head to the left.',
                                'A person dances to the music.', 'A person moves side to side.', 'A person hops back and forth.'))):
            for prompt in prompts:
                with self.subTest(prompt):
                    self.assertEqual((text.travels(prompt), text.goes(prompt)), (travels, goes))


if __name__ == '__main__':
    unittest.main()
