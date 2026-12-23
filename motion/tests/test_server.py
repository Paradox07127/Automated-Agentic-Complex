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
    default_weights = (2.0, 2.0)
    max_segments = 3
    supports_keyframes = False
    styles = []
    skeleton = {'names': [f'j{i}' for i in range(J)], 'parents': [-1]+[0]*(J-1), 'neutral_joints': [[0, 0, 0]]*J, 'foot_indices': [24, 25, 28, 29]}

    def __init__(self, gate=None, half='none', fast_sampler=False, mmap_vocab=False, warm_prompts=(), lora=None, **text):
        self.gate = gate
        self.lora = lora
        self.started = threading.Semaphore(0)
        self.requests = []
        self.half, self.fast_sampler, self.mmap_vocab = half, fast_sampler, mmap_vocab
        self.cache = {p: None for p in warm_prompts}
        self.warm_prompts = len(warm_prompts)

    def generate(self, segments, seed, steps, weights, root, effectors, keyframes=(), style=None):
        self.requests.append(dict(segments=segments, seed=seed, steps=steps, weights=weights, root=root, effectors=effectors,
                                  keyframes=keyframes, style=style))
        frames = sum(n for _, n in segments)
        self.started.release()
        if self.gate is not None:
            self.gate.wait()
        motion = {'posed_joints': np.zeros((1, frames, J, 3), 'f4'), 'global_rot_mats': np.tile(np.eye(3, dtype='f4'), (1, frames, J, 1, 1)),
                  'foot_contacts': np.zeros((1, frames, 4), 'f4')}
        return motion, 12.5, 345.6


