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


class SpokenBreezeTest(unittest.TestCase):
    def test_inline_sounds_pass_unchanged(self):
        from voice.spoken import spoken_breeze
        self.assertEqual(spoken_breeze("真好笑[笑]，(laugh)要3.5 GB[叹气](clears throat)。"),
                         "真好笑[笑]，(laugh)要3点五吉[叹气](clears throat)。")


if __name__ == "__main__":
    unittest.main()
