from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.clauses import ClauseSplitter  # noqa: E402


def every_cut(test, text, expected):
    """The clauses of `text` are `expected` however the stream cuts it."""
    for size in (*range(1, 9), len(text)):
        with test.subTest(size=size):
            splitter = ClauseSplitter("zh")
            clauses = [clause for start in range(0, len(text), size) for clause in splitter.feed(text[start:start + size])]
            test.assertEqual(clauses + splitter.close(), expected)


class ClauseTest(unittest.TestCase):
    def test_a_grouped_number_or_a_time_stays_in_one_clause(self):
        every_cut(self, "目前一共有1,024个测试通过。", ["目前一共有1,024个测试通过。"])
        every_cut(self, "我们约在下午3:30见面吧。", ["我们约在下午3:30见面吧。"])
        every_cut(self, "一共有三个测试, 然后再说。", ["一共有三个测试, ", "然后再说。"])

    def test_a_code_fence_is_not_spoken_and_does_not_count_to_the_limit(self):
        code = "```python\n" + "total = add(1, 2);\n" * 30 + "```"
        every_cut(self, "我们先看这段代码：" + code + "\n这样就行了。",
                  ["我们先看这段代码：\n", "这样就行了。"])
        every_cut(self, "好的，管理员。" + code + "这样就行了，" + code + "你试试吧。",
                  ["好的，管理员。", "这样就行了，", "你试试吧。"])

    def test_an_unclosed_code_fence_leaves_the_rest_unspoken(self):
        every_cut(self, "我们先看这段代码吧。```python\nprint(1)。\n后面的话。", ["我们先看这段代码吧。"])

    def test_only_a_fence_long_enough_at_the_start_of_a_line_ends_code(self):
        for code in ("````markdown\n```python\nprint(123)\n```\nhttps://example.com\n  ````",
                     "```python\nx = '```'\nprint(x)\n````"):
            every_cut(self, code + "\n这样就行了。", ["\n这样就行了。"])
        every_cut(self, "先运行```npm test```，然后再看结果。", ["先运行，然后再看结果。"])

    def test_a_link_says_its_text_and_a_bare_address_is_not_spoken(self):
        every_cut(self, "详见[说明 文档](https://example.com/a b)，然后再试。", ["详见说明 文档，", "然后再试。"])
        every_cut(self, "地址是https://example.com/a?b=1，打开看看吧。", ["地址是，打开看看吧。"])
        every_cut(self, "打开 http://example.com/x 就能看到结果。", ["打开  就能看到结果。"])

    def test_marks_without_a_sound_are_no_clause(self):
        every_cut(self, "我们终于成功了！🎉(≧▽≦)", ["我们终于成功了！"])
        every_cut(self, "我们终于成功了！T_T", ["我们终于成功了！"])
        every_cut(self, "这部电影真的很好看。★★★", ["这部电影真的很好看。", "★★★"])


class BreezePolicyTest(unittest.TestCase):
    def test_no_cut_falls_inside_an_inline_sound(self):
        splitter = ClauseSplitter("zh", breeze=True, sounds=True)
        self.assertEqual(splitter.feed("好好笑(la"), [])
        self.assertEqual(splitter.feed("ugh)真的。", [(0, "happy")]), ["好好笑", "(laugh)真的。"])

    def test_the_number_of_a_list_item_stays_with_it(self):
        text = "步骤如下：\n1、打开设置\n2、点语音"
        self.assertEqual(ClauseSplitter("zh", breeze=True).feed(text + "。"), [text + "。"])

    def test_a_dash_between_two_numbers_is_no_pause(self):
        text = "图书馆的开放时间是 9点—12点，记得早点去。"
        self.assertEqual(ClauseSplitter("zh", breeze=True).feed(text), ["图书馆的开放时间是 9点—12点，", "记得早点去。"])

    def test_the_first_pause_leaves_no_word_or_two_for_a_request_of_their_own(self):
        for text, expected in (("你终于肯休息一下了，乖。明天再继续吧。", ["你终于肯休息一下了，乖。", "明天再继续吧。"]),
                               ("你终于肯休息一下了，明天再继续吧。", ["你终于肯休息一下了，", "明天再继续吧。"])):
            for size in (1, 3, len(text)):
                with self.subTest(text=text, size=size):
                    splitter = ClauseSplitter("zh", breeze=True)
                    clauses = [clause for at in range(0, len(text), size) for clause in splitter.feed(text[at:at + size])]
                    self.assertEqual(clauses + splitter.close(), expected)

    def test_the_first_sentence_stays_whole_unless_she_is_to_start_early(self):
        text = "你终于肯休息一下了，明天再继续吧。"
        self.assertEqual(ClauseSplitter("zh", breeze=True, quick=False).feed(text), [text])