class ServerTest(unittest.TestCase):
    def start(self, backend, timeout=server.TIMEOUT_S):
        self.backend = backend
        self.httpd = server.serve(backend, TOKEN, '127.0.0.1', 0, timeout)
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

    def test_main_gives_each_text_model_its_own_embed_cache(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        token = tmp / 'token'
        token.write_text(TOKEN, encoding='utf-8')

        def cache(model, projection='p.safetensors'):
            for name in (model, projection, 'llama-server'):
                (tmp / name).touch()
            backend = mock.Mock(return_value=FakeBackend())
            argv = ['server.py', '--token-file', str(token), '--text-encoder', 'llama', '--text-model', str(tmp / model),
                    '--text-projection', str(tmp / projection), '--llama-server', str(tmp / 'llama-server'),
                    '--embed-cache', str(tmp / 'embed-cache.npz')]
            with mock.patch.object(sys, 'argv', argv), mock.patch.object(server, 'serve'), redirect_stdout(io.StringIO()), \
                    mock.patch.dict(sys.modules, {'backend_ardy': types.SimpleNamespace(ArdyBackend=backend)}):
                server.main()
            return backend.call_args.kwargs['embed_cache']

        self.assertNotEqual(cache('model-q4.gguf'), cache('model-q6.gguf'))
        self.assertNotEqual(cache('Embedding-0.6B'), cache('Embedding-0.8B'))
        self.assertNotEqual(cache('Embedding-0.6B'), cache('Embedding-0.6B', 'other.safetensors'))

    def test_a_text_model_missing_from_an_older_install_stops_the_service_at_start(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        token = tmp / 'token'
        token.write_text(TOKEN, encoding='utf-8')
        text, adapter, translator = tmp / 'Qwen3-Embedding-0.6B', tmp / 'adapter' / 'adapter.safetensors', tmp / 'Qwen3.5-2B-8bit'
        backend = mock.Mock(return_value=FakeBackend())
        argv = ['server.py', '--token-file', str(token), '--text-encoder', 'adapter', '--text-model', str(text),
                '--text-projection', str(adapter), '--translate-model', str(translator)]

        def main():
            with mock.patch.object(sys, 'argv', argv), mock.patch.object(server, 'serve'), redirect_stdout(io.StringIO()), \
                    mock.patch.dict(sys.modules, {'backend_ardy': types.SimpleNamespace(ArdyBackend=backend)}):
                server.main()

        text.mkdir()
        adapter.parent.mkdir()
        adapter.touch()
        with self.assertRaises(SystemExit) as caught:
            main()
        self.assertIn(str(translator), str(caught.exception))
        self.assertIn(str(adapter.parent / 'config.json'), str(caught.exception))
        self.assertIn('setup', str(caught.exception))
        backend.assert_not_called()
        translator.mkdir()
        (adapter.parent / 'config.json').touch()
        main()
        backend.assert_called_once()

    def test_a_text_encoder_option_the_backend_would_ignore_is_refused(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        token = tmp / 'token'
        token.write_text(TOKEN, encoding='utf-8')
        for extra in (['--backend', 'kimodo', '--text-encoder', 'adapter', '--text-model', 'm', '--text-projection', 'p',
                       '--translate-model', 't'],
                      ['--backend', 'ardy', '--text-encoder', 'adapter', '--text-model', 'm', '--text-projection', 'p'],
                      ['--backend', 'kimodo', '--text-model', 'm'], ['--backend', 'kimodo', '--llama-server', 'l'],
                      ['--backend', 'ardy', '--text-projection', 'p'], ['--backend', 'ardy', '--embed-cache', 'c'],
                      ['--text-encoder', 'adapter', '--text-model', 'm', '--text-projection', 'p', '--translate-model', 't',
                       '--llama-server', 'l'],
                      ['--text-encoder', 'adapter', '--text-model', 'm', '--text-projection', 'p', '--translate-model', 't',
                       '--mmap-vocab', 'on'],
                      ['--backend', 'ardy', '--text-idle-s', 'nan'], ['--backend', 'ardy', '--text-idle-s', 'inf']):
            with self.subTest(extra=extra):
                argv = ['server.py', '--token-file', str(token), *extra]
                with mock.patch.object(sys, 'argv', argv), mock.patch.object(server, 'serve'), \
                        mock.patch('sys.stderr', io.StringIO()) as err, redirect_stdout(io.StringIO()), \
                        mock.patch.dict(sys.modules, {'backend_kimodo': types.SimpleNamespace(KimodoBackend=mock.Mock(return_value=FakeBackend()))}), \
                        self.assertRaises(SystemExit) as caught:
                    server.main()
                self.assertEqual(caught.exception.code, 2)
                self.assertIn('text', err.getvalue())

    def test_missing_or_wrong_token_is_401(self):
        self.start(FakeBackend())
        for token in [None, 'wrong', TOKEN+'x']:
            self.assertEqual(self.call('/v1/health', token=token)[0], 401)
            self.assertEqual(self.call('/v1/skeleton', token=token)[0], 401)
            self.assertEqual(self.call('/v1/warm', token=token, raw=b'')[0], 401)
            self.assertEqual(self.call('/v1/generate', {'prompt': 'a', 'seconds': 2}, token=token)[0], 401)
        self.assertEqual(self.backend.requests, [])

    def test_bad_body_is_400(self):
        self.start(FakeBackend())
        bad = [
            {'seconds': 2},
            {'prompt': 'a'*301, 'seconds': 2},
            {'prompt': 'a', 'seconds': 0.5},
            {'prompt': 'a', 'seconds': 2, 'steps': 11},
            {'prompt': 'a', 'seconds': 2, 'seed': -1},
            {'prompt': 'a', 'seconds': 2, 'text_weight': 5.5},
            {'prompt': 'a', 'seconds': 2, 'segments': [{'prompt': 'a', 'seconds': 2}]},
            {'segments': []},
            {'segments': [{'prompt': 'a', 'seconds': 1}]*4},
            {'segments': [{'prompt': 'a', 'seconds': 4}]*3},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'root': [{'t': 3, 'x': 0, 'z': 0}]}},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'effectors': [{'joint': 'Head', 't': 0, 'pos': [0, 1, 0]}]}},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'keyframes': [{'t': 0, 'joints': [[0, 0, 0]], 'rotations': [[[1, 0, 0], [0, 1, 0], [0, 0, 1]]]*J}]}},
            {'prompt': 'a', 'seconds': 2, 'constraints': {'keyframes': [{'t': 3, 'joints': [[0, 0, 0]]*J, 'rotations': [[[1, 0, 0], [0, 1, 0], [0, 0, 1]]]*J}]}},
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

    def test_generated_motion_matches_the_servers_skeleton_and_constraints(self):
        self.start(FakeBackend())
        status, _, raw = self.call('/v1/skeleton')
        self.assertEqual(status, 200)
        skeleton = json.loads(raw)
        self.assertEqual(len(skeleton['names']), J)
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

    def test_segments_and_weights_reach_the_backend_as_one_motion(self):
        self.start(FakeBackend())
        parameters = json.loads(self.call('/v1/health')[2])['parameters']
        self.assertEqual(parameters, {'steps': {'min': 1, 'max': 10, 'default': 4}, 'text_weight': {'min': 0.0, 'max': 5.0, 'default': 2.0},
                                      'path_weight': {'min': 0.0, 'max': 5.0, 'default': 2.0}})
        body = {'segments': [{'prompt': 'A person waves.', 'seconds': 2}, {'prompt': 'A person bows.', 'seconds': 3}], 'text_weight': 3,
                'constraints': {'root': [{'t': 4, 'x': 1, 'z': 0}]}}
        status, _, reply = self.call('/v1/generate', body)
        self.assertEqual(status, 200)
        with np.load(io.BytesIO(reply), allow_pickle=False) as z:
            self.assertEqual(z['posed_joints'].shape, (1, 150, J, 3))
        request, = self.backend.requests
        self.assertEqual((request['segments'], request['weights'], request['root'][0]['frame']),
                         ([('A person waves.', 60), ('A person bows.', 90)], (3.0, 2.0), 120))

    def test_one_runs_one_waits_the_rest_get_503(self):
        gate = threading.Event()
        self.start(FakeBackend(gate))
        self.addCleanup(gate.set)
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
        self.assertEqual([r['segments'][0][0] for r in self.backend.requests], ['first', 'second'])
        self.assertFalse(json.loads(self.call('/v1/health')[2])['busy'])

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
        self.assertEqual((self.httpd.worker.inflight, [r['segments'][0][0] for r in self.backend.requests]), (0, ['first']))

    def test_keyframes_and_style_capabilities_and_passthrough(self):
        class FullBackend(FakeBackend):
            supports_keyframes = True
            styles = ['anime']

        self.start(FullBackend())
        health = json.loads(self.call('/v1/health')[2])
        self.assertEqual((health['capabilities']['keyframes'], health['capabilities']['styles']), (True, ['anime']))
        kf = {'t': 0.5, 'joints': [[0.0, 1.0, 0.0]]*J, 'rotations': [[[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]]*J}
        status, _, _ = self.call('/v1/generate', {'prompt': 'waves', 'seconds': 2, 'seed': 1, 'style': 'anime',
                                                  'constraints': {'keyframes': [kf]}})
        self.assertEqual(status, 200)
        req = self.backend.requests[0]
        self.assertEqual((req['style'], len(req['keyframes']), req['keyframes'][0]['frame']), ('anime', 1, 15))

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

            def warm_text(self):
                return self.text.warm()

        FakeQwen.loads = 0
        self.start(TextBackend())
        status, _, body = self.call('/v1/warm', raw=b'')
        self.assertEqual((status, body), (202, b''))
        gate.set()
        for _ in range(250):
            if self.backend.text.loaded:
                break
            time.sleep(0.02)
        self.assertEqual((self.backend.text.loaded, FakeQwen.loads), (True, 1))


class FakeQwen:
    loads = 0

    def __init__(self):
        type(self).loads += 1

    def embed(self, text):
        return np.full(4096, float(len(text)), np.float32)

    def translate(self, text):
        return 'A person walks to the left.'

    def close(self):
        pass


class TextEncoderTest(unittest.TestCase):
    def setUp(self):
        import text_encoder_mlx
        self.mod = text_encoder_mlx
        FakeQwen.loads = 0
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_a_cached_prompt_does_not_wait_for_a_load(self):
        loading, gate = threading.Event(), threading.Event()

        def slow_load():
            loading.set()
            gate.wait(5)
            return FakeQwen()

        cache = self.mod.EmbedCache(None)
        cache.put('wave', np.ones(4096, np.float32), 'wave')
        lazy = self.mod.LazyTextEncoder(slow_load, idle_s=0, cache=cache)
        warm = threading.Thread(target=lazy.warm, daemon=True)
        warm.start()
        # Cleanups run in reverse: the gate opens, then the load ends here and never counts in a later test.
        self.addCleanup(warm.join, 5)
        self.addCleanup(gate.set)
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
                mock.patch('sys.stderr', io.StringIO()):
            vec = lazy.encode('wave')
            lazy.cache.flush()
        self.assertEqual((float(vec[0]), FakeQwen.loads), (4.0, 1))
        self.assertIsNotNone(lazy.cache.get('wave'))
        self.assertEqual(list(self.tmp.iterdir()), [])

    def test_an_unreadable_cache_file_starts_an_empty_cache(self):
        path = self.tmp / 'embed-cache.npz'
        path.write_bytes(b'not a zip')
        with mock.patch('sys.stderr', io.StringIO()) as err:
            cache = self.mod.EmbedCache(path)
        self.assertEqual(len(cache), 0)
        self.assertIn(str(path), err.getvalue())
        old = self.tmp / 'old.npz'  # vectors without the English they embed
        np.savez(old, prompts=np.array(['wave']), vectors=np.ones((1, 4096), np.float16))
        with mock.patch('sys.stderr', io.StringIO()):
            self.assertEqual(len(self.mod.EmbedCache(old)), 0)

    def test_a_cached_chinese_prompt_still_tells_its_english(self):
        path = self.tmp / 'embed-cache.npz'
        first = self.mod.LazyTextEncoder(FakeQwen, idle_s=0, cache=self.mod.EmbedCache(path))
        first.encode(' 向左走 ')
        first.cache.flush()
        later = self.mod.LazyTextEncoder(FakeQwen, idle_s=0, cache=self.mod.EmbedCache(path))
        self.assertEqual((later.english('向左走'), later.loaded, FakeQwen.loads), ('A person walks to the left.', False, 1))

    def test_a_failed_translation_still_releases_the_loaded_encoder(self):
        class Broken(FakeQwen):
            def translate(self, text):
                raise OSError('translator missing')

        lazy = self.mod.LazyTextEncoder(Broken, idle_s=0.05, cache=self.mod.EmbedCache(None))
        with self.assertRaises(OSError):
            lazy.encode('向左走')
        for _ in range(250):
            if not lazy.loaded:
                break
            time.sleep(0.02)
        self.assertFalse(lazy.loaded)


class AdapterEncoderTest(unittest.TestCase):
    def test_loading_on_mps_hands_the_adapter_file_back_to_the_allocator(self):
        import weakref

        class Tensor:
            def float(self):
                return Tensor()

            def cpu(self):
                return self

        class Module:
            def __getattr__(self, name):
                return lambda *args, **kwargs: self

            def named_parameters(self):
                return iter(())

        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / 'config.json').write_text(json.dumps({'max_length': 8, 'lora': {'lora_alpha': 2, 'r': 1},
                                                     'projector': {'in_dim': 1, 'hidden_dim': 1, 'out_dim': 1}}), encoding='utf-8')
        loaded, freed_first = [], []

        def load_file(path, device):
            weight = Tensor()
            loaded.append(weakref.ref(weight))
            return {'projector.net.0.weight': weight}

        def empty_cache():
            freed_first.append(loaded[-1]() is None)
        layer = lambda *args: Module()  # noqa: E731
        torch = types.SimpleNamespace(bfloat16=None, inference_mode=lambda: (lambda f: f), nn=types.SimpleNamespace(
            Sequential=layer, Linear=layer, LayerNorm=layer, GELU=layer, Identity=layer),
            mps=types.SimpleNamespace(empty_cache=empty_cache))
        model = types.SimpleNamespace(from_pretrained=lambda *args, **kwargs: Module())
        self.enterContext(mock.patch.dict(sys.modules, {
            'torch': torch, 'safetensors': types.ModuleType('safetensors'), 'safetensors.torch': types.SimpleNamespace(load_file=load_file),
            'transformers': types.SimpleNamespace(AutoModel=model, AutoTokenizer=model)}))
        sys.modules.pop('text_encoder_adapter', None)
        self.addCleanup(sys.modules.pop, 'text_encoder_adapter', None)
        import text_encoder_adapter
        text_encoder_adapter.AdapterEncoder(tmp, tmp / 'adapter.safetensors', None, 'cpu')
        self.assertEqual(freed_first, [])
        text_encoder_adapter.AdapterEncoder(tmp, tmp / 'adapter.safetensors', None, 'mps')
        self.assertEqual(freed_first, [True])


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

    def test_a_download_that_does_not_match_its_sha256_is_deleted_and_fails(self):
        import hashlib
        dest = self.dir / 'model.gguf'
        with self.serve({'https://x/model.gguf': b'weights'}), redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as caught:
                self.setup.fetch('https://x/model.gguf', dest, sha256=hashlib.sha256(b'other').hexdigest())
            self.assertIn('sha256', str(caught.exception))
            self.assertEqual(list(self.dir.iterdir()), [])
            self.setup.fetch('https://x/model.gguf', dest, sha256=hashlib.sha256(b'weights').hexdigest())
        self.assertEqual(dest.read_bytes(), b'weights')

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

    def test_setup_mac_converts_the_translator_from_a_checked_download_at_the_pinned_revision(self):
        import setup_mac
        models = self.dir.resolve() / 'models'
        (self.dir / 'venv' / 'bin').mkdir(parents=True)
        (self.dir / 'venv' / 'bin' / 'python3').touch()
        mlx = models / 'Qwen3.5-2B-8bit'
        (mlx.with_name(mlx.name + '.part') / 'stale').mkdir(parents=True)
        fetched, files, commands = [], [], []

        def fetch_hf_repo(repo, revision, dest):
            fetched.append((repo, revision, dest))
            (dest / 'config.json').parent.mkdir(parents=True, exist_ok=True)
            (dest / 'config.json').write_text('{}', encoding='utf-8')

        def fetch_hf(repo, revision, name, dest):
            files.append((repo, revision, name, dest))

        def run(step, command, **kwargs):
            # mlx_lm convert refuses an existing directory
            commands.append((step, command))
            if step == 'translator':
                Path(command[5]).mkdir()

        with mock.patch.object(sys, 'argv', ['setup_mac.py', str(self.dir)]), \
                mock.patch.object(sys, 'platform', 'darwin'), mock.patch.object(sys, 'version_info', (3, 12)), \
                mock.patch.object(setup_mac.os, 'uname', lambda: types.SimpleNamespace(machine='arm64')), \
                mock.patch.object(self.setup, 'fetch_hf_repo', fetch_hf_repo), \
                mock.patch.object(self.setup, 'fetch_hf', fetch_hf), \
                mock.patch.object(self.setup, 'run', run), \
                redirect_stdout(io.StringIO()):
            setup_mac.main()
        source = models / 'Qwen3.5-2B'
        self.assertIn((*setup_mac.TRANSLATOR, source), fetched)
        self.assertIn((*setup_mac.EMBEDDING, models / 'Qwen3-Embedding-0.6B'), fetched)
        self.assertIn((*setup_mac.ADAPTER, 'adapter.safetensors', models / 'kimodo-qwen3-0.6b-adapter' / 'adapter.safetensors'), files)
        translator = next(command for step, command in commands if step == 'translator')
        self.assertIn(str(source), translator)
        self.assertNotIn(setup_mac.TRANSLATOR[0], translator)
        self.assertNotIn(str(mlx), translator)
        self.assertFalse(source.exists())
        self.assertEqual([p.name for p in models.iterdir() if p.name.endswith('.part')], [])
        self.assertEqual(list(mlx.iterdir()), [])

