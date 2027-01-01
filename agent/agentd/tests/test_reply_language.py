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

    def test_stray_english_does_not_switch_and_a_short_chinese_answer_switches_back(self):
        lang = ReplyLanguage()
        for stray in ("ok", "lol", "OK good", "npm run build", "git push to origin", "thanks", "README.md"):
            lang.observe("auto", stray)
            self.assertEqual(lang.current("auto"), "zh-Hans", stray)
        for short in ("好", "嗯", "行吧", "OK 好"):
            lang.observe("auto", "How are you today?")
            self.assertEqual(lang.current("auto"), "en")
            lang.observe("auto", "What does 好 mean?")
            self.assertEqual(lang.current("auto"), "en")
            lang.observe("auto", short)
            self.assertEqual(lang.current("auto"), "zh-Hans", short)

    def test_a_short_everyday_english_sentence_switches_and_one_english_word_in_chinese_does_not(self):
        for sentence in ("Good morning!", "Thank you", "Play some music", "Let's play chess", "Tell me a story", "Sing a song"):
            lang = ReplyLanguage()
            lang.observe("auto", sentence)
            self.assertEqual(lang.current("auto"), "en", sentence)
        for mixed in ("good 早", "play 音乐", "来点 music 吧", "说声 good morning"):
            lang = ReplyLanguage("en")
            lang.observe("auto", mixed)
            self.assertEqual(lang.current("auto"), "zh-Hans", mixed)

    def test_what_follows_a_link_without_a_space_counts(self):
        lang = ReplyLanguage("en")
        lang.observe("auto", "https://example.com/，能帮我看看这个吗？")
        self.assertEqual(lang.current("auto"), "zh-Hans")

    def test_speech_is_recognized_in_a_new_language_only_after_two_typed_messages_in_it(self):
        lang = ReplyLanguage()
        lang.observe("auto", "How are you today?")
        for spoken in ("Knee how are you there", "Can you hear me now?"):
            lang.observe("auto", spoken, typed=False)
        self.assertEqual((lang.current("auto"), lang.listening("auto")), ("en", "zh-Hans"))
        lang.observe("auto", "ok")
        lang.observe("auto", "Can you open the file?")
        self.assertEqual(lang.listening("auto"), "en")
        lang.observe("auto", "好")
        self.assertEqual(lang.listening("auto"), "en")
        lang.observe("auto", "打开文件")
        self.assertEqual((lang.listening("auto"), lang.listening("ja"), lang.listening("harness")), ("zh-Hans", "ja", None))

    def test_a_picked_language_wins_over_the_user_s_and_harness_names_none(self):
        lang = ReplyLanguage()
        lang.observe("en", "帮我看下这个")
        self.assertEqual(lang.current("en"), "en")
        self.assertIsNone(lang.current("harness"))
