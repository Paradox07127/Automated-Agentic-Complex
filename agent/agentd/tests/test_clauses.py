from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.clauses import ClauseSplitter, _sounded  # noqa: E402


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
    def test_short_clauses_join_the_next(self):
        # 嗯， and 好的。 are each under 5 characters: neither goes alone.
        for code in ("zh", "zh-Hans"):
            splitter = ClauseSplitter(code)
            self.assertEqual(splitter.feed("嗯，好的。我们先看看报错吧。"), ["嗯，好的。我们先看看报错吧。"])
            self.assertEqual(splitter.close(), [])
        self.assertEqual(whole("嗯，我们先看看报错吧。然后再说。"), ["嗯，我们先看看报错吧。", "然后再说。"])

    def test_a_cjk_symbol_in_english_keeps_the_english_minimum(self):
        self.assertEqual(ClauseSplitter("en").feed("Fine㊙! And then"), [])
        self.assertEqual(ClauseSplitter("en").feed("Fine 李! And then"), ["Fine 李!"])

    def test_sentence_and_comma_boundaries(self):
        splitter = ClauseSplitter("zh")
        self.assertEqual(splitter.feed("我们先看看报错，然后再修代码。好"), ["我们先看看报错，", "然后再修代码。"])
        self.assertEqual(splitter.feed("吗？"), [])
        self.assertEqual(splitter.close(), ["好吗？"])
        self.assertEqual(whole("真的吗？！好的……那就这样吧。"), ["真的吗？！好的……", "那就这样吧。"])

    def test_japanese_needs_four_kana(self):
        text = "うん、そうですね、すぐに確認します。"
        self.assertEqual(whole(text, "ja"), ["うん、そうですね、", "すぐに確認します。"])
        self.assertEqual(whole("そうだね、すぐに確認します。", "ja"), ["そうだね、", "すぐに確認します。"])

    def test_a_grouped_number_or_a_time_stays_in_one_clause(self):
        for split in (whole, char_by_char):
            with self.subTest(split.__name__):
                self.assertEqual(split("目前一共有1,024个测试通过。"), ["目前一共有1,024个测试通过。"])
                self.assertEqual(split("我们约在下午3:30见面吧。"), ["我们约在下午3:30见面吧。"])
                self.assertEqual(split("一共有三个测试, 然后再说。"), ["一共有三个测试, ", "然后再说。"])

    def test_english_sentences_end_at_a_full_stop(self):
        splitter = ClauseSplitter("en")
        self.assertEqual(splitter.feed("The build passed. I ran all the tests. Then I wrote the report. "),
                         ["The build passed. ", "I ran all the tests. ", "Then I wrote the report. "])
        self.assertEqual(splitter.close(), [])
        self.assertEqual(char_by_char("Pi is 3.14 today. Version 1.2. Then more.", "en"),
                         ["Pi is 3.14 today. ", "Version 1.2. Then more."])

    def test_full_reply_streams_without_a_word_count_cutoff(self):
        clause = "甲" * 19 + "，"
        self.assertEqual(whole(clause * 3 + "乙。"), [clause, clause, clause, "乙。"])
        long_text = ("我先看了一下报错信息，问题出在配置文件里。端口号被写成了字符串，所以服务启动失败了。"
                     "我已经把它改回数字，然后重新跑了一遍测试，现在全部通过了。")
        self.assertEqual("".join(in_pieces(long_text)), long_text)

    def test_an_english_word_counts_as_one(self):
        text = ("我看了一下README和package.json里的dependencies字段，发现lodash和express的版本号写错了，"
                "需要改成package-lock.json里锁定的版本再重新安装。")
        self.assertGreater(len(text), 90)
        self.assertEqual("".join(in_pieces(text)), text)

    def test_close_gives_out_the_rest(self):
        splitter = ClauseSplitter("zh")
        self.assertEqual(splitter.feed("我们先看看报错吧。然后"), ["我们先看看报错吧。"])
        self.assertEqual(splitter.close(), ["然后"])
        self.assertEqual(splitter.close(), [])

    def test_sentence_end_cuts_without_waiting_for_the_next_character(self):
        splitter = ClauseSplitter("zh")
        self.assertEqual(splitter.feed("我们先看看报错吧。"), ["我们先看看报错吧。"])
        self.assertEqual(ClauseSplitter("zh").feed("真的是这样吗？"), ["真的是这样吗？"])
        self.assertEqual(ClauseSplitter("ja").feed("すぐ確認します!"), ["すぐ確認します!"])

    def test_punctuation_after_a_cut_sentence_end_starts_the_next_clause(self):
        splitter = ClauseSplitter("zh")
        self.assertEqual(splitter.feed("我们先看看报错吧！"), ["我们先看看报错吧！"])
        self.assertEqual(splitter.feed("」"), [])
        self.assertEqual(splitter.feed("好的。"), [])
        self.assertEqual(splitter.close(), ["」好的。"])
        self.assertEqual(whole("真的是这样吗？！好的。"), ["真的是这样吗？", "！好的。"])

    def test_closers_fed_with_a_sentence_end_go_with_it(self):
        splitter = ClauseSplitter("zh")
        self.assertEqual(splitter.feed("「我们先看看报错吧。」然后说"), ["「我们先看看报错吧。」"])
        self.assertEqual(splitter.close(), ["然后说"])
        self.assertEqual(whole("「我们先看看报错，」他说。"), ["「我们先看看报错，」", "他说。"])

    def test_closers_are_not_sounded(self):
        self.assertEqual(_sounded("」”）"), 0)

    def test_comma_still_waits_for_the_next_character(self):
        splitter = ClauseSplitter("zh")
        self.assertEqual(splitter.feed("我们先看看报错，"), [])
        self.assertEqual(splitter.feed("然"), ["我们先看看报错，"])
        self.assertEqual(ClauseSplitter("zh").feed("我们先看看报错……"), [])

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

    def test_inline_code_is_spoken_without_its_backticks(self):
        every_cut(self, "先运行`npm test`就行，然后看结果。", ["先运行npm test就行，", "然后看结果。"])

    def test_a_link_says_its_text_and_a_bare_address_is_not_spoken(self):
        every_cut(self, "详见[说明 文档](https://example.com/a b)，然后再试。", ["详见说明 文档，", "然后再试。"])
        every_cut(self, "地址是https://example.com/a?b=1，打开看看吧。", ["地址是，打开看看吧。"])
        every_cut(self, "打开 http://example.com/x 就能看到结果。", ["打开  就能看到结果。"])

    def test_a_table_is_not_spoken(self):
        every_cut(self, "结果如下：\n| 名称 | 数量 |\n|---|---|\n| 苹果 | 3 |\n一共三个。", ["结果如下：\n一共三个。"])

    def test_heading_list_and_emphasis_marks_are_not_spoken(self):
        every_cut(self, "## 步骤\n1. 先**安装**依赖；\n- 再运行_测试_。\n* 最后*看看*结果。",
                  ["步骤\n先安装依赖；\n", "再运行测试。", "\n最后看看结果。"])
        every_cut(self, "把max_size改成2 * 3就行了。", ["把max_size改成2 * 3就行了。"])

    def test_a_reply_of_code_only_has_no_clause(self):
        every_cut(self, "```python\nprint(1)\n```\n", [])


