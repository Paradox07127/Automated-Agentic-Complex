import unittest

import support  # noqa: F401  (builds the dev library's package files)

from brain.characters import Repository
from brain.markers import MarkerStream
from brain.parser import parse_command as parse

NAMES = Repository().names()


def parse_command(text):
    return parse(text, NAMES)


def run(chunks):
    stream = MarkerStream()
    out = [stream.feed(chunk) for chunk in chunks] + [stream.close()]
    return "".join(o[0] for o in out), [i for o in out for i in o[1]]


class MarkerStreamTest(unittest.TestCase):
    def test_marker_split_across_chunks(self):
        self.assertEqual(run(["好的", "[int", "ent:acknow", "ledge]", "，马上。"]),
                         ("好的，马上。", ["acknowledge"]))

    def test_unclosed_bracket_is_flushed_as_text_but_a_cut_marker_is_dropped(self):
        self.assertEqual(run(["结尾[intent:of"]), ("结尾", []))
        self.assertEqual(run(["结尾[emotion:", "hap"]), ("结尾", []))
        self.assertEqual(run(["结尾[注"]), ("结尾[注", []))
        self.assertEqual(run(["[" + "很长" * 40]), ("[" + "很长" * 40, []))

    def test_whitelisted_emotion_is_lifted_out_and_an_unknown_one_dropped(self):
        stream = MarkerStream()
        self.assertEqual(stream.feed("[intent:greet][emotion:happy]你好[emotion:sul"), ("你好", ["greet"], ["happy"]))
        self.assertEqual(stream.feed("ky]哼。[emotion:bored]"), ("哼。", [], ["sulky"]))
        self.assertEqual(stream.close(), ("", [], []))

    def test_a_point_marker_names_a_numbered_control_and_any_other_place_is_dropped(self):
        stream = MarkerStream()
        self.assertEqual(stream.feed("看[point:#12]这里[point:100,200]和[point:Safari]。")[0], "看这里和。")
        self.assertEqual(stream.elements, [(1, "12")])


class ParseCommandTest(unittest.TestCase):
    def test_commands(self):
        cases = {"stop": ("停下", "停", "Stop.", "やめて。"),
                 "hush": ("别说了。", "闭嘴", "Be quiet!", "shut up", "hush", "Stop talking.", "黙って", "静かにしてください"),
                 "deny": ("拒绝", "示例甲，不批准", "reject it", "却下して"),
                 "mute": ("静音", "Mute, please", "ミュートして"), "unmute": ("取消静音！", "unmute", "ミュート解除")}
        for action, texts in cases.items():
            for text in texts:
                self.assertEqual(parse_command(text), {"action": action}, text)

    def test_non_control_sentences_go_to_the_llm(self):
        for text in ("我不想停下来", "批准一下吧", "你能拒绝我吗", "", "停止任务", "Stop the task.", "pleased to meet you",
                     "I don't want to stop", "how do I mute Slack?", "止まらないで"):
            self.assertIsNone(parse_command(text), text)
