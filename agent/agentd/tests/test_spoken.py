from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.spoken import spoken_zh  # noqa: E402


class SpokenZhTest(unittest.TestCase):
    def test_lexicon_words_become_chinese(self):
        self.assertEqual(spoken_zh("我帮你打开了Chrome，GitHub上有3个新的PR。"),
                         "我帮你打开了谷歌浏览器，代码仓库上有3个新的合并请求。")
        self.assertEqual(spoken_zh("OK，没问题~"), "好的，没问题~")
        self.assertEqual(spoken_zh("codex 的任务完成了，Claude 在等你"), "扣德克斯 的任务完成了，克劳德 在等你")

    def test_a_lexicon_word_stays_when_the_chinese_it_ends_with_follows(self):
        self.assertEqual(spoken_zh("你的 GitHub 仓库有一个新的 pull request。"), "你的 GitHub 仓库有一个新的 pull request。")
        self.assertEqual(spoken_zh("我用 Chrome 浏览器打开了"), "我用 Chrome 浏览器打开了")
        self.assertEqual(spoken_zh("这个API接口返回了空数据"), "这个API接口返回了空数据")

    def test_a_number_with_a_unit_letter_gets_the_chinese_unit(self):
        self.assertEqual(spoken_zh("这个API的QPS大概是1.2k左右。"), "这个接口的每秒请求数大概是1点二千左右。")
        self.assertEqual(spoken_zh("大约5km远"), "大约5公里远")

    def test_a_number_with_a_storage_unit_is_read_as_a_number(self):
        self.assertEqual(spoken_zh("内存有16GB了"), "内存有16吉了")
        self.assertEqual(spoken_zh("128KB的文件"), "128开的文件")
        self.assertEqual(spoken_zh("用了2TB硬盘"), "用了2提硬盘")
        self.assertEqual(spoken_zh("16G内存"), "16吉内存")

    def test_digits_beside_letters_are_read_one_by_one(self):
        self.assertEqual(spoken_zh("下午3:30开会，地点在B2-301。"), "下午3点半开会，地点在必二杠三零一。")

    def test_a_word_outside_the_lexicon_stays_and_an_acronym_is_spelled(self):
        self.assertEqual(spoken_zh("版本v5turbo比v2快3倍。"), "版本维五turbo比维二快3倍。")
        self.assertEqual(spoken_zh("你可以试试Cursor，挺好用的。"), "你可以试试Cursor，挺好用的。")
        self.assertEqual(spoken_zh("看看PPT"), "看看披披提")

    def test_a_word_outside_the_lexicon_is_kept_so_two_names_stay_distinct(self):
        self.assertEqual(spoken_zh("不要删除 staging 数据库，只删除 testing 数据库。"),
                         "不要删除 staging 数据库，只删除 testing 数据库。")

    def test_a_clause_with_nothing_left_to_say_stays_as_written(self):
        self.assertEqual(spoken_zh("Nice!"), "Nice!")

    def test_capital_w_is_watt_and_lower_case_w_is_wan(self):
        self.assertEqual(spoken_zh("电源功率65W"), "电源功率65瓦")
        self.assertEqual(spoken_zh("大概2w人"), "大概2万人")

    def test_degree_sign_with_capital_c_reads_like_the_celsius_sign(self):
        self.assertEqual(spoken_zh("气温-3.5°C。"), spoken_zh("气温-3.5℃。"))
        self.assertEqual(spoken_zh("气温-3.5°C。"), "气温零下3点五度。")

    def test_markdown_and_file_names(self):
        self.assertEqual(spoken_zh("**注意**：请检查`config.json`文件。"), "注意：请检查配置文件。")

    def test_currency_symbols(self):
        self.assertEqual(spoken_zh("价格是$19.99，大约¥140元。"), "价格是19点九九美元，大约140元。")
        self.assertEqual(spoken_zh("€5和£3"), "5欧元和3英镑")

    def test_emoji_go(self):
        self.assertEqual(spoken_zh("太棒了😊！👍🏻"), "太棒了！")

    def test_a_colon_or_point_between_digits_is_spelled_out_as_the_tts_server_cuts_there(self):
        self.assertEqual(spoken_zh("气温-3.5℃，湿度80%"), "气温零下3点五度，湿度80%")
        self.assertEqual(spoken_zh("涨了12.5%"), "涨了百分之12点五")
        self.assertEqual(spoken_zh("从1.5-2.05倍"), "从1点五-2点零五倍")
        self.assertEqual(spoken_zh("3:05和10:00"), "3点零五分和10点")

    def test_currency_with_thousands_separators_is_one_amount(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("这台显卡花了$1,299，还挺值的。"), "这台显卡花了1299美元，还挺值的。")
            self.assertEqual(shaper("$1,234.5"), "1234点五美元")
            self.assertEqual(shaper("价格¥10,000元。"), "价格10000元。")

    def test_a_lone_star_between_blanks_or_letters_is_times(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("把 max 改成 2 * 3。"), "把 max 改成 2 乘 3。")
            self.assertEqual(shaper("等于2*3"), "等于2乘3")
            self.assertEqual(shaper("**注意** `max` *好*"), "注意 max 好")

    def test_only_a_clock_time_is_read_as_one(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("比例是 50:50。"), "比例是 50:50。")
            self.assertEqual(shaper("用时 1:02:03。"), "用时 1小时02分03秒。")
            self.assertEqual(shaper("比分 3:05，24:00"), "比分 3点零五分，24点")
            self.assertEqual(shaper("那是 90s 的歌，1990s 也行"), "那是 90年代 的歌，1990年代 也行")
            self.assertEqual(shaper("等 5s，再等 25s"), "等 5秒，再等 25秒")

    def test_a_clause_of_english_words_is_shaped(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("Nice work everyone 😊"), "Nice work everyone ")
            self.assertEqual(shaper("😊"), "😊")

    def test_digits_with_two_or_more_points_read_each_group(self):
        from voice.spoken import spoken_breeze
        for shaper in (spoken_zh, spoken_breeze):
            self.assertEqual(shaper("升级到 1.2.3 就好。"), "升级到 1点2点3 就好。")
            self.assertEqual(shaper("连 127.0.0.1 试试。"), "连 127点0点0点1 试试。")

    def test_card_suits_and_stars_are_read(self):
        from voice.spoken import spoken_breeze
        self.assertEqual(spoken_breeze("我出♠A，♥2♣3♦4。"), "我出黑桃A，红桃2梅花3方块4。")
        self.assertEqual(spoken_breeze("评分 ★★★★。"), "评分 4星。")
        self.assertEqual(spoken_breeze("★，☆☆"), "星，2星")
        self.assertEqual(spoken_breeze("完成 ✓ 三项。"), "完成  三项。")
        self.assertEqual(spoken_zh("我出♠A。"), "我出黑桃诶。")

    def test_chinese_the_frontend_reads_is_left_alone(self):
        for text in ("今天是2026年12月4日，湿度80%。", "第1、2、3步都完成了（共3步）。", "气温-3℃"):
            self.assertEqual(spoken_zh(text), text)


