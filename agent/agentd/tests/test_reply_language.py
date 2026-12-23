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

    def test_a_picked_language_wins_over_the_user_s_and_harness_names_none(self):
        lang = ReplyLanguage()
        lang.observe("en", "帮我看下这个")
        self.assertEqual(lang.current("en"), "en")
        self.assertIsNone(lang.current("harness"))


if __name__ == "__main__":
    unittest.main()
