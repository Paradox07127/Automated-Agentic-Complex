"""The engine's compiled vocoder graphs stay bounded, and a replaced or unloaded AR is freed at once."""
import gc
import types
import unittest
from unittest import mock
import weakref

import mlx.core as mx
import numpy as np

import engine
from ar_fast import FastAR
from engine import Engine
from gsvmlx.pipeline import denorm_spec
from gsvmlx.sovits.models_v1v2 import Generator

CFG = (15, 1.0, 1.0, 1.35)
REF = {"ge": None, "fea_ref": None, "mel2": None}


class CountingGenerator(Generator):
    """A tiny HiFi-GAN that counts its traces: mx.compile calls it once per new input shape."""
    traces = 0

    def __call__(self, x, g=None):
        self.traces += 1
        return super().__call__(x, g)


def tiny_vocoder():
    voc = CountingGenerator(4, "1", [3], [[1, 3, 5]], [2], 8, [4])
    rng = np.random.default_rng(0)
    for _, m in voc.named_modules():
        for name in ("weight", "bias"):
            if isinstance(getattr(m, name, None), mx.array):
                setattr(m, name, mx.array(rng.standard_normal(getattr(m, name).shape).astype(np.float32) * 0.3))
    return voc


def fake_gpt():
    return types.SimpleNamespace(blocks=[], num_head=1, model_dim=1, EOS=0, ar_predict_layer_w=mx.zeros((2, 1)),
                                 ar_audio_position=types.SimpleNamespace(pe=mx.zeros((1, 4, 1))))


def bare_engine():
    e = Engine.__new__(Engine)
    e.log = lambda msg: None
    e._unload()
    return e


class VocoderGraphsTest(unittest.TestCase):
    def speak(self, e, frames):
        mel = mx.array(np.random.default_rng(frames).uniform(-1, 1, (1, 4, frames)).astype(np.float32))
        with mock.patch.object(engine, "synthesize_v5_mel", lambda *a, **k: mel):
            audio = e._synth(REF, mx.zeros((1, 4), mx.int32), [1], 1.0, 4, 0.0, None)
        np.testing.assert_array_equal(audio, np.array(e.voc.infer(denorm_spec(mel)), np.float32)[0, 0])

    def test_a_length_64_newer_lengths_ago_is_compiled_again_and_a_recent_one_is_reused(self):
        e = bare_engine()
        e.voc, e.sov = tiny_vocoder(), types.SimpleNamespace(decode_encp=lambda *a, **k: (None, None))
        for frames in range(10, 75):
            self.speak(e, frames)
        traces = e.voc.traces
        self.speak(e, 74)
        self.assertEqual(e.voc.traces, traces, "a recent length must reuse its graph")
        self.speak(e, 10)
        self.assertEqual(e.voc.traces, traces + 1, "the graph of a length 64 newer lengths ago must be gone")


class ArReleaseTest(unittest.TestCase):
    def assert_freed(self, ref, act):
        gc.disable()
        try:
            act()
            self.assertIsNone(ref(), "the old AR must not wait for a full GC")
        finally:
            gc.enable()

    def test_unload_frees_the_ar_whose_compiled_steps_close_over_it(self):
        e = bare_engine()
        e.gpt = FastAR(fake_gpt())
        e.gpt._step_fn(256, CFG)
        ref = weakref.ref(e.gpt)
        self.assert_freed(ref, e._unload)

    def test_a_voice_switch_frees_the_previous_ar(self):
        e = bare_engine()
        e.loaded = True
        with mock.patch.object(engine, "load_ar", lambda path: fake_gpt()), \
                mock.patch.object(FastAR, "warm", lambda self, cfg: self._step_fn(256, cfg)):
            e._switch("a", "a.gguf")
            ref = weakref.ref(e.gpt)
            self.assert_freed(ref, lambda: e._switch("b", "b.gguf"))
            self.assertEqual(e.voice_ar, ("b", "b.gguf"))


if __name__ == "__main__":
    unittest.main()