class SpokenBreezeTest(unittest.TestCase):
    def test_english_words_stay_as_written(self):
        from voice.spoken import spoken_breeze
        for text in ("先看 README，再改 JSON 配置。", "你的 GitHub 仓库有一个新的 pull request。", "这个bug在Mac上出现了，e-mail也发了"):
            self.assertEqual(spoken_breeze(text), text)

    def test_numbers_units_times_and_file_names_read_as_spoken_zh_reads_them(self):
        from voice.spoken import spoken_breeze
        self.assertEqual(spoken_breeze("模型有3.5 GB，14:30前下完。"), "模型有3点五吉，14点半前下完。")
        for text in ("模型有3.5 GB，14:30前下完。", "价格是$19.99，气温-3.5℃，涨了12.5%。", "改好了notes.md",
                     "用了2TB，大约5km远", "3:05和10:00"):
            self.assertEqual(spoken_breeze(text), spoken_zh(text))

    def test_letters_stay_as_written_and_digits_beside_them_are_read(self):
        from voice.spoken import spoken_breeze
        self.assertEqual(spoken_breeze("OK，这个API很快"), "OK，这个API很快")
        self.assertEqual(spoken_breeze("GPT4和gpt-4o都在"), "GPT四和gpt杠四o都在")

    def test_a_sharp_after_a_letter_is_read(self):
        from voice.spoken import spoken_breeze
        self.assertEqual(spoken_breeze("这个用 C# 写比较快。"), "这个用 C sharp 写比较快。")
        self.assertEqual(spoken_zh("这个用 C# 写比较快。"), "这个用 西升 写比较快。")
        self.assertEqual(spoken_breeze("## 标题 #3"), " 标题 3")

    def test_inline_sounds_pass_unchanged(self):
        from voice.spoken import spoken_breeze
        self.assertEqual(spoken_breeze("真好笑[笑]，(laugh)要3.5 GB[叹气](clears throat)。"),
                         "真好笑[笑]，(laugh)要3点五吉[叹气](clears throat)。")


if __name__ == "__main__":
    unittest.main()