class BothBackendTest(unittest.TestCase):
    """Which model makes a motion while the service holds both."""

    def test_acts_on_the_spot_or_in_a_row_go_to_kimodo_and_routes_to_ardy(self):
        made = []

        class Ardy:
            model_name = 'A'

            def __init__(self, device, **options):
                pass

            def _encode(self, prompt):
                return prompt

            def english(self, prompt):
                return {'向左走': 'A person walks to the left.'}.get(prompt, prompt)

            def generate(self, segments, seed, steps, *rest):
                made.append(('ardy', steps))
                return None, 1.0, 2.0

        class Kimodo:
            model_name, min_steps, max_steps = 'K', 10, 100

            def __init__(self, device, half, fast_sampler, encode, english):
                self.encode, self.english, self.fast_sampler = encode, english, fast_sampler

            def generate(self, segments, seed, steps, *rest):
                made.append(('kimodo', steps))
                return None, 1.0, 2.0

        with mock.patch.dict(sys.modules, {'backend_ardy': types.SimpleNamespace(ArdyBackend=Ardy),
                                           'backend_kimodo': types.SimpleNamespace(KimodoBackend=Kimodo)}):
            sys.modules.pop('backend_both', None)
            from backend_both import BothBackend
        self.addCleanup(sys.modules.pop, 'backend_both', None)
        both = BothBackend('mps')
        self.assertEqual((both.kimodo.encode('x'), both.kimodo.english('向左走'), both.fast_sampler),
                         ('x', 'A person walks to the left.', True))
        start, there = {'frame': 0, 'x': 0, 'z': 0, 'yaw': 0}, {'frame': 60, 'x': 1, 'z': 0, 'yaw': None}
        for prompts, steps, root, keyframes, want in (
                (['A person waves her hand.'], 8, [], (), ('kimodo', 25)),
                (['向左走'], 8, [], (), ('ardy', 8)),
                (['A person turns left.'], 8, [], (), ('ardy', 8)),
                (['A person turns to the left.'], 8, [], (), ('ardy', 8)),
                (['A person runs in place lifting her knees high.'], 8, [], (), ('kimodo', 25)),
                (['A person turns a page of a book.'], 1, [start], (), ('kimodo', 10)),
                (['A person stirs a pot.'], 60, [], (), ('kimodo', 100)),
                (['A person walks to the left.'], 8, [], (), ('ardy', 8)),
                (['A person turns around.'], 8, [], (), ('ardy', 8)),
                (['A person stretches their spine.'], 8, [], (), ('kimodo', 25)),
                (['A person runs a hand through their hair.'], 8, [], (), ('kimodo', 25)),
                (['A person is spinning and running to the door.'], 8, [], (), ('ardy', 8)),
                (['A person stumbled forward.'], 8, [], (), ('ardy', 8)),
                (['A person waves.', 'A person walks forward.'], 8, [start], (), ('kimodo', 25)),
                (['A person walks forward.', 'A person bows.'], 8, [start, there], (), ('ardy', 8)),
                (['A person waves.'], 8, [start, there], (), ('ardy', 8)),
                (['A person waves.'], 8, [], ({},), ('ardy', 8)),
                ([''], 8, [], (), ('ardy', 8))):
            with self.subTest(prompts=prompts, root=root):
                both.generate([(p, 60) for p in prompts], 1, steps, (2., 2.), root, [], keyframes)
                self.assertEqual(made.pop(), want)
        # A prompt not yet cached loads the text encoder, translates and embeds while the route is picked.
        Ardy.english = lambda self, prompt: time.sleep(0.05) or prompt
        for prompt, model in (('A person waves.', 'kimodo'), ('A person walks to the left.', 'ardy')):
            with self.subTest(prompt=prompt):
                _, encode_ms, generate_ms = both.generate([(prompt, 60)], 1, 8, (2., 2.), [], [], ())
                self.assertEqual(made.pop()[0], model)
                self.assertGreaterEqual(encode_ms, 51.0)
                self.assertEqual(generate_ms, 2.0)


