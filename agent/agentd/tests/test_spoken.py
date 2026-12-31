from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.spoken import broken, spoken_breeze, spoken_english, spoken_zh  # noqa: E402


class SpokenTest(unittest.TestCase):
    def said(self, voice, cases):
        for written, said in cases:
            with self.subTest(written=written):
                self.assertEqual(voice(written), said)

    def test_a_voice_that_reads_english_gets_what_it_reads_right_as_written(self):
        self.said(spoken_breeze, ((text, text) for text in (
            "16GB 内存，MP3，v1.2.3，config.toml，85% 和 92.5%", "4K，5G 网络，等 5 分钟，2026 年 12 月 31 日", "用 VS Code 看 GitHub 的 PR，按 Ctrl+C",
            "a*b，2**3，C++，user_name", "iOS / Android，File > Open，A - 歌名", "真好笑[笑]，(laugh)要3.5 GB[叹气](clears throat)。", "那家店（就是上次那家）又开了", "谢谢（ありがとう！）", "早上好呀～", "🎉", "**",
            "比分 2-1，手机 13800138000，房间 B2-301，127.0.0.1", "GPT-5.2 和 Claude Opus 4.5", "先把环境变量改一下",
            "2架歼-20 和东风-41", "3栋-502 室，上午-3点", "好呀～3点见，还有 10分钟～2点开会", "16g 内存")))

    def test_a_voice_that_reads_english_gets_marks_and_faces_out_and_notations_in_words(self):
        self.said(spoken_breeze, (
            ("## 标题\n* 用 `MP3` 和 **16GB**🎉", "标题\n用 MP3 和 16GB"), ("♠A，★★★ 和 ☆，★★★★☆", "黑桃A，3星 和 星，4星"),
            ("辛苦啦 (๑•̀ㅂ•́)و✧ 休息吧。哎嘿 ╮(╯▽╰)╭ 没办法", "辛苦啦，休息吧。哎嘿，没办法"), ("收到！(≧▽≦)", "收到！"), ("好累哦 T_T 想睡觉", "好累哦，想睡觉"),
            ("【提醒】明天带伞，点【保存】", "提醒，明天带伞，点【保存】"), ("① 重启\n② 换线", "1、重启\n2、换线"), ("看 PR #12", "看 PR 12号"), ("打 400-820-8820 或 010-62345678", "打 4008208820 或 01062345678"),
            ("1,024 个，12,846 步，100,020 次，1,350,000 次，120,000,500 人，¥12,846.50", "1024 个，一万二千八百四十六 步，十万零二十 次，一百三十五万 次，一亿二千万零五百 人，12846.5元"), ("左偏 -12 个像素，体力-1，气温-3.5℃，跌了 -2.5%", "左偏 负12 个像素，体力负1，气温零下3.5度，跌了 负2.5%"),
            ("2026-12-31 和 2027/01/05", "2026年12月31日 和 2027年1月5日"), ("我 100% 支持，90%-100%，0-100%", "我 百分之百 支持，90%到百分之百，0到百分之百"), ("圆周率 3.14159，99.99%", "圆周率 3点一四一五九，百分之99点九九"), ("90s 的歌，'80s，等 30s，花了 60s", "90年代 的歌，80年代，等 30秒，花了 60秒"),
            ("3-5 天，10~15 分钟，90%-95%，18~25℃，3km-5km", "3到5 天，10到15 分钟，90%到95%，18到25度，3到5公里"), ("周一-周五，1月3日~1月7日，1 月-3 月", "周一到周五，1月3日到1月7日，1 月到3 月"),
            ("30分钟-1小时，半小时~2 小时，1个月-3个月，500米 - 2公里，第3章-第5章", "30分钟到1小时，半小时到2 小时，1个月到3个月，500米到2公里，第3章到第5章"),
            ("09:00-18:00，23:00-7:00，上午9点-下午5点", "9点到18点，23点到7点，上午9点到下午5点"), ("10,000-20,000 步，8G-16G，120°-125°，9点—12点，3—5 天", "一万到二万 步，8到16G，120到125度，9点到12点，3到5 天"),
            ("-10~-5℃，-10℃~-5℃，-5%~-3%，降到-5度", "零下10到零下5度，零下10度到零下5度，负5%到负3%，降到负5度"),
            ("$1,299，¥1.5万，¥500-800，-￥35.00，$1.5M，$2B，-12,345 元", "1299美元，1.5万元，500到800元，负35元，150万美元，20亿美元，负一万二千三百四十五 元"), ("3:30-14:05，还剩 25:00，用时 1:02:03", "3点半到14点零五分，还剩 25分钟，用时 1小时2分3秒"),
            ("去 7-11 便利店", "去 Seven Eleven 便利店"), ("16:9，50:50，1/3 的人，7/10", "16比9，50比50，3分之1 的人，10分之7"), ("5km，1.5L，25m²，60km/h，20MB/s，144Hz", "5公里，1.5升，25平方米，60公里每小时，20MB每秒，144赫兹"),
            ("2 * 3，1 + 1 = 2，3 - 5 = -2，5-3=2，x > 5，设置 → 语音", "2乘3，1加1等于2，3减5等于负2，5减3等于2，x大于5，设置，语音"), ("getUserInfo()，src/main，v0.1.0-beta", "get user info，src main，v0.1.0 beta")))

    def test_an_english_line_gets_marks_and_faces_out_and_what_is_read_wrong_in_words(self):
        self.said(spoken_english, (
            ("It took 200ms, 2.5s and 1h. 1,200km, 120cm, 23kg, 12GB, 60km/h, 20MB/s, 24fps.",
             "It took 200 milliseconds, 2.5 seconds and 1 hour. 1,200 kilometers, 120 centimeters, 23 kilograms, 12 gigabytes, 60 kilometers per hour, 20 megabytes per second, 24 frames per second."),
            ("It is -5°C, not 75°F or 36.8℃. Turn it 90°.", "It is minus 5 degrees, not 75 degrees Fahrenheit or 36.8 degrees. Turn it 90 degrees."),
            ("Upgrade to v2.3.1, from 1.4.0. v3 is out.", "Upgrade to version 2 point 3 point 1, from 1 point 4 point 0. version 3 is out."),
            ("Wait 3-5 days, 10~15 min, 12–18, 5km - 8km, 9:00-18:00, 90%-95%.", "Wait 3 to 5 days, 10 to 15 minutes, 12 to 18, 5 to 8 kilometers, 9:00 to 18:00, 90% to 95%."),
            ("$1,299, €50, £8, $1, $12.50, $1.5M, $2 billion, $10-20.",
             "1,299 dollars, 50 euros, 8 pounds, 1 dollar, 12 dollars and 50 cents, 1.5 million dollars, 2 billion dollars, 10 to 20 dollars."),
            ("At 07:05 on 2026-12-31, for 1:02:03.", "At 7:05 on December 31, 2026, for 1 hour 2 minutes 3 seconds."),
            ("If a > b or x <= 5, 1 + 1 = 2, 2 * 3. Settings → Voice.", "If a is greater than b or x is at most 5, 1 plus 1 equals 2, 2 times 3. Settings, Voice."),
            ("So happy 🎉 Let's go 😊 You did it (^_^) well done! ♠A, 10♥, ★★★★☆", "So happy  Let's go  You did it, well done! A of spades, 10 of hearts, 4 stars"),
            ("$10/month, US$20, $5k-$10k. Good night ♥", "10 dollars per month, 20 dollars, 5 to 10 thousand dollars. Good night "),
            ("It took 30s, a 20s timer, 60s left. Wait 90s.", "It took 30 seconds, a 20 seconds timer, 60 seconds left. Wait 90 seconds."),
            ("In the 90s it took 30s to load. Back in 45s, hold for 60s each side. Set to 2m 30s.", "In the 90s it took 30 seconds to load. Back in 45 seconds, hold for 60 seconds each side. Set to 2m 30 seconds."),
            ("The timeout is 60s by default, the delay 10s. It takes 5-10s, or 10s-20s.", "The timeout is 60 seconds by default, the delay 10 seconds. It takes 5 to 10 seconds, or 10 to 20 seconds."),
            ("$100-200/month, $0.50/GB.", "100 to 200 dollars per month, 50 cents per GB."),
            ("# Title\nUse **bold** and `getUserInfo()` in src/main.", "Title\nUse bold and get user info in src main.")))

    def test_an_english_line_keeps_what_is_read_right_as_written(self):
        self.said(spoken_english, ((text, text) for text in (
            "I'm glad you're back. How was your day?", "85% of 1,024 files, 1/3 of them, a well-known 16:9 screen, 3:30 PM, issue #128.",
            "File > Open, iOS / Android, 555-1234, B2-301, 2-1, 4K, 5G, 5m, Ctrl+C, GPT-5.2, 24/7, 9/11, notes.txt.", "(laugh) See you in the 90s.", "🎉",
            "She's in her 20s.", "I love 90s music.", "The early 90s were fun.", "Music from the '90s.", "In late 1990s films, or 2020s ones.", "The 80s and 90s.", "People in their 20s-30s.",
            "My iPhone 6s is old.", "You have a pair of 8s.", "I - I don't know.", "a V8 engine", "I love the sound of a V8.", "Ford V8, Chevy V8.",
            "Tonight it drops to the low 20s.", "Highs in the upper 80s, lows in the low 60s.", "There are 100s of options, in 1000s of files.", "Two Xbox 360s, please.", "A squad of F-16s flew by.",
            "She got all 10s from the judges.", "1s and 0s", "Boeing 747s", "I rolled 6s.", "In 90s films, for 80s music.")))

    def test_breeze_gets_a_spelling_it_says_right(self):
        self.said(broken, (("把 JSON 发到 macOS", "把 J S O N 发到 Mac OS"), ("MySQL 和 PostgreSQL", "My S Q L 和 PostgreSQL"), ("改一下环境变量", "改一下环境 变量"),
                           ("Deploy the JSON on Android, or press Esc.",) * 2))

    def test_a_chinese_voice_gets_what_it_reads_wrong_spelled_out(self):
        self.said(spoken_zh, (("请等待3600s后重试。倒计时 1000s。1990s 的歌。", "请等待3600秒后重试。倒计时 1000秒。1990年代 的歌。"),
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
                              ("不要删除 staging 数据库，只删除 testing 数据库。", "不要删除 staging 数据库，只删除 testing 数据库。")))
