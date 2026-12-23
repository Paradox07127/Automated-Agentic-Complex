"""The compiled MLX decoder's greedy output on a fixed random decoder."""
import unittest

import mlx.core as mx
import numpy as np

from ar_fast import FastAR
from gsvmlx.gpt.t2s import Text2SemanticDecoder

D, HEADS, LAYERS, VOCAB, PHONES, FFN = 512, 16, 3, 1025, 732, 2048
# The vendored reference decoder's greedy tokens for random_decoder(0) and the inputs in setUp.
WANT = [767, 68, 1019, 739, 765, 461, 379, 389, 869, 694, 840, 640, 1019, 1019, 68, 714, 581, 767, 68, 1008, 68, 68,
        835, 456, 765, 781, 68, 68, 68, 68, 68, 410, 164, 910, 161, 124, 5, 449, 338, 672, 91, 1019, 68, 68, 238, 765,
        765, 68, 68, 457, 765, 765, 765, 482, 515, 68, 68, 68, 68, 68]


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
                        "phoneme_vocab_size": PHONES, "EOS": VOCAB - 1}}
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
        np.testing.assert_array_equal(got, WANT)

    def test_compiled_steps_keep_only_the_latest_four(self):
        ar = FastAR(self.gpt)
        cfgs = [(k, 1.0, 1.0, 1.35) for k in range(1, 7)]
        first = ar._step_fn(1792, cfgs[0])
        for cfg in cfgs[1:]:
            ar._step_fn(1792, cfg)
            self.assertLessEqual(len(ar._steps), 4)
        self.assertIsNot(ar._step_fn(1792, cfgs[0]), first, "the oldest compiled step was kept")
        self.assertIs(ar._step_fn(1792, cfgs[-1]), ar._step_fn(1792, cfgs[-1]), "a recent step was compiled again")


if __name__ == "__main__":
    unittest.main()
