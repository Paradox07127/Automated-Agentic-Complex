"""What one request leaves behind in the engine, with stand-ins for the models."""
import json
import os
import tempfile
import threading
import unittest

import numpy as np

import engine
from engine import SR, Engine


def request(text, **values):
    return {"text": text, "text_lang": "zh", "voice": "a", "seed": 1, "ref_audio_path": "r", "prompt_text": "",
            "prompt_lang": "zh", "fragment_interval": 0.3, **values}


class Stub(Engine):
    """Speaks 0.1 s for each segment of the voice "a"."""

    def __init__(self, models_dir="", idle_unload_s=0):
        self.logged = []
        super().__init__(models_dir, ("127.0.0.1", 1), idle_unload_s, self.logged.append)

    def voices(self):
        return {"a": "a.gguf"}

    def _load(self):
        pass

    def _switch(self, name, ar):
        pass

    def ref_prep(self, *args):
        return {}

    def g2p(self, text, lang):
        return {}

    def segment(self, ref, text, p, timing, g2p=None):
        return np.full(SR // 10, 0.1, np.float32)


class EngineRequestTest(unittest.TestCase):
    def test_a_pause_shorter_than_one_sample_yields_no_empty_audio(self):
        # An empty chunk is the end of a chunked reply: the segments after it would be lost.
        audio = list(Stub().synth_stream(request("今天很好。明天也很好。", fragment_interval=1e-6), {}))
        self.assertEqual([len(a) for a in audio], [SR // 10] * 2)

    def test_a_reply_cut_short_leaves_no_phoneme_work_to_the_next_request(self):
        asked, release = [], threading.Event()

        class Slow(Stub):
            def g2p(self, text, lang):
                asked.append(text)
                release.wait(10)
                return {}

        stub = Slow()
        stream = stub.synth_stream(request("今天很好。明天也很好。后天也很好。大后天也很好。"), {})
        next(stream)
        stream.close()
        release.set()
        stub._g2p.submit(int).result(10)
        self.assertEqual(asked, ["今天很好。"])

    def test_without_a_voice_nothing_is_loaded(self):
        class Empty(Stub):
            def _load(self):
                raise AssertionError("loaded the base models")

        with self.assertRaisesRegex(RuntimeError, "no voice loaded"):
            next(Empty().synth_stream(request("今天很好。", voice=""), {}))


class EngineModelsTest(unittest.TestCase):
    def test_a_failed_load_or_warm_up_releases_the_models_and_is_tried_again(self):
        warmed = []

        def no_memory(*paths):
            raise RuntimeError("no memory")

        class Cold(Stub):
            _load = Engine._load

            def _warm(self):
                warmed.append(self.bert)
                if len(warmed) == 1:
                    raise RuntimeError("no memory")

        stub, base = Cold(), engine.base_gguf
        loaders = {name: getattr(base, name) for name in ("load_bert", "load_sovits", "load_vocoder")}
        self.addCleanup(lambda: [setattr(base, name, load) for name, load in loaders.items()])
        for name in loaders:
            setattr(base, name, lambda *paths: "model")
        for failing in (no_memory, base.load_vocoder):  # the last file, then the warm-up
            base.load_vocoder = failing
            with self.assertRaises(RuntimeError):
                stub.ensure_loaded()
            self.assertEqual((stub.loaded, stub.bert, stub.sov), (False, None, None))
        stub.ensure_loaded()
        self.assertEqual((stub.loaded, warmed), (True, ["model"] * 2))

    def test_an_unload_drops_the_prepared_texts(self):
        stub = Stub()
        stub.texts.get_or(("今天", "zh"), lambda: "features")
        stub.run(stub._unload)
        self.assertEqual(len(stub.texts), 0)

    def test_a_damaged_voice_leaves_the_others_usable(self):
        with tempfile.TemporaryDirectory() as models:
            for name, text in {"good": json.dumps({"name": "good", "version": "v5turbo", "ar": "ar.gguf"}),
                               "cut": '{"name": "cut', "half": '{"version": "v5turbo", "name": "half"}',
                               "list": "[]"}.items():
                os.makedirs(os.path.join(models, "voices", name))
                with open(os.path.join(models, "voices", name, "manifest.json"), "w", encoding="utf-8") as f:
                    f.write(text)
            stub = Stub(models)
            self.assertEqual(Engine.voices(stub), {"good": os.path.join(models, "voices", "good", "ar.gguf")})
            self.assertEqual(len(stub.logged), 3)


if __name__ == "__main__":
    unittest.main()
