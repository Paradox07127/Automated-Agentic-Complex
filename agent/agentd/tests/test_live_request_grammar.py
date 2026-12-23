"""The few phrases of a request read on this computer: no look at the screen, a take-over, and a form with a private value."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live.form import Form, parse
from live.intent import no_view, takes_over


class ViewWords(unittest.TestCase):
    def test_a_negation_of_what_the_screen_shows_is_a_negation_of_the_screen(self):
        # Phrasing -> whether she may look.
        table = (
            ("Please don't look at what is shown on my screen", False), ("Ignore whatever's on my screen", False),
            ("Summarize my notes without capturing or sharing my screen", False), ("请不要截取或读取我屏幕上的任何内容", False),
            ("画面を見たり、使ったりしないで", False), ("画面に映っているものを見ないでください", False),
            ("Read the screen, don't share it", True), ("Why is there no content on my screen?", True),
            ("不要保存，读一下屏幕上的内容", True), ("保存しないで、画面の内容を読んで", True),
        )
        for text, view in table:
            with self.subTest(text=text):
                self.assertEqual(no_view(text), not view)


class TakeOver(unittest.TestCase):
    def test_only_a_line_that_says_nothing_else_takes_over(self):
        for text in ("我来", "我自己来吧", "剩下的我来", "停，我来操作", "I'll take over", "Let me do it", "自分でやります"):
            self.assertTrue(takes_over(text), text)
        for text in ("填好姓名，剩下的我来", "我来看看你点得对不对", "Fill in the name, I'll do the rest", "点击「我来」"):
            self.assertFalse(takes_over(text), text)


class DictatedForm(unittest.TestCase):
    def test_a_form_is_one_field_one_quoted_value_named_buttons_and_a_final_text(self):
        for goal, form in (
                ("在代号填入「BLUE」，点击审核，最后显示「完成」。", Form("代号", "BLUE", ("审核",), "完成")),
                ("在姓名里填入“小明”，点击「下一步」两次，点击完成，最后显示“好了”", Form("姓名", "小明", ("下一步", "下一步", "完成"), "好了")),
                ('Fill in the "First name" field with "Al", click Next twice, check the page shows "Ok"',
                 Form("firstname", "Al", ("Next", "Next"), "Ok")),
                ("名前に「A」を入力して、確認をクリックして、「完了」と表示される", Form("名前", "A", ("確認",), "完了"))):
            self.assertEqual(parse(goal), form, goal)
        for goal in ('Fill Name with "Bob" and save', "把这个表填完", "在代号填入「BLUE」，点击审核，然后告诉我结果",
                     '在代号填入"B\\"L"，点击审核，最后显示「完成」'):
            self.assertIsNone(parse(goal), goal)


if __name__ == "__main__":
    unittest.main()
