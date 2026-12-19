from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401  (builds the dev library's package files)

from brain.markers import MarkerStream, Unsounded, unsounded  # noqa: E402
from brain.parser import parse_command  # noqa: E402


def run(chunks):
    stream = MarkerStream()
    out = [stream.feed(chunk) for chunk in chunks] + [stream.close()]
    return "".join(o[0] for o in out), [i for o in out for i in o[1]], [p for o in out for p in o[2]]


def split_every_way(text):
    """text whole, a character at a time, and cut in two at each place."""
    return [[text], list(text)] + [[text[:at], text[at:]] for at in range(1, len(text))]


def shown(chunks):
    """(the text the markers let through, the bubble's text) of a reply streamed as chunks."""
    stream, bubble = MarkerStream(), Unsounded()
    text = [stream.feed(chunk)[0] for chunk in chunks] + [stream.close()[0]]
    return "".join(text), "".join(bubble.feed(piece) for piece in text) + bubble.close()


class MarkerStreamTest(unittest.TestCase):
    def test_whitelisted_intent_is_lifted_out_of_the_text(self):
        self.assertEqual(run(["[intent:offer]要我看看吗？"]), ("要我看看吗？", ["offer"], []))

    def test_marker_split_across_chunks(self):
        self.assertEqual(run(["好的", "[int", "ent:acknow", "ledge]", "，马上。"]),
                         ("好的，马上。", ["acknowledge"], []))

    def test_unknown_intent_is_dropped_and_non_control_tags_stay_text(self):
        self.assertEqual(run(["[intent:run_shell]嗯[mood:happy]。"]), ("嗯[mood:happy]。", [], []))

    def test_points_by_coordinate_or_window(self):
        self.assertEqual(run(["看这里[point:120,-40]和[point:w42]"]),
                         ("看这里和", [], [{"x": 120, "y": -40}, {"window": "w42"}]))
        self.assertEqual(run(["[point:1,2,3]"]), ("", [], []))

    def test_a_point_at_a_line_number_names_the_element_and_where_it_falls_in_the_text(self):
        stream = MarkerStream()
        self.assertEqual(stream.feed("先打开菜单。[point:#12]点这"), ("先打开菜单。点这", [], [{"element": "12"}], []))
        self.assertEqual(stream.feed("里。[poi"), ("里。", [], [], []))
        self.assertEqual(stream.feed("nt:#3]再点保存。"), ("再点保存。", [], [{"element": "3"}], []))
        self.assertEqual(stream.close(), ("", [], [], []))
        self.assertEqual(stream.elements, [(6, "12"), (10, "3")])
        self.assertEqual(stream.dropped, [])

    def test_a_point_at_no_number_or_one_past_four_digits_is_dropped_as_invalid(self):
        stream = MarkerStream()
        self.assertEqual(stream.feed("看[point:#]这[point:#12345]里[point:#1a]"), ("看这里", [], [], []))
        self.assertEqual((stream.elements, stream.dropped), ([], [{"kind": "point", "reason": "invalid"}] * 3))

    def test_plain_brackets_stay_text(self):
        self.assertEqual(run(["数组 [1, 2] 和 [注] 保留"]), ("数组 [1, 2] 和 [注] 保留", [], []))

    def test_markdown_link_is_its_label(self):
        link = "喏，[summary.md](../outputs/run-1/summary.md) 已生成。"
        self.assertEqual(run([link]), ("喏，summary.md 已生成。", [], []))
        self.assertEqual(run([link[i:i + 6] for i in range(0, len(link), 6)]), ("喏，summary.md 已生成。", [], []))
        self.assertEqual(run(["见 [summary.md]", "(a/b.md) 和 [注] (2)"]), ("见 summary.md 和 [注] (2)", [], []))
        self.assertEqual(run(["[a](b c)"]), ("[a](b c)", [], []))

    def test_unclosed_bracket_is_flushed_as_text_but_a_cut_marker_is_dropped(self):
        self.assertEqual(run(["结尾[intent:of"]), ("结尾", [], []))
        self.assertEqual(run(["结尾[emotion:", "hap"]), ("结尾", [], []))
        self.assertEqual(run(["结尾[注"]), ("结尾[注", [], []))
        self.assertEqual(run(["[" + "很长" * 40]), ("[" + "很长" * 40, [], []))

    def test_a_stream_that_ends_inside_a_marker_name_drops_it(self):
        for cut in ("[e", "[emot", "[emotion", "[intent:", "[mot", "[po"):
            with self.subTest(cut=cut):
                stream = MarkerStream()
                self.assertEqual(stream.feed("好的，我来看看。") + stream.feed(cut)[:1] + stream.close()[:1],
                                 ("好的，我来看看。", [], [], [], "", ""))
                self.assertEqual(stream.dropped[0]["reason"], "cut_off")
        self.assertEqual(run(["结尾["]), ("结尾[", [], []))
        self.assertEqual(run(["结尾[ex"]), ("结尾[ex", [], []))

    def test_a_sound_tag_before_a_parenthesis_is_not_a_link(self):
        for chunks in split_every_way("好的[笑](别告诉他)我知道了。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(shown(chunks), ("好的[笑](别告诉他)我知道了。", "好的(别告诉他)我知道了。"))
        for chunks in split_every_way("她[笑](laugh)了一下。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(shown(chunks), ("她[笑](laugh)了一下。", "她了一下。"))
        for chunks in split_every_way("看[注](laugh)这里。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(shown(chunks), ("看[注](laugh)这里。", "看[注]这里。"))
        self.assertEqual(shown(["详见[说明](https://example.com/a)。"]), ("详见说明。", "详见说明。"))

    def test_a_sound_tag_inside_inline_code_is_shown(self):
        for chunks in split_every_way("可以用 `[笑]` 来表示笑声[笑]。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(shown(chunks)[1], "可以用 `[笑]` 来表示笑声。")
        for chunks in split_every_way("代码：```\n(laugh)\n```[叹气]好。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(shown(chunks)[1], "代码：```\n(laugh)\n```好。")
        self.assertEqual(unsounded("用 `[笑]` 吧[笑]"), "用 `[笑]` 吧")

    def test_whitelisted_emotion_is_lifted_out_and_an_unknown_one_dropped(self):
        stream = MarkerStream()
        self.assertEqual(stream.feed("[intent:greet][emotion:happy]你好[emotion:sul"), ("你好", ["greet"], [], ["happy"]))
        self.assertEqual(stream.feed("ky]哼。[emotion:bored]"), ("哼。", [], [], ["sulky"]))
        self.assertEqual(stream.close(), ("", [], [], []))

    def test_each_dropped_control_marker_is_counted_by_kind_and_reason(self):
        stream = MarkerStream()
        stream.feed("[emotion:nope]嗯[intent:run_shell][point:1,2,3][motion:挥手|3][mood:happy][emotion:happy]")
        stream.feed("[intent:of")
        stream.close()
        self.assertEqual(stream.dropped, [{"kind": "emotion", "reason": "unknown"}, {"kind": "intent", "reason": "unknown"},
                                          {"kind": "point", "reason": "invalid"}, {"kind": "motion", "reason": "invalid"},
                                          {"kind": "intent", "reason": "cut_off"}])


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

    def test_a_longer_name_is_not_shadowed_by_its_prefix(self):
        self.assertEqual(parse_command("艾米，停下", names=("艾", "艾米")), {"action": "stop"})

    def test_a_polite_command_needs_no_name(self):
        for names in ((), ("Alice",)):
            with self.subTest(names=names):
                self.assertEqual(parse_command("please stop", names=names), {"action": "stop"})
                self.assertEqual(parse_command("请静音", names=names), {"action": "mute"})
        self.assertEqual(parse_command("Alice, please stop", names=("Alice",)), {"action": "stop"})

    def test_a_latin_name_does_not_eat_the_start_of_a_word(self):
        self.assertEqual(parse_command("unmute", names=("Un",)), {"action": "unmute"})
        self.assertEqual(parse_command("Un, mute", names=("Un",)), {"action": "mute"})


if __name__ == "__main__":
    unittest.main()
