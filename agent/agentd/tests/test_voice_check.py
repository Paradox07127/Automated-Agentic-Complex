"""Assistant-voice detection and the replay rewrite."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.voice_check import for_replay, out_of_voice


class OutOfVoiceTests(unittest.TestCase):
    def test_a_name_holding_ai_is_not_a_self_reference_and_a_curly_apostrophe_is(self):
        for text in ("我是Aiko，很高兴见到你。", "作为Aiden的朋友，我来了。", "Kaiとして頑張る。"):
            with self.subTest(text=text):
                self.assertEqual(out_of_voice(text), [])
                self.assertEqual(for_replay(text), text)
        for text in ("我是AI，没有感情。", "我是AI助手。", "AIとして言えば無理です。", "I’m an AI.", "I'm an AI."):
            with self.subTest(text=text):
                self.assertEqual(out_of_voice(text), ["ai_self_reference"])


class ForReplayTests(unittest.TestCase):
    def test_drops_self_reference_sentence(self):
        cases = {"作为一个AI，我没有感情。不过我会陪着你！": "不过我会陪着你！",
                 "Sure. As an AI, I can't taste it. But it sounds good.": "Sure. But it sounds good.",
                 "ええ。AIとして言えば、無理です。でも手伝うよ。": "ええ。でも手伝うよ。",
                 "嗯。\n我是一个语言模型。\n晚安。": "嗯。\n晚安。"}
        for text, expected in cases.items():
            with self.subTest(text=text):
                self.assertEqual(for_replay(text), expected)
                self.assertEqual(out_of_voice(text), ["ai_self_reference"])

    def test_strips_ai_self_reference_inside_markdown_while_preserving_structure(self):
        self.assertEqual(for_replay("# Plan\n- As an AI, I cannot help.\n- Try this."), "# Plan\n- Try this.")
        self.assertEqual(for_replay("- As an AI, I can't. Try this."), "- Try this.")

    def test_keeps_code_blocks_and_other_text(self):
        text = "看：\n```\n# As an AI, I cannot help.\n- a\n- b\n```\n- x\n- y\n- z"
        self.assertEqual((for_replay(text), out_of_voice(text)), (text, []))
        plain = "嗯，我在呢。今天累不累？" * 50
        self.assertEqual((for_replay(plain), out_of_voice(plain)), (plain, []))


if __name__ == "__main__":
    unittest.main()