class ReadLoraTest(unittest.TestCase):
    def test_a_lora_without_a_base_checkpoint_hash_loads(self):
        # backend_kimodo needs torch and kimodo to import; read_lora is taken from its source with pickle as torch.load.
        import ast
        import pickle
        path = Path(__file__).resolve().parents[1] / 'backend_kimodo.py'
        node = next(n for n in ast.parse(path.read_text(encoding='utf-8')).body if getattr(n, 'name', None) == 'read_lora')
        torch = types.SimpleNamespace(load=lambda f, map_location, weights_only: pickle.load(f))
        ns = {'Path': Path, 'io': io, 'torch': torch}
        exec(compile(ast.Module([node], []), str(path), 'exec'), ns)
        lora = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'lora.pt'
        lora.write_bytes(pickle.dumps({'config': {'name': 'style', 'rank': 8}, 'tensors': {'a.A': [1]}}))
        self.assertEqual(ns['read_lora'](lora), ({'name': 'style', 'rank': 8}, {'a.A': [1]}))


class SegmentFramesTest(unittest.TestCase):
    def test_parts_that_last_ten_seconds_together_are_not_rounded_past_them(self):
        parts = [{'prompt': 'A person waves.', 'seconds': s} for s in (3.32, 3.32, 3.36)]
        segments = server.parse_generate({'segments': parts}, FakeBackend(), 8)['segments']
        self.assertEqual([n for _, n in segments], [100, 99, 101])

    def test_a_key_at_the_end_asked_for_is_in_the_motion_though_its_frames_end_earlier(self):
        parts = [{'prompt': 'A person walks.', 'seconds': 2.1}, {'prompt': 'A person bows.', 'seconds': 2.2}]
        got = server.parse_generate({'segments': parts, 'constraints': {'root': [{'t': 4.3, 'x': 1, 'z': 0}]}}, FakeBackend(), 8)
        self.assertEqual(got['root'][0]['frame'], 128)
        server.parse_generate({'prompt': 'A person walks.', 'seconds': 2.01, 'constraints': {'root': [{'t': 2.01, 'x': 1, 'z': 0}]}}, FakeBackend(), 8)
        parts = [{'prompt': 'A person walks.', 'seconds': 1.2}, {'prompt': 'A person bows.', 'seconds': 1.4}]
        got = server.parse_generate({'segments': parts, 'constraints': {'root': [{'t': 2.6, 'x': 1, 'z': 0}]}}, FakeBackend(), 8)
        self.assertEqual(got['root'][0]['frame'], 77)