class BreezePolicyTest(unittest.TestCase):
    def test_a_clause_ends_at_a_sentence_end_not_at_a_pause(self):
        splitter = ClauseSplitter("zh", "breeze")
        # Clause 0 fast-cuts once a pause reaches >= 8 sounded CJK chars; from clause 1 onward pauses stay joined.
        self.assertEqual(splitter.feed("先说第一句。"), ["先说第一句。"])
        self.assertEqual(splitter.feed("嗯，我们先看看报错吧，然后再说。好"), ["嗯，我们先看看报错吧，然后再说。"])
        self.assertEqual(splitter.close(), ["好"])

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

    def test_a_clause_ends_where_the_emotion_changes(self):
        splitter = ClauseSplitter("zh", "breeze")
        self.assertEqual(splitter.feed("你好呀管理员，", [(0, "happy")]), [])
        self.assertEqual(splitter.feed("构建失败了。", [(0, "worried")]), ["你好呀管理员，", "构建失败了。"])
        self.assertEqual(splitter.close(), [])

    def test_the_same_emotion_again_is_no_change(self):
        splitter = ClauseSplitter("zh", "breeze")
        self.assertEqual(splitter.feed("你好呀管理员，构建通过了。", [(0, "happy"), (7, "happy")]),
                         ["你好呀管理员，构建通过了。"])

    def test_an_emotion_change_ends_a_clause_shorter_than_the_minimum(self):
        splitter = ClauseSplitter("zh", "breeze")
        self.assertEqual(splitter.feed("好啊，不过构建失败了。", [(3, "worried")]), ["好啊，", "不过构建失败了。"])

    def test_a_clause_longer_than_the_limit_is_cut_at_its_last_comma_before_it(self):
        first = "这一段话写得很长" * 3 + "，" + "中间还有一句不短的话" * 3 + "，"  # 56 characters
        rest = "后面的部分让整句超过了上限还没有结束。"
        self.assertEqual(len(first), 56)
        splitter = ClauseSplitter("zh", "breeze")
        self.assertEqual(splitter.feed("先说一句开场。"), ["先说一句开场。"])
        self.assertEqual(splitter.feed(first + rest), [first, rest])
        from voice.clauses import LONGEST
        self.assertEqual(LONGEST, 60)

    def test_a_long_clause_without_a_comma_before_the_limit_is_cut_at_its_comma_after_it(self):
        splitter = ClauseSplitter("zh", "breeze")
        self.assertEqual(splitter.feed("这一段话写得很长" * 8 + "，最后。") + splitter.close(),
                         ["这一段话写得很长" * 8 + "，", "最后。"])

    def test_no_cut_falls_inside_an_inline_sound(self):
        splitter = ClauseSplitter("zh", "breeze", sounds=True)
        self.assertEqual(splitter.feed("好好笑(la"), [])
        self.assertEqual(splitter.feed("ugh)真的。", [(0, "happy")]), ["好好笑", "(laugh)真的。"])

    def test_inline_sounds_stay_only_when_kept(self):
        text = "真好笑[笑]，(laugh)不过[注]要看(cle" + "ars throat)这里。"
        self.assertEqual(in_pieces_with(text, ClauseSplitter("zh", "breeze", sounds=True)),
                         ["真好笑[笑]，(laugh)不过[注]要看(clears throat)这里。"])
        self.assertEqual(in_pieces_with(text, ClauseSplitter("zh", "breeze")), ["真好笑，不过[注]要看这里。"])
        self.assertEqual(in_pieces_with(text, ClauseSplitter("zh")), ["真好笑，不过[注]要看这里。"])


    def test_a_long_clause_without_a_comma_before_the_limit_is_cut_at_its_first_pause_after_it(self):
        for text, first in (("我" * 65 + "，" + "你" * 30 + "。", "我" * 65 + "，"),
                            ("嗯，" + "我" * 63 + "，" + "你" * 30 + "。", "嗯，" + "我" * 63 + "，"),
                            ("我" * 30 + "；" + "他" * 30 + "；" + "你" * 30 + "。", "我" * 30 + "；")):
            with self.subTest(text=text):
                splitter = ClauseSplitter("zh", "breeze")
                outs = [splitter.feed(char) for char in text]
                got = next(out for out in outs if out)
                self.assertEqual(got[0], first)
                self.assertLess(next(i for i, out in enumerate(outs) if out), len(text) - 1)
                for chunks in split_every_way(text):
                    self.assertEqual(fed(chunks, "breeze")[0], first)

    def test_a_closer_after_a_comma_stays_with_the_clause_it_closes(self):
        text = "一" * 40 + "“" + "二" * 10 + "，”" + "三" * 20 + "。"
        for chunks in split_every_way(text):
            with self.subTest(chunks=chunks):
                self.assertEqual(fed(chunks, "breeze"), ["一" * 40 + "“" + "二" * 10 + "，”", "三" * 20 + "。"])

    def test_a_sound_tag_before_a_parenthesis_is_a_sound(self):
        for chunks in split_every_way("好的[笑](别告诉他)我知道了。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(fed(chunks, "breeze", sounds=True), ["好的[笑](别告诉他)我知道了。"])
                self.assertEqual(fed(chunks, "breeze"), ["好的(别告诉他)我知道了。"])
        for chunks in split_every_way("她[笑](laugh)了一下。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(fed(chunks, "breeze", sounds=True), ["她[笑](laugh)了一下。"])
        for chunks in split_every_way("看[注](laugh)这里吧。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(fed(chunks, "breeze", sounds=True), ["看[注](laugh)这里吧。"])


def split_every_way(text):
    """text whole, a character at a time, and cut in two at each place."""
    return [[text], list(text)] + [[text[:at], text[at:]] for at in range(1, len(text))]


def fed(chunks, policy="gsv", sounds=False, language="zh"):
    splitter = ClauseSplitter(language, policy, sounds)
    return [out for chunk in chunks for out in splitter.feed(chunk)] + splitter.close()


class StreamedPunctuationTest(unittest.TestCase):
    def test_a_clause_of_closers_only_joins_the_clause_before_it(self):
        text = "她说：“今天很开心！”"
        for policy in ("gsv", "breeze"):
            for chunks in split_every_way(text):
                with self.subTest(policy=policy, chunks=chunks):
                    out = fed(chunks, policy)
                    self.assertEqual(len(out), 1)
                    self.assertIn(out[0], (text, text[:-1]))
            self.assertEqual(fed(["她说：“今天很开心！", "”"], policy), ["她说：“今天很开心！"])

    def test_straight_quotes_close_a_sentence_like_curly_ones(self):
        text = 'She said "Hello world." Then she left. Bye'
        for policy in ("gsv", "breeze"):
            for chunks in split_every_way(text):
                with self.subTest(policy=policy, chunks=chunks):
                    self.assertEqual(fed(chunks, policy, language="en"),
                                     ['She said "Hello world." ', "Then she left. ", "Bye"])

    def test_a_sound_tag_inside_inline_code_is_read_as_words(self):
        text = "可以用 `[笑]` 来表示笑声。"
        for policy, sounds in (("gsv", False), ("breeze", False), ("breeze", True)):
            for chunks in split_every_way(text):
                with self.subTest(policy=policy, sounds=sounds, chunks=chunks):
                    self.assertEqual(fed(chunks, policy, sounds), ["可以用 笑 来表示笑声。"])
        for chunks in split_every_way("试试 `(clears throat)` 吧。"):
            with self.subTest(chunks=chunks):
                self.assertEqual(fed(chunks, "breeze", True), ["试试 clears throat 吧。"])


class GsvPolicyTest(unittest.TestCase):
    def test_the_gsv_policy_cuts_as_before_and_ignores_emotions(self):
        for text in ("嗯，我们先看看报错吧，然后再说。好", "你好呀管理员，构建失败了。" * 6, "Well, the build failed. Again!"):
            splitter = ClauseSplitter("zh", "gsv")
            got = splitter.feed(text, [(0, "happy"), (3, "worried")]) + splitter.close()
            self.assertEqual(got, whole(text))


def in_pieces_with(text, splitter, size=3):
    out = []
    for start in range(0, len(text), size):
        out += splitter.feed(text[start:start + size])
    return out + splitter.close()


if __name__ == "__main__":
    unittest.main()
