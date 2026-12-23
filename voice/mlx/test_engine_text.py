"""Streaming speech must split before adding padding for a short opening phrase."""
import unittest

from engine import text_segments


class TextSegmentsTest(unittest.TestCase):
    def test_padding_does_not_split_two_short_sentences_or_leak_into_the_next_segment(self):
        self.assertEqual(text_segments("你好。再见。今天好。", "zh"), ["。你好。再见。", "今天好。"])

    def test_a_full_first_clause_needs_no_padding_and_a_trailing_fragment_gets_a_stop(self):
        self.assertEqual(text_segments("\n今天很好，再见\n", "zh"), ["今天很好，", "再见。"])

    def test_english_takes_a_period(self):
        self.assertEqual(text_segments("Hi", "en"), [".Hi."])


if __name__ == "__main__":
    unittest.main()
