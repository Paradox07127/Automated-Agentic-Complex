import io
import json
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

TOKEN = 'test-token'
J = 30


class FakeBackend:
    """SOMA-30-shaped zeros; with a gate, each generate blocks until the gate opens."""
    model_name = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
    device = 'cpu'
    min_steps = 1
    max_steps = 10
    default_steps = 4
    skeleton = {'names': [f'j{i}' for i in range(J)], 'parents': [-1]+[0]*(J-1), 'neutral_joints': [[0, 0, 0]]*J, 'foot_indices': [24, 25, 28, 29]}

    def __init__(self, gate=None, half='none', fast_sampler=False, mmap_vocab=False, warm_prompts=(), lora=None,
                 text_encoder_url=None, **text):
        self.gate = gate
        self.lora = lora
        self.text_encoder_url = text_encoder_url
        self.started = threading.Semaphore(0)
        self.requests = []
        self.half, self.fast_sampler, self.mmap_vocab = half, fast_sampler, mmap_vocab
        self.cache = {p: None for p in warm_prompts}
        self.warm_prompts = len(warm_prompts)

    def generate(self, prompt, frames, seed, steps, root, effectors):
        self.requests.append(dict(prompt=prompt, frames=frames, seed=seed, steps=steps, root=root, effectors=effectors))
        self.started.release()
        if self.gate is not None:
            self.gate.wait()
        motion = {'posed_joints': np.zeros((1, frames, J, 3), 'f4'), 'global_rot_mats': np.tile(np.eye(3, dtype='f4'), (1, frames, J, 1, 1)),
                  'foot_contacts': np.zeros((1, frames, 4), 'f4')}
        return motion, 12.5, 345.6


