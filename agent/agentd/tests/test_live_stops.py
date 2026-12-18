"""intent.stops: the everyday ways of saying stop during a live session, decided on the whole utterance."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.parser import _EXACT, parse_command
from live import intent

PHRASES = ["等等", "等一下", "等下", "先等等", "先别动", "别动", "先停", "算了", "不用了", "别弄了", "别做了", "不要了", "够了", "先这样",
           "wait", "hold on", "hang on", "stop it", "never mind", "nevermind", "cancel that", "that's enough", "leave it",
           "待って", "ちょっと待って", "止めて", "もういい"]

LOOK_ALIKES = ["等等，这个按钮是干嘛的", "wait, what does this do", "算了，改成发给小王", "不用了，我自己来",
               "等一下再发", "等下帮我保存", "别动这个文件", "先别动表格，先改标题", "算了吧，还是发出去", "够了吗",
               "先这样改，然后保存", "不要了这一行", "别做了这个改那个", "hold on to this file", "leave it as is",
               "Wait until it loads, then click OK", "never mind the title, fix the date", "待ってから送信して",
               "もういいかな", "これでいいです", "いいです", "これで、いいです", "等等再说这个", "小王，帮我点一下", "等", "停停走"]


def forms(phrase):
    yield phrase
    yield phrase + "！"
    yield phrase + "..."
    yield "  " + phrase + "。 "
    yield phrase + "吧"
    yield phrase + "啊"
    yield phrase + "呀！"
    yield phrase + "よ"
    yield phrase + "ね"
    yield phrase + phrase
    yield phrase + "，" + phrase
    yield phrase + ", " + phrase + "!"
    yield "小王，" + phrase
    yield "Ada, " + phrase
    yield "あの、" + phrase
    yield phrase.upper()
    yield phrase.capitalize()


class StopsTest(unittest.TestCase):
    def test_every_phrase_stops_in_every_allowed_form(self):
        for phrase in PHRASES:
            for text in forms(phrase):
                self.assertTrue(intent.stops(text), text)

    def test_phrases_join_into_one_stop(self):
        for text in ("别弄了别弄了", "等等等等", "Wait, hold on", "算了算了，不用了", "Hold on, hold on, never mind",
                     "ちょっと待って、止めて", "That’s enough", "啊，等等", "等等了"):
            self.assertTrue(intent.stops(text), text)

    def test_a_stop_phrase_followed_by_other_content_is_not_a_stop(self):
        for text in LOOK_ALIKES:
            self.assertFalse(intent.stops(text), text)

    def test_a_long_leading_vocative_does_not_count(self):
        self.assertFalse(intent.stops("这个按钮先不管，等等"))
        self.assertFalse(intent.stops("Assistant, wait"))

    def test_everything_the_command_parser_stops_still_stops(self):
        words = [k for k, v in _EXACT.items() if v == "stop"]
        self.assertTrue(words)
        for word in words:
            for text in (word, word + "！", word + "吧", "请" + word):
                self.assertEqual(parse_command(text, names=()), {"action": "stop"}, text)
                self.assertTrue(intent.stops(text), text)

    def test_other_commands_are_not_stops(self):
        for text in ("静音", "拒绝", "mute", "unmute", "deny", "却下して", ""):
            self.assertFalse(intent.stops(text), text)


if __name__ == "__main__":
    unittest.main()
