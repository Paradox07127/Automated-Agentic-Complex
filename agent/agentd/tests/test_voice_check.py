"""Assistant-voice detection and the replay rewrite."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.voice_check import for_replay, out_of_voice


class OutOfVoiceTests(unittest.TestCase):
    def test_ai_self_reference_hits_in_three_languages(self):
        for text in ("作为一个AI，我没有感情。", "作为 AI 我不能这么说", "我是一个语言模型，没法出门。",
                     "As an AI, I can't feel that.", "Well, as a language model I don't sleep.",
                     "AIとして答えます。", "私は言語モデルなので外に出られません。"):
            with self.subTest(text=text):
                self.assertEqual(out_of_voice(text), ["ai_self_reference"])

    def test_bare_ai_letters_and_plain_chat_do_not_hit(self):
        for text in ("今天看了一篇讲 AI 绘画的文章，挺有意思。", "I read about AI art today.",
                     "AIの話はまた今度ね。", "言語モデルは次の単語を予測します。",
                     "嗯，我在呢。今天累不累？要不先歇会儿，水在桌上。",
                     "Sure, I'll wait here. Tell me when you're back!"):
            with self.subTest(text=text):
                self.assertEqual(out_of_voice(text), [])

    def test_markdown_headings_and_lists_do_not_hit_out_of_voice(self):
        for text in ("# 计划\n先吃饭。", "好的\n## Steps\nGo.", "   ### 次は\nどうする？",
                     "- a\n- b\n- c", "* 一\n* 二\n* 三", "• x\n• y\n• z", "1. 洗澡\n2. 吃饭\n3. 睡觉",
                     "1、起床\n2、出门\n3、上班", "选项：\n- a\n然后\n- b\n- c",
                     "- a\n- b", "#话题 今天好热", "看这个：\n```\n# comment\n- a\n- b\n- c\n```\n就这样。",
                     "-1 度呢\n-2 度呢\n-3 度呢"):
            with self.subTest(text=text):
                self.assertEqual(out_of_voice(text), [])

    def test_markdown_with_ai_self_reference_flags_only_ai_self_reference(self):
        self.assertEqual(out_of_voice("As an AI:\n# Plan\nGo."), ["ai_self_reference"])


class ForReplayTests(unittest.TestCase):
    def test_drops_self_reference_sentence(self):
        cases = {"作为一个AI，我没有感情。不过我会陪着你！": "不过我会陪着你！",
                 "Sure. As an AI, I can't taste it. But it sounds good.": "Sure. But it sounds good.",
                 "ええ。AIとして言えば、無理です。でも手伝うよ。": "ええ。でも手伝うよ。",
                 "嗯。\n我是一个语言模型。\n晚安。": "嗯。\n晚安。"}
        for text, expected in cases.items():
            with self.subTest(text=text):
                self.assertEqual(for_replay(text), expected)

    def test_preserves_headings_and_lists(self):
        cases = ("# 计划\n- 洗澡\n- 吃饭\n- 睡觉",
                 "## Plan\n1. wake up\n2. eat\n3. sleep\nDone.",
                 "* 起きる\n* 食べる\n\n* 寝る",
                 "1、起床\n2、出门")
        for text in cases:
            with self.subTest(text=text):
                self.assertEqual(for_replay(text), text)

    def test_strips_ai_self_reference_inside_markdown_while_preserving_structure(self):
        self.assertEqual(for_replay("# Plan\n- As an AI, I cannot help.\n- Try this."), "# Plan\n- Try this.")
        self.assertEqual(for_replay("- As an AI, I can't. Try this."), "- Try this.")

    def test_leading_markers_preserved_with_markdown(self):
        self.assertEqual(out_of_voice("[intent:explain]# 计划\n先吃饭。"), [])
        self.assertEqual(out_of_voice("[intent:explain]- 一\n- 二\n- 三"), [])
        self.assertEqual(out_of_voice("[intent:explain]As an AI, hello."), ["ai_self_reference"])
        self.assertEqual(for_replay("[intent:explain]## Plan\n- a\n- b\n- c"), "[intent:explain]## Plan\n- a\n- b\n- c")
        self.assertEqual(for_replay("[intent:explain]- 一\n- 二\n- 三"), "[intent:explain]- 一\n- 二\n- 三")
        self.assertEqual(out_of_voice("[intent:greet]管理员，你来了。"), [])

    def test_a_fence_after_leading_markers_opens_a_code_block(self):
        text = "[intent:calm] ```\n# code comment\n- a\n- b\n- c\n```\nAs an AI, I cannot help."
        self.assertEqual(out_of_voice(text), ["ai_self_reference"])
        self.assertEqual(for_replay(text), "[intent:calm] ```\n# code comment\n- a\n- b\n- c\n```")

    def test_a_fence_after_intent_and_emotion_markers_opens_a_code_block(self):
        text = "[intent:explain][emotion:calm]```\nAs an AI, x.\n```\nAs an AI, I cannot help. Try this."
        self.assertEqual(for_replay(text), "[intent:explain][emotion:calm]```\nAs an AI, x.\n```\nTry this.")

    def test_a_plain_japanese_sentence_about_language_models_is_kept(self):
        text = "言語モデルは次の単語を予測します。"
        self.assertEqual(for_replay(text), text)
        self.assertEqual(for_replay("私は言語モデルです。でも手伝うよ。"), "でも手伝うよ。")

    def test_keeps_code_blocks_and_other_text(self):
        text = "看：\n```\n# comment\n- a\n- b\n```\n- x\n- y\n- z"
        self.assertEqual(for_replay(text), text)
        plain = "嗯，我在呢。今天累不累？" * 50
        self.assertEqual(for_replay(plain), plain)


if __name__ == "__main__":
    unittest.main()