class ServerTest(unittest.TestCase):
    def start(self, backend, timeout=server.TIMEOUT_S, default_steps=None, steps_bounds=None):
        self.backend = backend
        self.httpd = server.serve(backend, TOKEN, '127.0.0.1', 0, timeout, default_steps, steps_bounds)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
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

    def test_post_authentication_and_body_deadline_precede_generation(self):
        handler = object.__new__(server.make_handler(mock.Mock(), TOKEN, timeout=.1))
        handler.path = '/v1/generate'
        handler.headers = {'Content-Length': '1'}
        handler.rfile = mock.Mock()
        handler.rfile.read.side_effect = AssertionError('read before authentication')
        handler._json = mock.Mock()
        handler.do_POST()
        self.assertEqual(handler._json.call_args.args[0], 401)
        handler.headers['Authorization'] = 'Bearer ' + TOKEN
        handler.connection = mock.Mock()
        handler.rfile.read1.side_effect = TimeoutError
        handler.rfile.read.side_effect = TimeoutError
        handler.do_POST()
        self.assertEqual(handler._json.call_args.args[0], 408)
        self.assertGreater(handler.connection.settimeout.call_args.args[0], 0)
        self.assertLessEqual(handler.connection.settimeout.call_args.args[0], .1)

    def test_health_and_skeleton(self):
        self.start(FakeBackend())
        status, _, body = self.call('/v1/health')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {'ok': True, 'model': 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60', 'device': 'cpu', 'default_steps': 4, 'busy': False,
                                            'half': 'none', 'fast_sampler': False, 'cache_size': 0, 'warm_prompts': 0, 'lora': None, 'format': 'endfield-soma30-npz/v1',
                                            'capabilities': {'effectors': ['LeftHand', 'RightHand', 'LeftFoot', 'RightFoot', 'Hips'],
                                                             'max_seconds': 10, 'fps': 30, 'keyframes': False, 'styles': []}})
        status, _, body = self.call('/v1/skeleton')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {**FakeBackend.skeleton, 'lora': None})

    def test_main_passes_the_options_to_ardy_by_default_and_supports_kimodo(self):
        made = []

        def backend(*args, **kwargs):
            made.append((args, kwargs))
            return FakeBackend(**kwargs)

        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / 'token').write_text(TOKEN)
        (tmp / 'warm.json').write_text(json.dumps(['a person sits down on a stool', 'a person stands up from a stool']))
        argv = ['server.py', '--token-file', str(tmp / 'token'), '--port', '0', '--device', 'mps', '--half', 'fp16',
                '--fast-sampler', 'on', '--mmap-vocab', 'on', '--warm-prompts', str(tmp / 'warm.json'),
                '--text-encoder-url', 'http://127.0.0.1:9550/encode']
        served = []
        with mock.patch.object(sys, 'argv', argv), mock.patch.dict(sys.modules, {'backend_ardy': types.SimpleNamespace(ArdyBackend=backend)}), \
                mock.patch.object(server, 'serve', lambda *a, **k: served.append((a, k)) or mock.Mock()), redirect_stdout(io.StringIO()):
            server.main()
        self.assertEqual(made, [(('mps',), {'half': 'fp16', 'fast_sampler': True, 'mmap_vocab': True,
                                            'warm_prompts': ['a person sits down on a stool', 'a person stands up from a stool'],
                                            'lora': None, 'text_encoder_url': 'http://127.0.0.1:9550/encode', 'text_encoder': 'http',
                                            'text_model': None, 'text_projection': None, 'text_idle_s': 900.0, 'embed_cache': None,
                                            'llama_server': None})])
        self.assertEqual(served[0][1]['default_steps'], 4)
        self.assertEqual(served[0][1]['steps_bounds'], (1, 10))
        self.start(served[0][0][0])
        health = json.loads(self.call('/v1/health')[2])
        self.assertEqual({k: health[k] for k in ('half', 'fast_sampler', 'cache_size', 'warm_prompts', 'default_steps')},
                         {'half': 'fp16', 'fast_sampler': True, 'cache_size': 2, 'warm_prompts': 2, 'default_steps': 4})

        made.clear(); served.clear()
        kimodo_argv = ['server.py', '--backend', 'kimodo', '--token-file', str(tmp / 'token'), '--port', '0', '--device', 'mps']
        with mock.patch.object(sys, 'argv', kimodo_argv), mock.patch.dict(sys.modules, {'backend_kimodo': types.SimpleNamespace(KimodoBackend=backend)}), \
                mock.patch.object(server, 'serve', lambda *a, **k: served.append((a, k)) or mock.Mock()), redirect_stdout(io.StringIO()):
            server.main()
        self.assertEqual(served[0][1]['default_steps'], 50)
        self.assertEqual(made[0][0], ('mps',))

    def test_main_selects_the_text_encoder(self):
        made = []
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / 'token').write_text(TOKEN)
        base = ['server.py', '--token-file', str(tmp / 'token'), '--port', '0', '--device', 'mps']

        def run(*extra):
            made.clear()
            with mock.patch.object(sys, 'argv', base + list(extra)), \
                    mock.patch.dict(sys.modules, {'backend_ardy': types.SimpleNamespace(ArdyBackend=lambda *a, **k: made.append(k) or FakeBackend(**k))}), \
                    mock.patch.object(server, 'serve', lambda *a, **k: mock.Mock()), redirect_stdout(io.StringIO()):
                server.main()
            return {k: made[0][k] for k in ('text_encoder', 'text_model', 'text_projection', 'text_idle_s', 'embed_cache', 'llama_server')}

        self.assertEqual(run(), {'text_encoder': 'torch', 'text_model': None, 'text_projection': None, 'text_idle_s': 900.0, 'embed_cache': None,
                                 'llama_server': None})
        self.assertEqual(run('--text-encoder', 'mlx', '--text-model', '/m/Qwen3-8B-4bit', '--text-projection', '/m/p.safetensors',
                             '--text-idle-s', '20', '--embed-cache', '/m/embed-cache.npz'),
                         {'text_encoder': 'mlx', 'text_model': '/m/Qwen3-8B-4bit', 'text_projection': '/m/p.safetensors',
                          'text_idle_s': 20.0, 'embed_cache': '/m/embed-cache.npz', 'llama_server': None})
        self.assertEqual(run('--text-encoder', 'llama', '--text-model', '/m/Qwen3-8B-Q4_K_M.gguf', '--text-projection', '/m/p.safetensors',
                             '--llama-server', '/m/llama/llama-server.exe', '--embed-cache', '/m/embed-cache.npz'),
                         {'text_encoder': 'llama', 'text_model': '/m/Qwen3-8B-Q4_K_M.gguf', 'text_projection': '/m/p.safetensors',
                          'text_idle_s': 900.0, 'embed_cache': '/m/embed-cache.npz', 'llama_server': '/m/llama/llama-server.exe'})
        for bad in (['--text-encoder', 'mlx'], ['--text-encoder', 'http'], ['--text-encoder', 'mlx', '--text-model', 'm', '--text-projection', 'p', '--text-idle-s', '-1'],
                    ['--text-encoder', 'llama', '--text-model', 'm.gguf', '--text-projection', 'p']):
            with self.subTest(bad=bad), self.assertRaises(SystemExit), mock.patch('sys.stderr', io.StringIO()):
                run(*bad)

    def test_missing_or_wrong_token_is_401(self):
        self.start(FakeBackend())
        for token in [None, 'wrong', TOKEN+'x']:
            self.assertEqual(self.call('/v1/health', token=token)[0], 401)
            self.assertEqual(self.call('/v1/generate', {'prompt': 'a', 'seconds': 2}, token=token)[0], 401)
        self.assertEqual(self.backend.requests, [])

    def test_bad_body_is_400(self):
        self.start(FakeBackend())
        bad = [
            {'seconds': 2},
            {'prompt': 'a', 'seconds': 2, 'extra': 1},
            {'prompt': 'a'*301, 'seconds': 2},
            {'prompt': 'a', 'seconds': 0.5},
            {'prompt': 'a', 'seconds': 2, 'steps': 0},
            {'prompt': 'a', 'seconds': 2, 'steps': 11},
            {'prompt': 'a', 'seconds': 2, 'seed': -1},
            {'prompt': 'a', 'seconds': 2, 'constraints': []},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'root': [{'t': 0, 'x': 0, 'z': 0, 'heading': 0}]}},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'root': [{'t': 3, 'x': 0, 'z': 0}]}},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'effectors': [{'joint': 'Head', 't': 0, 'pos': [0, 1, 0]}]}},
            {'prompt': 'a', 'seconds': 2, 'style': ''},
            {'prompt': 'a', 'seconds': 2, 'style': 'x'*65},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'keyframes': [{'t': 0, 'joints': [[0, 0, 0]], 'rotations': [[[1, 0, 0], [0, 1, 0], [0, 0, 1]]]*J}]}},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'keyframes': [{'t': 3, 'joints': [[0, 0, 0]]*J, 'rotations': [[[1, 0, 0], [0, 1, 0], [0, 0, 1]]]*J}]}},
            [],
        ]
        for body in bad:
            with self.subTest(body=body):
                status, _, reply = self.call('/v1/generate', body)
                self.assertEqual(status, 400)
                self.assertIn('error', json.loads(reply))
        self.assertEqual(self.call('/v1/generate', raw=b'{not json')[0], 400)
        self.assertEqual(self.call('/v1/generate', raw=b'\xff\xfe')[0], 400)
        huge = b'{"prompt": "a", "seconds": 1' + b'0'*400 + b'}'
        with self.assertRaises(server.BadRequest):
            server.parse_generate(json.loads(huge))
        self.assertEqual(self.call('/v1/generate', raw=huge)[0], 400)
        self.assertEqual(self.backend.requests, [])

    def test_npz_has_the_four_keys_with_their_shapes(self):
        self.start(FakeBackend())
        body = {'prompt': 'a person waves their right hand', 'seconds': 4, 'seed': 7, 'steps': 6,
                'constraints': {'root': [{'t': 0, 'x': 0, 'z': 0, 'yaw': 0}, {'t': 4, 'x': 0.5, 'z': 1}],
                                'effectors': [{'joint': 'RightHand', 't': 2, 'pos': [0.2, 1.3, 0.4]}]}}
        status, headers, reply = self.call('/v1/generate', body)
        self.assertEqual(status, 200)
        self.assertEqual(headers['Content-Type'], 'application/octet-stream')
        self.assertEqual((headers['X-Seed'], headers['X-Encode-Ms'], headers['X-Generate-Ms']), ('7', '12.5', '345.6'))
        with np.load(io.BytesIO(reply), allow_pickle=False) as z:
            self.assertEqual(int(z['fps']), 30)
            self.assertEqual(z['posed_joints'].shape, (1, 120, J, 3))
            self.assertEqual(z['global_rot_mats'].shape, (1, 120, J, 3, 3))
            self.assertEqual(z['foot_contacts'].shape, (1, 120, 4))
        self.assertEqual(self.backend.requests, [{'prompt': 'a person waves their right hand', 'frames': 120, 'seed': 7, 'steps': 6,
            'root': [{'frame': 0, 'x': 0.0, 'z': 0.0, 'yaw': 0.0}, {'frame': 119, 'x': 0.5, 'z': 1.0, 'yaw': None}],
            'effectors': [{'joint': 'RightHand', 'frame': 60, 'pos': [0.2, 1.3, 0.4]}]}])

    def test_defaults_and_random_seed(self):
        self.start(FakeBackend())
        status, headers, _ = self.call('/v1/generate', {'prompt': '', 'seconds': 1})
        self.assertEqual(status, 200)
        request = self.backend.requests[0]
        self.assertEqual((request['steps'], request['frames'], request['root'], request['effectors']), (4, 30, [], []))
        self.assertEqual(headers['X-Seed'], str(request['seed']))

    def test_default_steps_applies_when_steps_is_missing(self):
        self.start(FakeBackend(), default_steps=6)
        self.assertEqual(self.call('/v1/generate', {'prompt': 'a', 'seconds': 1})[0], 200)
        self.assertEqual(self.call('/v1/generate', {'prompt': 'a', 'seconds': 1, 'steps': 10})[0], 200)
        self.assertEqual([r['steps'] for r in self.backend.requests], [6, 10])
        health = json.loads(self.call('/v1/health')[2])
        self.assertEqual((health['device'], health['default_steps']), ('cpu', 6))

    def test_one_runs_one_waits_the_rest_get_503(self):
        gate = threading.Event()
        self.start(FakeBackend(gate))
        results = {}

        def post(name):
            results[name] = self.call('/v1/generate', {'prompt': name, 'seconds': 1})

        first = threading.Thread(target=post, args=('first',)); first.start()
        self.assertTrue(self.backend.started.acquire(timeout=5))  # first is running
        second = threading.Thread(target=post, args=('second',)); second.start()
        for _ in range(250):  # until second holds the waiting slot
            if self.httpd.worker.inflight == 2:
                break
            time.sleep(0.02)
        self.assertEqual(self.httpd.worker.inflight, 2)
        status, _, reply = self.call('/v1/generate', {'prompt': 'third', 'seconds': 1})
        self.assertEqual((status, json.loads(reply)), (503, {'error': 'busy'}))
        invalid_status, _, _ = self.call('/v1/generate', {'prompt': 'third'})
        self.assertEqual(invalid_status, 400)
        self.assertTrue(json.loads(self.call('/v1/health')[2])['busy'])
        gate.set()
        first.join(10); second.join(10)
        self.assertEqual((results['first'][0], results['second'][0]), (200, 200))
        self.assertEqual([r['prompt'] for r in self.backend.requests], ['first', 'second'])
        self.assertFalse(json.loads(self.call('/v1/health')[2])['busy'])

    def test_past_timeout_is_504(self):
        gate = threading.Event()
        self.start(FakeBackend(gate), timeout=0.2)
        self.addCleanup(gate.set)
        status, _, reply = self.call('/v1/generate', {'prompt': 'slow', 'seconds': 1})
        self.assertEqual((status, json.loads(reply)), (504, {'error': 'timeout'}))

    def test_a_job_that_timed_out_while_waiting_is_never_generated(self):
        gate = threading.Event()
        self.start(FakeBackend(gate), timeout=0.3)
        self.addCleanup(gate.set)
        first = threading.Thread(target=self.call, args=('/v1/generate', {'prompt': 'first', 'seconds': 1}))
        first.start()
        self.assertTrue(self.backend.started.acquire(timeout=5))
        self.assertEqual(self.call('/v1/generate', {'prompt': 'second', 'seconds': 1})[0], 504)
        gate.set()
        first.join(10)
        for _ in range(250):
            if self.httpd.worker.inflight == 0:
                break
            time.sleep(0.02)
        self.assertEqual((self.httpd.worker.inflight, [r['prompt'] for r in self.backend.requests]), (0, ['first']))

    def test_keyframes_and_style_capabilities_and_passthrough(self):
        class FullBackend(FakeBackend):
            supports_keyframes = True
            styles = ['anime']

            def generate(self, prompt, frames, seed, steps, root, effectors, keyframes=(), style=None):
                self.requests.append(dict(prompt=prompt, frames=frames, seed=seed, steps=steps,
                                          root=root, effectors=effectors, keyframes=keyframes, style=style))
                return super().generate(prompt, frames, seed, steps, root, effectors)[:3]

        self.start(FullBackend())
        health = json.loads(self.call('/v1/health')[2])
        self.assertEqual((health['capabilities']['keyframes'], health['capabilities']['styles']), (True, ['anime']))
        kf = {'t': 0.5, 'joints': [[0.0, 1.0, 0.0]]*J, 'rotations': [[[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]]*J}
        status, _, _ = self.call('/v1/generate', {'prompt': 'waves', 'seconds': 2, 'seed': 1, 'style': 'anime',
                                                  'constraints': {'keyframes': [kf]}})
        self.assertEqual(status, 200)
        req = self.backend.requests[0]
        self.assertEqual((req['style'], len(req['keyframes']), req['keyframes'][0]['frame']), ('anime', 1, 15))

    def test_mlx_text_encoder_http_contract(self):
        import text_encoder_mlx

        class FakeEncoder:
            model_dir = 'Qwen3-8B-4bit'
            _cache = {'a': [0.0] * 4}
            warm_prompts = 1
            load_s = 1.25

            def encode(self, text):
                return [float(len(text))] * 4, 18.5

            def memory_mb(self):
                return {'active_mb': 4100.0, 'peak_mb': 4350.0}

        httpd = text_encoder_mlx.serve(FakeEncoder(), '127.0.0.1', 0)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        base = f'http://127.0.0.1:{httpd.server_address[1]}'

        with urllib.request.urlopen(base + '/health', timeout=5) as r:
            health = json.loads(r.read())
        self.assertEqual((health['ok'], health['active_mb']), (True, 4100.0))

        req = urllib.request.Request(base + '/encode', data=json.dumps({'text': 'wave'}).encode(),
                                     headers={'Content-Type': 'application/json'}, method='POST')
        with urllib.request.urlopen(req, timeout=5) as r:
            reply = json.loads(r.read())
        self.assertEqual(reply, {'embedding': [4.0, 4.0, 4.0, 4.0], 'encode_ms': 18.5})

        bad = urllib.request.Request(base + '/encode', data=b'{}',
                                     headers={'Content-Type': 'application/json'}, method='POST')
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(bad, timeout=5)
        self.assertEqual(ctx.exception.code, 400)

    def test_health_reports_the_text_encoder(self):
        import text_encoder_mlx

        class TextBackend(FakeBackend):
            def __init__(self):
                super().__init__()
                self.text = text_encoder_mlx.LazyTextEncoder(FakeQwen, idle_s=0, cache=text_encoder_mlx.EmbedCache(None))

            def text_status(self):
                return {'kind': 'mlx', **self.text.status()}

            def generate(self, prompt, frames, seed, steps, root, effectors):
                self.text.encode(prompt)
                return super().generate(prompt, frames, seed, steps, root, effectors)

        self.start(TextBackend())
        self.assertEqual(json.loads(self.call('/v1/health')[2])['text_encoder'], {'kind': 'mlx', 'loaded': False, 'cache_size': 0})
        self.assertEqual(self.call('/v1/generate', {'prompt': 'wave', 'seconds': 1})[0], 200)
        self.assertEqual(json.loads(self.call('/v1/health')[2])['text_encoder'], {'kind': 'mlx', 'loaded': True, 'cache_size': 1})

    def test_warm_answers_at_once_and_loads_the_text_encoder_on_a_thread(self):
        import text_encoder_mlx
        gate = threading.Event()
        self.addCleanup(gate.set)

        def load():
            gate.wait(5)
            return FakeQwen()

        class TextBackend(FakeBackend):
            def __init__(self):
                super().__init__()
                self.text = text_encoder_mlx.LazyTextEncoder(load, idle_s=0, cache=text_encoder_mlx.EmbedCache(None))

            def text_status(self):
                return {'kind': 'mlx', **self.text.status()}

            def warm_text(self):
                return self.text.warm()

        FakeQwen.loads = 0
        self.start(TextBackend())
        self.assertEqual(self.call('/v1/warm', token=None, raw=b'')[0], 401)
        self.assertEqual(self.call('/v1/warm', token='wrong', raw=b'')[0], 401)
        status, _, body = self.call('/v1/warm', raw=b'')
        self.assertEqual((status, json.loads(body)), (202, {'loading': True}))
        gate.set()
        for _ in range(250):
            if self.backend.text.loaded:
                break
            time.sleep(0.02)
        self.assertEqual((self.backend.text.loaded, FakeQwen.loads), (True, 1))
        status, _, body = self.call('/v1/warm', {})
        self.assertEqual((status, json.loads(body)), (202, {'loading': False}))

    def test_warm_without_a_lazy_text_encoder_is_a_no_op(self):
        self.start(FakeBackend())
        status, _, body = self.call('/v1/warm', raw=b'')
        self.assertEqual((status, json.loads(body)), (202, {'loading': False}))


class FakeQwen:
    """Stands in for MLXQwen3Encoder: a vector derived from the text, and a record of loads and closes."""
    loads = closes = 0

    def __init__(self):
        type(self).loads += 1

    translated = []

    def embed(self, text):
        return np.full(4096, float(len(text)), np.float32)

    def translate(self, text):
        type(self).translated.append(text)
        return 'A person waves.'

    def close(self):
        type(self).closes += 1


class TextEncoderTest(unittest.TestCase):
    def setUp(self):
        import text_encoder_mlx
        self.mod = text_encoder_mlx
        FakeQwen.loads = FakeQwen.closes = 0
        FakeQwen.translated = []
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_a_chinese_prompt_is_embedded_as_its_english_translation_once(self):
        lazy = self.mod.LazyTextEncoder(FakeQwen, idle_s=0, cache=self.mod.EmbedCache(None))
        self.assertEqual(float(lazy.encode(' 挥手 ')[0]), float(len('A person waves.')))
        self.assertEqual(float(lazy.encode('挥手')[0]), float(len('A person waves.')))
        self.assertEqual(FakeQwen.translated, ['挥手'])  # the cache keeps the Chinese prompt's vector
        self.assertEqual(float(lazy.encode('A person nods.')[0]), float(len('A person nods.')))
        self.assertEqual(FakeQwen.translated, ['挥手'])

    def test_embed_cache_hits_after_restart_without_loading_the_encoder(self):
        path = self.tmp / 'embed-cache.npz'
        first = self.mod.LazyTextEncoder(FakeQwen, idle_s=0, cache=self.mod.EmbedCache(path))
        vec = first.encode('  A person waves hello. ')
        self.assertEqual((vec.dtype, vec.shape, float(vec[0]), FakeQwen.loads), (np.float16, (4096,), 21.0, 1))
        self.assertEqual(first.status(), {'loaded': True, 'cache_size': 1})

        def no_load():
            raise AssertionError('encoder loaded on a cached prompt')

        again = self.mod.LazyTextEncoder(no_load, idle_s=0, cache=self.mod.EmbedCache(path))
        self.assertEqual(again.status(), {'loaded': False, 'cache_size': 1})
        np.testing.assert_array_equal(again.encode('A person waves hello.'), vec)
        self.assertFalse(again.loaded)
        self.assertEqual([p.name for p in self.tmp.iterdir()], ['embed-cache.npz'])

    def test_embed_cache_drops_the_least_recently_used(self):
        path = self.tmp / 'embed-cache.npz'
        cache = self.mod.EmbedCache(path, limit=2)
        cache.put('a', np.ones(4096, np.float32))
        cache.put('b', np.ones(4096, np.float32))
        self.assertIsNotNone(cache.get('a'))
        cache.put('c', np.ones(4096, np.float32))
        self.assertIsNone(cache.get('b'))
        reloaded = self.mod.EmbedCache(path, limit=2)
        self.assertEqual((len(reloaded), 'a' in reloaded, 'c' in reloaded, 'b' in reloaded), (2, True, True, False))
        self.assertEqual(len(self.mod.EmbedCache(None)), 0)

    def test_idle_encoder_is_released_and_reloaded_on_the_next_miss(self):
        now = [100.0]
        text = self.mod.LazyTextEncoder(FakeQwen, idle_s=20, cache=self.mod.EmbedCache(None), clock=lambda: now[0])
        self.assertFalse(text.loaded)
        text.encode('wave')
        self.assertTrue(text.loaded)
        now[0] = 119.0
        self.assertFalse(text.release_if_idle())
        text.encode('wave')  # a cache hit does not keep the encoder alive
        now[0] = 120.5
        self.assertTrue(text.release_if_idle())
        self.assertEqual((text.loaded, FakeQwen.loads, FakeQwen.closes), (False, 1, 1))
        text.encode('wave')
        self.assertFalse(text.loaded)
        text.encode('sit down')
        self.assertEqual((text.loaded, FakeQwen.loads), (True, 2))

        never = self.mod.LazyTextEncoder(FakeQwen, idle_s=0, cache=self.mod.EmbedCache(None), clock=lambda: now[0])
        never.encode('wave')
        now[0] = 1e9
        self.assertFalse(never.release_if_idle())
        self.assertTrue(never.loaded)

    def test_warm_loads_once_and_restarts_the_idle_clock(self):
        now = [100.0]
        text = self.mod.LazyTextEncoder(FakeQwen, idle_s=20, cache=self.mod.EmbedCache(None), clock=lambda: now[0])
        self.assertTrue(text.warm())
        self.assertEqual((text.loaded, FakeQwen.loads), (True, 1))
        now[0] = 115.0
        self.assertFalse(text.warm())
        self.assertEqual(FakeQwen.loads, 1)
        now[0] = 130.0
        self.assertFalse(text.release_if_idle())  # 15 s since the last warm, not 30 s since the load
        now[0] = 135.5
        self.assertTrue(text.release_if_idle())
        self.assertTrue(text.warm())
        self.assertEqual(FakeQwen.loads, 2)

    def test_a_cached_prompt_does_not_wait_for_a_load(self):
        loading, gate = threading.Event(), threading.Event()
        self.addCleanup(gate.set)

        def slow_load():
            loading.set()
            gate.wait(5)
            return FakeQwen()

        cache = self.mod.EmbedCache(None)
        cache.put('wave', np.ones(4096, np.float32))
        lazy = self.mod.LazyTextEncoder(slow_load, idle_s=0, cache=cache)
        threading.Thread(target=lazy.warm, daemon=True).start()
        self.assertTrue(loading.wait(5))
        hit = []
        reader = threading.Thread(target=lambda: hit.append(lazy.encode('wave')), daemon=True)
        reader.start()
        reader.join(1)
        self.assertEqual(len(hit), 1, 'a cached encode waited for the load')
        self.assertFalse(lazy.loaded)

    def test_a_failed_cache_write_keeps_the_vector(self):
        lazy = self.mod.LazyTextEncoder(FakeQwen, idle_s=0, cache=self.mod.EmbedCache(self.tmp / 'embed-cache.npz'))
        with mock.patch.object(np, 'savez', side_effect=OSError(28, 'No space left on device')), \
                mock.patch('sys.stderr', io.StringIO()) as err:
            vec = lazy.encode('wave')
        self.assertEqual((float(vec[0]), FakeQwen.loads), (4.0, 1))
        self.assertIn('No space left on device', err.getvalue())
        self.assertIsNotNone(lazy.cache.get('wave'))
        self.assertEqual(list(self.tmp.iterdir()), [])

    def test_the_standalone_encoder_translates_a_chinese_prompt_once(self):
        fakes = {'mlx': types.ModuleType('mlx'), 'mlx.core': types.SimpleNamespace(array=lambda a, dtype=None: a, eval=lambda *a: None),
                 'mlx_lm': types.SimpleNamespace(load=lambda path: (None, None)),
                 'safetensors': types.ModuleType('safetensors'),
                 'safetensors.numpy': types.SimpleNamespace(load_file=lambda path: {'weight': np.zeros((1, 1)), 'bias': np.zeros(1)})}
        qwen = FakeQwen()
        with mock.patch.dict(sys.modules, fakes), mock.patch.object(self.mod.MLXQwen3Encoder, 'embed', lambda _, text: qwen.embed(text)), \
                mock.patch.object(self.mod.MLXQwen3Encoder, 'translate', lambda _, text: qwen.translate(text)):
            enc = self.mod.MLXQwen3Encoder('Qwen3-8B-4bit', 'p.safetensors')
            first, _ = enc.encode(' 挥手 ')
            again, ms = enc.encode('挥手')
        self.assertEqual((first[0], again[0], ms), (float(len('A person waves.')),) * 2 + (0.0,))
        self.assertEqual(FakeQwen.translated, ['挥手'])

    def test_reaper_releases_the_idle_encoder(self):
        text = self.mod.LazyTextEncoder(FakeQwen, idle_s=0.05, cache=self.mod.EmbedCache(None))
        text.start_reaper(interval=0.01)
        text.encode('wave')
        for _ in range(200):
            if not text.loaded:
                break
            time.sleep(0.01)
        self.assertEqual((text.loaded, FakeQwen.closes), (False, 1))


if __name__ == '__main__':
    unittest.main()
