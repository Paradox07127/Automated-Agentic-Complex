"""Streaming speech must split before adding padding for a short opening phrase."""
import json
import os
import tempfile
import types
import unittest

from engine import Engine, end_stop, text_segments


class TextSegmentsTest(unittest.TestCase):
    def test_padding_does_not_split_two_short_sentences_or_leak_into_the_next_segment(self):
        self.assertEqual(text_segments("你好。再见。今天好。", "zh"), ["。你好。再见。", "今天好。"])

    def test_a_full_first_clause_needs_no_padding_and_a_trailing_fragment_gets_a_stop(self):
        self.assertEqual(text_segments("\n今天很好，再见\n", "zh"), ["今天很好，", "再见。"])

    def test_english_takes_a_period_and_an_empty_prompt_stays_empty(self):
        self.assertEqual(text_segments("Hi", "en"), [".Hi."])
        self.assertEqual(end_stop("", "zh"), "")


class VoicesTest(unittest.TestCase):
    def test_only_v5turbo_manifests_are_voices(self):
        with tempfile.TemporaryDirectory() as base:
            for name, version in (("si", "v5turbo"), ("pe", "v5dev")):
                os.makedirs(os.path.join(base, "voices", name))
                with open(os.path.join(base, "voices", name, "manifest.json"), "w", encoding="utf-8") as f:
                    json.dump({"name": name, "version": version, "ar": "ar.gguf"}, f)
            self.assertEqual(sorted(Engine.voices(types.SimpleNamespace(models_dir=base))), ["si"])


if __name__ == "__main__":
    unittest.main()
