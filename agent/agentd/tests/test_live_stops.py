"""intent.stops: the everyday ways of saying stop during a live session, decided on the whole utterance."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live import intent


class StopsTest(unittest.TestCase):
    def test_explicit_stop_interrupts_the_session(self):
        for text in ("先停", "先停一下", "停，先别点", "等一下，我要改一下。", "够了，停", "停不用继续了", "小王，别动！",
                     "你可以停止了", "别再继续了", "等等，等等", "等等", "Hold on!", "CANCEL THAT", "待って", "もういい", "停下", "别说了", "Be quiet.",
                     "我自己来", "I'll do it myself.", "我来", "我来操作", "让我接手",
                     "I'll do the rest", "I'll take over from here", "私がやります", "引き継ぎます"):
            self.assertTrue(intent.stops(text), text)

    def test_a_stop_phrase_inside_a_longer_instruction_is_not_a_stop(self):
        for text in ("别动这个文件", "等一下再发", "别停", "先别发，改成明天", "等等，改一下，不管价格了，选最早到的",
                     "等一下，我要改一下目的地", "hold on to this file", "待ってから送信して", "我来了", "我来看看"):
            self.assertFalse(intent.stops(text), text)
