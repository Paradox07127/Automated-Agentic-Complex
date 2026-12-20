"""Compare the compiled MLX decoder's greedy output to the reference decoder."""
import unittest

import mlx.core as mx
import numpy as np

from ar_fast import FastAR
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

    def test_greedy_decode_matches(self):
        got = np.array(FastAR(self.gpt).infer(self.phones, self.bert, self.prompt, top_k=1, early_stop_num=60))[0]
        want = np.array(self.gpt.infer(self.phones, self.bert, self.prompt, top_k=1, early_stop_num=60))[0]
        self.assertGreater(len(want), 10)
        np.testing.assert_array_equal(got, want[:-1])  # the vendored infer keeps the stopping step's token


if __name__ == "__main__":
    unittest.main()
