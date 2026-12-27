from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.spoken import spoken_breeze, spoken_zh  # noqa: E402


class SpokenTest(unittest.TestCase):
    def test_four_digit_seconds_in_a_timer_are_not_decades(self):
        for shape in (spoken_zh, spoken_breeze):
            self.assertEqual(shape("请等待3600s后重试。倒计时 1000s。1990s 的歌。"),
                             "请等待3600秒后重试。倒计时 1000秒。1990年代 的歌。")

    def test_currency_follows_the_whole_amount(self):
        for shape in (spoken_zh, spoken_breeze):
            self.assertEqual(shape("预算 $10k。¥1.5万元，￥3w，€2亿。"),
                             "预算 10千美元。1点五万元，3万元，2亿欧元。")

    def test_amounts_times_and_decades_are_said_as_what_they_are(self):
        for written, said in (("这台显卡花了$1,299，还挺值的。", "这台显卡花了1299美元，还挺值的。"),
                              ("比例是 50:50。", "比例是 50:50。"),
                              ("用时 1:02:03。", "用时 1小时02分03秒。"),
                              ("比分 3:05，24:00", "比分 3点零五分，24点"),
                              ("那是 90s 的歌，1990s 也行", "那是 90年代 的歌，1990年代 也行"),
                              ("1990s后期的电影，3600s后", "1990年代后期的电影，3600秒后"),
                              ("超时 10s，重试 2h 后", "超时 10秒，重试 2小时 后"),
                              ("the 30s timeout", "the 30秒 timeout"),
                              ("等 30s 的游戏加载结束", "等 30秒 的游戏加载结束"),
                              ("这块 4K 显示器，2K 也行", "这块 4K 显示器，2K 也行"),
                              ("5G 网络比 4G 快", "5G 网络比 4G 快"),
                              ("片源是 3-4K 的", "片源是 3-4K 的"),
                              ("第 3 T 恤", "第 3 T 恤"),
                              ("20k 粉丝，100W 充电，跑了 5km", "20千 粉丝，100瓦 充电，跑了 5公里")):
            for shaper in (spoken_zh, spoken_breeze):
                with self.subTest(written=written, shaper=shaper.__name__):
                    self.assertEqual(shaper(written), said)

    def test_the_editor_vs_code_keeps_its_name(self):
        for written, said in (("用 VS Code 打开", "用 维艾斯 Code 打开"), ("VSCode debug 一下", "维艾斯 Code 调试 一下"),
                              ("A vs B，看 code", "诶 对比 必，看 代码")):
            with self.subTest(written=written):
                self.assertEqual(spoken_zh(written), said)

    def test_a_word_outside_the_lexicon_and_an_inline_sound_are_kept(self):
        self.assertEqual(spoken_zh("不要删除 staging 数据库，只删除 testing 数据库。"),
                         "不要删除 staging 数据库，只删除 testing 数据库。")
        self.assertEqual(spoken_breeze("真好笑[笑]，(laugh)要3.5 GB[叹气](clears throat)。"),
                         "真好笑[笑]，(laugh)要3点五吉[叹气](clears throat)。")
