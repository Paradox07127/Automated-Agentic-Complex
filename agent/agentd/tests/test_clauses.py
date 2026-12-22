from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.clauses import ClauseSplitter  # noqa: E402


def whole(text, language="zh"):
    splitter = ClauseSplitter(language)
    return splitter.feed(text) + splitter.close()


def char_by_char(text, language="zh"):
    splitter = ClauseSplitter(language)
    out = []
    for char in text:
        out += splitter.feed(char)
    return out + splitter.close()


def in_pieces(text, language="zh", size=7):
    splitter = ClauseSplitter(language)
    out = []
    for start in range(0, len(text), size):
        out += splitter.feed(text[start:start + size])
    return out + splitter.close()


class ClauseSplitterTest(unittest.TestCase):
    def test_a_grouped_number_or_a_time_stays_in_one_clause(self):
        for split in (whole, char_by_char):
            with self.subTest(split.__name__):
                self.assertEqual(split("目前一共有1,024个测试通过。"), ["目前一共有1,024个测试通过。"])
                self.assertEqual(split("我们约在下午3:30见面吧。"), ["我们约在下午3:30见面吧。"])
                self.assertEqual(split("一共有三个测试, 然后再说。"), ["一共有三个测试, ", "然后再说。"])

    def test_full_reply_streams_without_a_word_count_cutoff(self):
        clause = "甲" * 19 + "，"
        self.assertEqual(whole(clause * 3 + "乙。"), [clause, clause, clause, "乙。"])
        long_text = ("我先看了一下报错信息，问题出在配置文件里。端口号被写成了字符串，所以服务启动失败了。"
                     "我已经把它改回数字，然后重新跑了一遍测试，现在全部通过了。")
        self.assertEqual("".join(in_pieces(long_text)), long_text)

    def test_fed_a_character_at_a_time_cuts_the_same(self):
        texts = [("嗯，好的。我们先看看报错吧。", "zh"), ("嗯，我们先看看报错吧。然后再说。", "zh"),
                 ("真的吗？！好的……那就这样吧。", "zh"), ("そうですね、すぐに確認します。少し待ってね。", "ja"),
                 ("甲" * 19 + "，" + "乙" * 19 + "，" + "丙" * 19 + "。", "zh"),
                 ("甲" * 30 + "，" + "乙" * 30 + "。后面。", "zh"), ("好的，" + "乙" * 60 + "。", "zh"),
                 ("丙" * 70, "zh"),
                 ("先说结论：可以！ 理由如下, 第一; 第二.", "zh"),
                 ("真的是这样吗？！」好的，我们先看看报错吧。", "zh")]
        for text, language in texts:
            with self.subTest(text=text):
                self.assertEqual(char_by_char(text, language), whole(text, language))


def every_cut(test, text, expected):
    """The clauses of `text` are `expected` however the stream cuts it."""
    test.assertEqual(whole(text), expected)
    test.assertEqual(char_by_char(text), expected)
    for size in range(2, 9):
        with test.subTest(size=size):
            test.assertEqual(in_pieces(text, size=size), expected)


class MarkdownIsNotSpokenTest(unittest.TestCase):
    def test_a_code_fence_is_not_spoken_and_does_not_count_to_the_limit(self):
        code = "```python\n" + "total = add(1, 2);\n" * 30 + "```"
        every_cut(self, "我们先看这段代码：" + code + "\n这样就行了。",
                  ["我们先看这段代码：\n", "这样就行了。"])
        every_cut(self, "好的，管理员。" + code + "这样就行了，" + code + "你试试吧。",
                  ["好的，管理员。", "这样就行了，", "你试试吧。"])

    def test_an_unclosed_code_fence_leaves_the_rest_unspoken(self):
        every_cut(self, "我们先看这段代码吧。```python\nprint(1)。\n后面的话。", ["我们先看这段代码吧。"])

    def test_a_link_says_its_text_and_a_bare_address_is_not_spoken(self):
        every_cut(self, "详见[说明 文档](https://example.com/a b)，然后再试。", ["详见说明 文档，", "然后再试。"])
        every_cut(self, "地址是https://example.com/a?b=1，打开看看吧。", ["地址是，打开看看吧。"])
        every_cut(self, "打开 http://example.com/x 就能看到结果。", ["打开  就能看到结果。"])


class BreezePolicyTest(unittest.TestCase):
    def test_first_clause_fast_cuts_at_a_natural_pause_once_long_enough(self):
        # Clause 0: CJK < 8 sounded chars before a pause does not cut yet; >= 8 CJK chars fast-cuts at the pause.
        splitter = ClauseSplitter("zh", "breeze")
        self.assertEqual(splitter.feed("嗯，先看看报错，然后再说。"), ["嗯，先看看报错，然后再说。"])

        splitter = ClauseSplitter("zh", "breeze")
        self.assertEqual(splitter.feed("嗯，我们先看看报错吧，然后再说，先别着急。"),
                         ["嗯，我们先看看报错吧，", "然后再说，先别着急。"])
        self.assertEqual(splitter.close(), [])

        # Em-dash and closers stay intact across chunking boundaries.
        text = "我先仔细看了一下日志——原来是配置错了，别担心。"
        for chunks in split_every_way(text):
            with self.subTest(text=text, chunks=chunks):
                self.assertEqual(fed(chunks, "breeze"), ["我先仔细看了一下日志——", "原来是配置错了，别担心。"])

        # Non-CJK: < 18 sounded chars stays buffered; >= 18 sounded chars fast-cuts on clause 0 only.
        self.assertEqual(
            fed(["Short intro, then a sentence. "], "breeze", language="en"),
            ["Short intro, then a sentence. "],
        )
        en = "Let me check the build logs first, and then fix the config. After that, we verify again."
        for chunks in ([en], list(en)):
            with self.subTest(en_chunks=len(chunks)):
                self.assertEqual(
                    fed(chunks, "breeze", language="en"),
                    ["Let me check the build logs first,", " and then fix the config. ", "After that, we verify again."],
                )

    def test_no_cut_falls_inside_an_inline_sound(self):
        splitter = ClauseSplitter("zh", "breeze", sounds=True)
        self.assertEqual(splitter.feed("好好笑(la"), [])
        self.assertEqual(splitter.feed("ugh)真的。", [(0, "happy")]), ["好好笑", "(laugh)真的。"])


def split_every_way(text):
    """text whole, a character at a time, and cut in two at each place."""
    return [[text], list(text)] + [[text[:at], text[at:]] for at in range(1, len(text))]


def fed(chunks, policy="gsv", sounds=False, language="zh"):
    splitter = ClauseSplitter(language, policy, sounds)
    return [out for chunk in chunks for out in splitter.feed(chunk)] + splitter.close()


class GsvPolicyTest(unittest.TestCase):
    def test_the_gsv_policy_cuts_as_before_and_ignores_emotions(self):
        for text, clauses in (("嗯，我们先看看报错吧，然后再说。好", ["嗯，我们先看看报错吧，", "然后再说。好"]),
                              ("你好呀管理员，构建失败了。" * 6, ["你好呀管理员，", "构建失败了。"] * 6),
                              ("Well, the build failed. Again!", ["Well, the build failed. ", "Again!"])):
            splitter = ClauseSplitter("zh", "gsv")
            got = splitter.feed(text, [(0, "happy"), (3, "worried")]) + splitter.close()
            self.assertEqual(got, clauses)


if __name__ == "__main__":
    unittest.main()
