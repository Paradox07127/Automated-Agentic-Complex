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
    def test_no_cut_falls_inside_an_inline_sound(self):
        splitter = ClauseSplitter("zh", breeze=True, sounds=True)
        self.assertEqual(splitter.feed("好好笑(la"), [])
        self.assertEqual(splitter.feed("ugh)真的。", [(0, "happy")]), ["好好笑", "(laugh)真的。"])


if __name__ == "__main__":
    unittest.main()
