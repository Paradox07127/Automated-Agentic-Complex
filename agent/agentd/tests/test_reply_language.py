"""The language her reply is asked for in."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.language import ReplyLanguage


class ReplyLanguageTests(unittest.TestCase):
    def test_auto_starts_in_chinese_and_follows_clear_messages_only(self):
        lang = ReplyLanguage()
        self.assertEqual(lang.current("auto"), "zh-Hans")
        lang.observe("auto", "Can you check why the build failed?")
        self.assertEqual(lang.current("auto"), "en")
        self.assertEqual(lang.tag("auto"), "<reply_language>English</reply_language>")
        lang.observe("auto", "42")
        self.assertEqual(lang.current("auto"), "en")
        lang.observe("auto", "このファイルを開いてください")
        self.assertEqual(lang.tag("auto"), "<reply_language>Japanese</reply_language>")
        for undecided in ("了解", "確認", "大丈夫", "明日の会議資料", "main.py"):
            lang.observe("auto", undecided)
            self.assertEqual(lang.current("auto"), "ja", undecided)
        lang.observe("auto", "开始")
        self.assertEqual(lang.current("auto"), "zh-Hans")
        lang.observe("auto", "帮我看下这个 build error")
        self.assertEqual(lang.tag("auto"), "<reply_language>Simplified Chinese</reply_language>")
        lang.observe("auto", "我的の电脑有点卡")
        self.assertEqual(lang.current("auto"), "zh-Hans")

    def test_auto_replies_in_the_voice_s_language_while_she_has_one(self):
        voice = ["zh"]
        lang = ReplyLanguage("en", voice=lambda: voice[0])
        lang.observe("auto", "Can you check why the build failed?")
        self.assertEqual(lang.current("auto"), "zh-Hans")
        self.assertEqual(lang.tag("auto"), "<reply_language>Simplified Chinese</reply_language>")
        self.assertEqual(lang.current("en"), "en", "a language the user picked wins over the voice")
        self.assertIsNone(lang.current("harness"))
        voice[0] = "ja"
        self.assertEqual(lang.current("auto"), "ja")
        voice[0] = None
        self.assertEqual(lang.current("auto"), "en", "without a voice her words pin it again")


if __name__ == "__main__":
    unittest.main()
