"""Reply-language detection and the per-turn tag."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.language import ReplyLanguage, detect


class DetectTests(unittest.TestCase):
    def test_chinese_mixed_with_english_terms_stays_chinese(self):
        self.assertEqual(detect("帮我看下这个 build error"), "zh-Hans")

    def test_kana_is_japanese(self):
        self.assertEqual(detect("このファイルを開いてください"), "ja")
        self.assertEqual(detect("今日はいい天気ですね"), "ja")

    def test_code_alone_is_undecided(self):
        self.assertIsNone(detect("```python\ndef build_error_report(path):\n    return open(path).read()\n```"))
        self.assertIsNone(detect("`git rebase --onto main feature branch`"))


class InitialPinTests(unittest.TestCase):
    def test_auto_starts_in_the_display_language_and_follows_a_change_of_it(self):
        lang = ReplyLanguage("ja")
        self.assertEqual(lang.tag("auto"), "<reply_language>Japanese</reply_language>")
        lang.observe("auto", "Can you check why the build failed?")
        self.assertEqual(lang.current("auto"), "en")
        lang.follow("zh-Hans")
        self.assertEqual(lang.current("auto"), "zh-Hans")
        self.assertEqual(lang.current("ja"), "ja")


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

    def test_a_fixed_setting_ignores_messages(self):
        lang = ReplyLanguage()
        lang.observe("ja", "Can you check why the build failed?")
        self.assertEqual(lang.current("ja"), "ja")
        self.assertEqual(lang.tag("en"), "<reply_language>English</reply_language>")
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
