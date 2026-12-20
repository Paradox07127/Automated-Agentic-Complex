from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401  (builds the dev library's package files)

from brain.characters import Repository  # noqa: E402
from brain.markers import MarkerStream  # noqa: E402
from brain.parser import parse_command as parse  # noqa: E402

NAMES = Repository().names()


def parse_command(text):
    return parse(text, NAMES)


def run(chunks):
    stream = MarkerStream()
    out = [stream.feed(chunk) for chunk in chunks] + [stream.close()]
    return "".join(o[0] for o in out), [i for o in out for i in o[1]], [p for o in out for p in o[2]]


class MarkerStreamTest(unittest.TestCase):
    def test_marker_split_across_chunks(self):
        self.assertEqual(run(["好的", "[int", "ent:acknow", "ledge]", "，马上。"]),
                         ("好的，马上。", ["acknowledge"], []))

    def test_unknown_intent_is_dropped_and_non_control_tags_stay_text(self):
        self.assertEqual(run(["[intent:run_shell]嗯[mood:happy]。"]), ("嗯[mood:happy]。", [], []))

    def test_points_by_coordinate_or_window(self):
        self.assertEqual(run(["看这里[point:120,-40]和[point:w42]"]),
                         ("看这里和", [], [{"x": 120, "y": -40}, {"window": "w42"}]))
        self.assertEqual(run(["[point:1,2,3]"]), ("", [], []))

    def test_unclosed_bracket_is_flushed_as_text_but_a_cut_marker_is_dropped(self):
        self.assertEqual(run(["结尾[intent:of"]), ("结尾", [], []))
        self.assertEqual(run(["结尾[emotion:", "hap"]), ("结尾", [], []))
        self.assertEqual(run(["结尾[注"]), ("结尾[注", [], []))
        self.assertEqual(run(["[" + "很长" * 40]), ("[" + "很长" * 40, [], []))

    def test_whitelisted_emotion_is_lifted_out_and_an_unknown_one_dropped(self):
        stream = MarkerStream()
        self.assertEqual(stream.feed("[intent:greet][emotion:happy]你好[emotion:sul"), ("你好", ["greet"], [], ["happy"]))
        self.assertEqual(stream.feed("ky]哼。[emotion:bored]"), ("哼。", [], [], ["sulky"]))
        self.assertEqual(stream.close(), ("", [], [], []))


class ParseCommandTest(unittest.TestCase):
    def test_commands(self):
        cases = {"停下": {"action": "stop"}, "别说了。": {"action": "stop"},
                 "拒绝": {"action": "deny"}, "示例甲，不批准": {"action": "deny"},
                 "静音": {"action": "mute"}, "取消静音！": {"action": "unmute"}}
        for text, expected in cases.items():
            self.assertEqual(parse_command(text), expected, text)

    def test_english_and_japanese_commands(self):
        cases = {"Stop.": {"action": "stop"}, "stop talking": {"action": "stop"}, "Be quiet!": {"action": "stop"},
                 "止まって": {"action": "stop"}, "やめて。": {"action": "stop"}, "静かにしてください": {"action": "stop"},
                 "Deny": {"action": "deny"}, "reject it": {"action": "deny"}, "拒否": {"action": "deny"},
                 "却下して": {"action": "deny"},
                 "Mute, please": {"action": "mute"}, "unmute": {"action": "unmute"}, "ミュートして": {"action": "mute"},
                 "ミュート解除": {"action": "unmute"}}
        for text, expected in cases.items():
            self.assertEqual(parse_command(text), expected, text)

    def test_ordinary_english_and_japanese_sentences_go_to_the_llm(self):
        for text in ("I don't want to stop", "take a look at this error, what does it mean?", "open", "open it",
                     "open the file and tell me line 3", "open warehouse.txt", "switch to what?", "ask claude",
                     "ask me later", "how do I mute Slack?", "止まらないで", "これは何を開いていますか",
                     "このファイルを開いて", "claudeに聞いたら分かった", "見てないよ"):
            self.assertIsNone(parse_command(text), text)

    def test_non_control_sentences_go_to_the_llm(self):
        for text in ("我不想停下来", "批准一下吧", "打开", "今天天气怎么样", "你能拒绝我吗", "",
                     "打开 Safari", "切到终端吧", "看一下", "停止任务", "Stop the task.", "Take a look",
                     "Open Safari", "Switch to the terminal", "ask Codex to run the tests",
                     "提醒我十分钟后喝水", "让 claude 修一下", "你上次提醒我的事", "pleased to meet you"):
            self.assertIsNone(parse_command(text), text)


if __name__ == "__main__":
    unittest.main()
