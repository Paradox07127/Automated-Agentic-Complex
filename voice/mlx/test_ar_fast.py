"""FastAR against the vendored Text2SemanticDecoder on a random 3-block decoder of the real width: teacher-forced
logits per step, and a greedy decode through the compiled step. Needs an Apple GPU and requirements.lock;
run from voice/mlx: python -m unittest test_ar_fast"""
import unittest

import mlx.core as mx
import numpy as np

from ar_fast import NEG, FastAR
from gsvmlx.gpt.t2s import Text2SemanticDecoder

D, HEADS, LAYERS, VOCAB, PHONES, FFN = 512, 16, 3, 1025, 732, 2048


def random_decoder(seed):
    rng = np.random.default_rng(seed)
    r = lambda *shape: mx.array((rng.standard_normal(shape) * 0.05).astype(np.float32)).astype(mx.float16)
    params = {"ar_text_embedding": r(PHONES, D), "ar_audio_embedding": r(VOCAB, D), "bert_proj.weight": r(D, 1024),
              "bert_proj.bias": r(D), "ar_text_position.alpha": mx.ones((1,), mx.float16),
              "ar_audio_position.alpha": mx.ones((1,), mx.float16), "ar_predict_layer.weight": r(VOCAB, D)}
    for b in range(LAYERS):
        params |= {f"block.{b}.qkv_w": r(3 * D, D), f"block.{b}.qkv_b": r(3 * D), f"block.{b}.out_w": r(D, D),
                   f"block.{b}.out_b": r(D), f"block.{b}.norm1.g": mx.ones((D,), mx.float16),
                   f"block.{b}.norm1.b": r(D), f"block.{b}.mlp1.w": r(FFN, D), f"block.{b}.mlp1.b": r(FFN),
                   f"block.{b}.mlp2.w": r(D, FFN), f"block.{b}.mlp2.b": r(D),
                   f"block.{b}.norm2.g": mx.ones((D,), mx.float16), f"block.{b}.norm2.b": r(D)}
    config = {"model": {"hidden_dim": D, "embedding_dim": D, "head": HEADS, "n_layer": LAYERS, "vocab_size": VOCAB,
                        "phoneme_vocab_size": PHONES, "EOS": VOCAB - 1}, "data": {"max_sec": 54}}
    gpt = Text2SemanticDecoder(config).load(params)
    mx.eval(params)
    return gpt


class FastARTest(unittest.TestCase):
    def setUp(self):
        self.gpt = random_decoder(0)
        rng = np.random.default_rng(1)
        self.phones = mx.array(rng.integers(0, PHONES, (1, 40)), mx.int32)
        self.bert = mx.array(rng.standard_normal((1, 1024, 40)).astype(np.float32) * 0.1)
        self.prompt = mx.array(rng.integers(0, VOCAB - 1, (1, 60)), mx.int32)
        self.forced = [int(v) for v in rng.integers(0, VOCAB - 1, 30)]

    def test_teacher_forced_logits_match(self):
        gpt, far, (xl, pl) = self.gpt, FastAR(self.gpt), (40, 60)
        src = xl + pl
        xr = mx.concatenate([mx.zeros((xl, xl)), mx.full((xl, pl), NEG)], axis=1)
        yr = mx.concatenate([mx.zeros((pl, xl)), mx.triu(mx.full((pl, pl), NEG), k=1)], axis=1)
        mask = mx.concatenate([xr, yr], axis=0)[None, None]
        y = gpt.ar_audio_position.full(gpt.ar_audio_embedding[self.prompt])
        out = mx.concatenate([gpt._text_embed(self.phones, self.bert), y], axis=1)
        ks, vs, kvs = [], [], []
        for b in gpt.blocks:
            out, k, v = b.run(out, None, mask, None, None, prefill=True)
            ks.append(k)
            vs.append(v)
            kv = mx.stack([k[0], v[0]]).reshape(2, src, far.h, far.hd).transpose(0, 2, 1, 3).astype(mx.float32)
            kvs.append(mx.slice_update(mx.zeros((2, far.h, 256, far.hd), mx.float32), kv, mx.array(0), axes=(2,)))
        mx.eval(kvs)
        for i, t in enumerate(self.forced):
            o = gpt.ar_audio_position.step(gpt.ar_audio_embedding[mx.array([[t]])], pl + i)
            for bi, b in enumerate(gpt.blocks):
                o, ks[bi], vs[bi] = b.run(o, None, None, ks[bi], vs[bi], prefill=False)
            want = np.array(o[:, -1] @ gpt.ar_predict_layer_w.astype(o.dtype).T, np.float32)
            x = (gpt.ar_audio_embedding[mx.array([t])].astype(mx.float32)
                 + gpt.ar_audio_position.alpha * far.pe[pl + i])[None]
            for bi, b in enumerate(gpt.blocks):
                x = far._block(b, x, kvs[bi], mx.array(src + i))
            got = np.array(x[:, 0] @ far.predict32.T, np.float32)
            self.assertLess(np.abs(got - want).max() / np.abs(want).max(), 2e-3, f"step {i}")
            self.assertEqual(np.argmax(got), np.argmax(want), f"step {i}")

    def test_greedy_decode_matches(self):
        got = np.array(FastAR(self.gpt).infer(self.phones, self.bert, self.prompt, top_k=1, early_stop_num=60))[0]
        want = np.array(self.gpt.infer(self.phones, self.bert, self.prompt, top_k=1, early_stop_num=60))[0]
        self.assertGreater(len(want), 10)
        np.testing.assert_array_equal(got, want[:-1])  # the vendored infer keeps the stopping step's token


if __name__ == "__main__":
    unittest.main()
