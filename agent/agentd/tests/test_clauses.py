import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.clauses import ClauseSplitter  # noqa: E402

FORMULAS = Path(__file__).resolve().parents[3] / "protocol/voice/formula-cases.json"  # the page's parser reads it too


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
        every_cut(self, "请打开https://example.com/docs看看说明再告诉我。", ["请打开看看说明再告诉我。"])
        every_cut(self, "请打开 https://example.com/合同-v2?token=DEMO 查看。", ["请打开  查看。"])
        every_cut(self, "请打开https://example.com/合同?token=DEMO看看说明。", ["请打开看看说明。"])
        every_cut(self, "看[维基](https://example.com/wiki/A_(B))这一页，然后再说。", ["看维基这一页，", "然后再说。"])

    def test_a_formula_is_not_spoken_and_what_only_looks_like_one_is(self):
        for case in json.loads(FORMULAS.read_text(encoding="utf-8"))["cases"]:
            text = case["text"]
            for formula in case["formulas"]:
                text = text.replace(formula, "", 1)
            expected = text.replace("\\$", "$").replace("`", "")
            for size in (*range(1, 9), len(case["text"])):
                with self.subTest(text=case["text"], size=size):
                    splitter = ClauseSplitter("zh")
                    clauses = [clause for at in range(0, len(case["text"]), size) for clause in splitter.feed(case["text"][at:at + size])]
                    self.assertEqual("".join(clauses + splitter.close()), expected)

    def test_a_display_formula_right_after_a_letter_is_not_spoken(self):
        every_cut(self, "so$$x$$ holds for all", ["so holds for all"])

    def test_a_dollar_sign_that_opens_no_formula_holds_no_clause_back(self):
        def come(text):
            splitter = ClauseSplitter("zh", breeze=True)
            return [(at, clause) for at, char in enumerate(text) for clause in splitter.feed(char)]

        for text in json.loads(FORMULAS.read_text(encoding="utf-8"))["lone"]:
            with self.subTest(text=text):
                self.assertEqual([(at, clause.replace("$", "€")) for at, clause in come(text)], come(text.replace("$", "€")))

    def test_a_clause_after_a_formula_keeps_its_place_in_the_text(self):
        text = "好的，管理员。$$a\n= b$$ 这样就行了，其中 $a$ 是正数。"
        splitter = ClauseSplitter("zh")
        clauses = [clause for char in text for clause in splitter.feed(char)]
        self.assertEqual([(clause, clause.end) for clause in clauses],
                         [("好的，管理员。", 7), (" 这样就行了，", text.index("其中")), ("其中  是正数。", len(text))])

    def test_marks_without_a_sound_are_no_clause(self):
        every_cut(self, "我们终于成功了！🎉(≧▽≦)", ["我们终于成功了！"])
        every_cut(self, "我们终于成功了！T_T", ["我们终于成功了！"])
        every_cut(self, "我们终于成功了！T_T！", ["我们终于成功了！"])
        every_cut(self, "你今天也辛苦了。QwQ。\n", ["你今天也辛苦了。"])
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
