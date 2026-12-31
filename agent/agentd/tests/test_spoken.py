from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.spoken import spoken_breeze, spoken_zh  # noqa: E402


class SpokenTest(unittest.TestCase):
    def test_a_voice_that_reads_english_gets_the_text_as_written(self):
        as_written = ("16GB 内存，MP3，3:20 出发，90s 的歌，v1.2.3，config.json", "$1,299，¥1.5万，-3.5℃，127.0.0.1，等 30s，跑了 5km",
                      "用 VS Code 看 GitHub 的 PR #12", "2 * 3，a*b，2**3，C# 和 F#", "真好笑[笑]，(laugh)要3.5 GB[叹气](clears throat)。",
                      "🎉", "**", "先把环境变量改一下")
        for written, said in (*((text, text) for text in as_written),
                              ("## 标题\n* 用 `MP3` 和 **16GB**🎉", "标题\n用 MP3 和 16GB"),
                              ("♠A，★★★ 和 ☆", "黑桃A，3星 和 星")):
            with self.subTest(written=written):
                self.assertEqual(spoken_breeze(written), said)

    def test_a_chinese_voice_gets_what_it_reads_wrong_spelled_out(self):
        for written, said in (("请等待3600s后重试。倒计时 1000s。1990s 的歌。", "请等待3600秒后重试。倒计时 1000秒。1990年代 的歌。"),
                              ("那是 90s 的歌，'20s 也行，等 90s", "那是 90年代 的歌，20年代 也行，等 90秒"),
                              ("the 90s timeout，30s 的歌", "the 90秒 timeout，30秒 的歌"),
                              ("预算 $10k。¥1.5万元，￥3w，€2亿。", "预算 10千美元。1点五万元，3万元，2亿欧元。"),
                              ("这台显卡花了$1,299，还挺值的。", "这台显卡花了1299美元，还挺值的。"),
                              ("比例是 50:50。", "比例是 50:50。"),
                              ("用时 1:02:03。", "用时 1小时02分03秒。"),
                              ("比分 3:05，24:00", "比分 3点零五分，24点"),
                              ("超时 10s，重试 2h 后", "超时 10秒，重试 2小时 后"),
                              ("这块 4K 显示器，5G 网络，3-4K 的", "这块 4K 显示器，5G 网络，3-4K 的"),
                              ("第 3 T 恤", "第 3 T 恤"),
                              ("20k 粉丝，100W 充电，跑了 5km", "20千 粉丝，100瓦 充电，跑了 5公里"),
                              ("用 VS Code 打开", "用 维艾斯 Code 打开"), ("VSCode debug 一下", "维艾斯 Code 调试 一下"),
                              ("A vs B，看 code", "诶 对比 必，看 代码"),
                              ("MP3，C#，2 * 3，config.json", "艾姆披三，西升，2 乘 3，配置"),
                              ("不要删除 staging 数据库，只删除 testing 数据库。", "不要删除 staging 数据库，只删除 testing 数据库。")):
            with self.subTest(written=written):
                self.assertEqual(spoken_zh(written), said)
