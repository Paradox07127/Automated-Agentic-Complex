import json
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fake_llama_server  # noqa: E402
import text_encoder_llama  # noqa: E402
from text_encoder_mlx import MAX_TOKENS, TRANSLATE_SYSTEM, EmbedCache, LazyTextEncoder  # noqa: E402

FAKE = Path(__file__).resolve().parent / 'fake_llama_server.py'
HIDDEN = fake_llama_server.HIDDEN
REAL_POPEN = subprocess.Popen


class LlamaEncoderTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.model = self.tmp / 'Qwen3-8B-Q4_K_M.gguf'
        # Ones / HIDDEN: every output element is the mean token id, so a vector tells which text was embedded.
        self.proj = {'weight': np.full((4096, HIDDEN), 1.0 / HIDDEN, np.float32), 'bias': np.zeros(4096, np.float32)}
        self.enterContext(mock.patch.dict(sys.modules, {
            'safetensors': types.ModuleType('safetensors'),
            'safetensors.numpy': types.SimpleNamespace(load_file=lambda path: self.proj)}))
        self.procs = []

        def popen(command, **kwargs):
            # The fake llama-server takes the real command's arguments; only the executable differs.
            proc = REAL_POPEN([sys.executable, '-I', str(FAKE), *command[1:]], **kwargs)
            self.procs.append(proc)
            self.addCleanup(lambda: (proc.kill(), proc.wait()))
            return proc

        self.enterContext(mock.patch.object(text_encoder_llama.subprocess, 'Popen', popen))

    def lazy(self, idle_s=0, cache=None, clock=None):
        load = lambda: text_encoder_llama.start('llama-server', self.model, self.tmp / 'p.safetensors')  # noqa: E731
        lazy = LazyTextEncoder(load, idle_s, cache if cache is not None else EmbedCache(None),
                               **({'clock': clock} if clock else {}))
        self.addCleanup(lambda: lazy._encoder and lazy._encoder.close())
        return lazy

    def requests(self, path):
        log = Path(str(self.model) + '.log')
        lines = log.read_text(encoding='utf-8').splitlines() if log.exists() else []
        return [r['doc'] for r in map(json.loads, lines) if r['path'] == path]

    def test_only_a_prompt_with_chinese_is_translated_before_it_is_embedded(self):
        lazy = self.lazy()
        english = np.mean([ord(c) for c in fake_llama_server.ENGLISH])
        self.assertAlmostEqual(float(lazy.encode(' 挥手 ')[7]), english, delta=0.1)
        chats = self.requests('/v1/chat/completions')
        self.assertEqual(len(chats), 1)
        self.assertEqual(chats[0]['messages'][0], {'role': 'system', 'content': TRANSLATE_SYSTEM})
        self.assertEqual(chats[0]['messages'][-1], {'role': 'user', 'content': '挥手'})
        self.assertEqual(self.requests('/tokenize')[-1]['content'], fake_llama_server.ENGLISH)

        self.assertAlmostEqual(float(lazy.encode('A person nods.')[0]), np.mean([ord(c) for c in 'A person nods.']), delta=0.1)
        self.assertAlmostEqual(float(lazy.encode('wave 挥手')[0]), english, delta=0.1)
        self.assertEqual([c['messages'][-1]['content'] for c in self.requests('/v1/chat/completions')], ['挥手', 'wave 挥手'])
        self.assertEqual(len(self.procs), 1)  # translation and embedding share one llama-server

    def test_a_cached_prompt_starts_no_llama_server(self):
        cache = EmbedCache(self.tmp / 'embed-cache.npz')
        cache.put('挥手', np.ones(4096, np.float32))
        lazy = self.lazy(cache=EmbedCache(self.tmp / 'embed-cache.npz'))
        np.testing.assert_array_equal(lazy.encode('挥手'), np.ones(4096, np.float16))
        self.assertEqual((self.procs, lazy.loaded), ([], False))

    def test_the_idle_release_ends_llama_server_and_the_next_miss_starts_it_again(self):
        now = [100.0]
        lazy = self.lazy(idle_s=20, clock=lambda: now[0])
        lazy.encode('wave')
        self.assertEqual([p.poll() for p in self.procs], [None])
        now[0] = 121.0
        self.assertTrue(lazy.release_if_idle())
        self.assertIsNotNone(self.procs[0].poll())
        lazy.encode('sit down')
        self.assertEqual([p.poll() is None for p in self.procs], [False, True])

    def test_per_token_hidden_states_are_mean_pooled_through_the_projection(self):
        rng = np.random.default_rng(0)
        self.proj = {'weight': rng.standard_normal((4096, HIDDEN)).astype(np.float32),
                     'bias': rng.standard_normal(4096).astype(np.float32)}
        rows = rng.standard_normal((MAX_TOKENS, HIDDEN)).astype(np.float32)
        tokens, sent = [list(range(MAX_TOKENS + 40))], []

        def post(path, doc):
            if path == '/tokenize':
                return {'tokens': tokens[0]}
            sent.append(doc['content'])
            return [{'index': 0, 'embedding': rows[:len(doc['content'])].tolist()}]

        enc = text_encoder_llama.LlamaQwen3Encoder(post, 'p.safetensors')
        vec = enc.embed('a long prompt')
        self.assertEqual((vec.shape, sent[0]), ((4096,), list(range(MAX_TOKENS))))
        np.testing.assert_allclose(vec, rows.mean(0) @ self.proj['weight'].T + self.proj['bias'], rtol=1e-5, atol=1e-5)

        tokens[0] = []
        self.assertEqual(enc.embed('').shape, (4096,))
        self.assertEqual(sent[1], [text_encoder_llama.EOS])

        tokens[0] = [1, 2, 3]
        rows = rows[:, :HIDDEN - 1]  # hidden states of another model than the projection's
        with self.assertRaises(ValueError):
            enc.embed('wave')


if __name__ == '__main__':
    unittest.main()