class ActsTest(unittest.TestCase):
    def test_an_act_in_place_does_not_travel_and_a_turn_goes_to_the_route_model(self):
        import acts
        for text, travels, goes in (('A person walks to the left.', True, True),
                                    ('A person runs in place lifting her knees high.', False, False),
                                    ('A person jogs on the spot with high knees.', False, False),
                                    ('A person turns around in place.', False, True),
                                    ('A person turns left.', False, True),
                                    ('A person turns to the left.', False, True),
                                    ('A person waves.', False, False),
                                    ('A person jogs in place.', False, False),
                                    ('A person marches on the spot.', False, False),
                                    ('A person walks forward then stretches in place.', True, True),
                                    ('A person is running with hands on hips.', True, True),
                                    ('A person runs fingers through their hair.', False, False),
                                    ('A person runs her hands through their hair.', False, False)):
            with self.subTest(text=text):
                self.assertEqual((acts.travels(text), acts.goes(text)), (travels, goes))


class PartsTest(unittest.TestCase):
    """make_parts over numpy stand-ins for torch and the model, whose parts move 4 m along x in 120 frames: the root keys
    and effector placements each part is held to."""

    def setUp(self):
        class Array(np.ndarray):
            def float(self):
                return self

        self.arr = arr = lambda x: np.asarray(x, dtype=float).view(Array)  # noqa: E731
        torch = types.SimpleNamespace(zeros=lambda *shape, device=None: arr(np.zeros(shape)), arange=np.arange, atan2=np.arctan2,
                                      tensor=lambda x, device=None: np.asarray(x), cat=lambda xs, axis: arr(np.concatenate(xs, axis)),
                                      linspace=lambda a, b, n, device=None: arr(np.linspace(a, b, n)))
        self.enterContext(mock.patch.dict(sys.modules, {
            'torch': torch, 'safetensors': types.SimpleNamespace(safe_open=None), 'safetensors.torch': types.SimpleNamespace(load_file=None),
            'transformers': types.SimpleNamespace(AutoModel=None, AutoTokenizer=None)}))
        sys.modules.pop('backend_common', None)
        import backend_common
        self.common = backend_common

    def held(self, segments, root=(), effectors=(), keyframes=(), english=None):
        """[(root keys (frame, x), effector placement x)] of each part."""
        arr, common = self.arr, self.common

        class Rep:
            def inverse(self, x, is_normalized):  # feature 0 is the root's x
                x = np.asarray(x)[0]
                ground = np.stack([x[:, 0], np.zeros(len(x)), np.zeros(len(x))], -1)
                return {'posed_joints': arr(np.zeros((1, len(x), J, 3))), 'global_rot_mats': arr(np.zeros((1, len(x), J, 3, 3))),
                        'smooth_root_pos': arr(ground[None])}

            def create_conditions_from_constraints_batched(self, held, total, to_normalize, device):
                return arr(np.zeros((1, int(total[0]), 4))), arr(np.ones((1, int(total[0]), 4)))

            def translate_2d(self, x, ground):
                return x

            def normalize(self, x):
                return x

            unnormalize = normalize

        class Backend:
            device, sk, model = 'cpu', None, types.SimpleNamespace(motion_rep=Rep())

            def __init__(self):
                self.held = []

            def english(self, prompt):
                return (english or {}).get(prompt, prompt)

            def _root(self, keys):
                self.held.append(([(k['frame'], round(k['x'], 3)) for k in keys], []))
                return []

            def _effector(self, effector, keys):
                self.held[-1][1].append(round(common.placement(keys, effector['frame'])[0], 3))
                return 'effector'

            def _keyframes(self, keys):
                return ['keyframe'] if keys else []

            def _placed(self, constraint):
                return constraint

            def _part(self, feat, frames, *rest):
                out = np.zeros((1, frames, 4))
                out[0, :, 0] = np.arange(frames)*4/119
                return arr(out)

        cs = types.SimpleNamespace(FullBodyConstraintSet=lambda *a, **k: 'joined', EndEffectorConstraintSet=lambda *a, **k: 'joined',
                                   compute_global_heading=lambda pos, sk: np.array([[1.0, 0.0]]))
        backend = Backend()
        common.make_parts(backend, cs, segments, ['feat']*len(segments), 8, (2., 2.), list(root), list(effectors), list(keyframes))
        return backend.held

    def test_an_act_on_the_spot_after_a_walk_stands_from_its_first_second_to_its_last_frame(self):
        for frames, want in ((30, [34]), (45, [35, 49]), (60, [35, 64]), (90, [35, 65, 94])):
            with self.subTest(frames=frames):
                held = self.held([('A person walks forward.', 60), ('A person waves.', frames)])
                self.assertEqual([f for f, _ in held[1][0]], want)
                self.assertEqual({x for _, x in held[1][0]}, {2.387})
        held = self.held([('A person walks forward.', 60), ('A person runs in place lifting her knees high.', 60)])
        self.assertEqual([f for f, _ in held[1][0]], [35, 64])

    def test_an_act_that_goes_on_in_chinese_is_not_held_where_the_walk_stopped(self):
        held = self.held([('A person walks forward.', 60), ('向左走', 60)], english={'向左走': 'A person walks to the left.'})
        self.assertEqual(held[1][0], [])

    def test_a_full_body_or_hips_key_is_the_only_place_given_for_its_part(self):
        body = {'frame': 90, 'joints': [[0, 0, 0]]*J, 'rotations': [np.eye(3).tolist()]*J}
        self.assertEqual(self.held([('A person walks forward.', 60), ('A person waves.', 60)], keyframes=[body])[1][0], [])
        hips = {'joint': 'Hips', 'frame': 90, 'pos': [2.4, 1.0, 0.0]}
        self.assertEqual(self.held([('A person walks forward.', 60), ('A person waves.', 60)], effectors=[hips])[1][0], [])
        hand = {'joint': 'RightHand', 'frame': 90, 'pos': [2.6, 1.2, 0.0]}
        held = self.held([('A person walks forward.', 60), ('A person waves.', 60)], effectors=[hand])
        self.assertEqual(held[1], ([(35, 2.387), (64, 2.387)], [2.387]))

    def test_a_hand_target_is_placed_on_the_whole_route_in_every_part(self):
        route = [{'frame': 0, 'x': 0., 'z': 0., 'yaw': None}, {'frame': 119, 'x': 4., 'z': 0., 'yaw': None}]
        hands = [{'joint': 'RightHand', 'frame': f, 'pos': [1.0, 1.0, 0.0]} for f in (30, 90)]
        held = self.held([('A person walks forward.', 60), ('A person walks forward.', 60)], root=route, effectors=hands)
        self.assertEqual([placed for _, placed in held], [[1.008], [3.025]])


if __name__ == '__main__':
    unittest.main()
