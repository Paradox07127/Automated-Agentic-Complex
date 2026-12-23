from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.spoken import spoken_zh  # noqa: E402


class SpokenZhTest(unittest.TestCase):
    def test_a_word_outside_the_lexicon_is_kept_so_two_names_stay_distinct(self):
        self.assertEqual(spoken_zh("不要删除 staging 数据库，只删除 testing 数据库。"),
                         "不要删除 staging 数据库，只删除 testing 数据库。")

    def test_currency_with_thousands_separators_is_one_amount(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("这台显卡花了$1,299，还挺值的。"), "这台显卡花了1299美元，还挺值的。")
            self.assertEqual(shaper("$1,234.5"), "1234点五美元")
            self.assertEqual(shaper("价格¥10,000元。"), "价格10000元。")

    def test_only_a_clock_time_is_read_as_one(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("比例是 50:50。"), "比例是 50:50。")
            self.assertEqual(shaper("用时 1:02:03。"), "用时 1小时02分03秒。")
            self.assertEqual(shaper("比分 3:05，24:00"), "比分 3点零五分，24点")
            self.assertEqual(shaper("那是 90s 的歌，1990s 也行"), "那是 90年代 的歌，1990年代 也行")
            self.assertEqual(shaper("等 5s，再等 25s"), "等 5秒，再等 25秒")

    def test_a_round_number_of_seconds_is_a_duration_unless_a_decade_is_named(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("大概要等 30s"), "大概要等 30秒")
            self.assertEqual(shaper("超时 10s，重试 2h 后"), "超时 10秒，重试 2小时 后")
            self.assertEqual(shaper("90s 的歌，'90s 也行"), "90年代 的歌，90年代 也行")
            self.assertEqual(shaper("30s待ってください、2h後に"), "30秒待ってください、2小时後に")
            self.assertEqual(shaper("80sの曲"), "80年代の曲")
            self.assertEqual(shaper("wait 30s, then 2h"), "wait 30秒, then 2小时")
            self.assertEqual(shaper("the 30s and the 1930s"), "the 30年代 and the 1930年代")
            self.assertEqual(shaper("80s music"), "80年代 music")

    def test_a_decade_named_by_its_style_and_seconds_named_by_a_timeout(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("90s rock"), "90年代 rock")
            self.assertEqual(shaper("90s Music"), "90年代 Music")
            self.assertEqual(shaper("90s musicians"), "90年代 musicians")
            self.assertEqual(shaper("90s的风格"), "90年代的风格")
            self.assertEqual(shaper("the 30s timeout"), "the 30秒 timeout")
            self.assertEqual(shaper("the 30s 超时"), "the 30秒 超时")
            self.assertEqual(shaper("the 30s jazz"), "the 30年代 jazz")
            self.assertEqual(shaper("等 90s popup 关掉"), "等 90秒 popup 关掉")
            self.assertIn("30秒", shaper("等 30s pop-up 关掉"))
            self.assertEqual(shaper("30s pop up"), "30秒 pop up")

    def test_a_decade_named_by_the_words_beside_it_and_seconds_by_a_wait_or_a_clip(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("90s 的电影"), "90年代 的电影")
            self.assertEqual(shaper("late 90s, the early 80s"), "late 90年代, the early 80年代")
            self.assertEqual(shaper("80s 和 90s 的音乐"), "80年代 和 90年代 的音乐")
            self.assertEqual(shaper("the 80s and 90s"), "the 80年代 and 90年代")
            self.assertEqual(shaper("90sの映画"), "90年代の映画")
            # A word the lists do not name leaves it seconds.
            self.assertEqual(shaper("30s的沉默"), "30秒的沉默")
            self.assertEqual(shaper("20sのカウントダウン"), "20秒のカウントダウン")
            self.assertEqual(shaper("一个 30s 的视频，跑了 60s"), "一个 30秒 的视频，跑了 60秒")
            self.assertEqual(shaper("每 10s 刷新，in 30s"), "每 10秒 刷新，in 30秒")
            self.assertEqual(shaper("10s 到 30s 的广告"), "10秒 到 30秒 的广告")
            self.assertEqual(shaper("倒计时 10s，30s 后"), "倒计时 10秒，30秒 后")
            # A wait or a decade said before it outweighs any word after it but a timer or a music word.
            self.assertEqual(shaper("等 30s 的游戏加载结束，只要 30s 的动画"), "等 30秒 的游戏加载结束，只要 30秒 的动画")
            self.assertEqual(shaper("the 90s left its mark, late 80s each"), "the 90年代 left its mark, late 80年代 each")
            self.assertEqual(shaper("mix of 90s music"), "mix of 90年代 music")
            self.assertEqual(shaper("90s的日剧"), "90年代的日剧")


class SpokenBreezeTest(unittest.TestCase):
    def test_inline_sounds_pass_unchanged(self):
        from voice.spoken import spoken_breeze
        self.assertEqual(spoken_breeze("真好笑[笑]，(laugh)要3.5 GB[叹气](clears throat)。"),
                         "真好笑[笑]，(laugh)要3点五吉[叹气](clears throat)。")


if __name__ == "__main__":
    unittest.main()
