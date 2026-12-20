"""engine's split of a request's text into streamed segments, as gsv_server cuts it; run from voice/mlx:
python -m unittest test_engine_text"""
import unittest

from engine import text_segments


class TextSegmentsTest(unittest.TestCase):
    def test_two_short_sentences_stay_one_segment(self):
        self.assertEqual(text_segments("你好。再见。"), ["。你好。再见。"])

    def test_short_first_clause_pads_only_the_first_segment(self):
        self.assertEqual(text_segments("你好吗。今天好。"), ["。你好吗。", "今天好。"])

    def test_four_character_first_clause_is_not_padded(self):
        self.assertEqual(text_segments("今天很好。再见。"), ["今天很好。", "再见。"])

    def test_long_first_clause_is_not_padded_and_each_segment_ends_in_a_stop(self):
        self.assertEqual(text_segments("\n今天天气很好，我们出去玩\n"), ["今天天气很好，", "我们出去玩。"])


if __name__ == "__main__":
    unittest.main()
