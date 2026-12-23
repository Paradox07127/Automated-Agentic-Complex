"""How the words of a request bound what she may do: saves, looks and presses."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live.desktop import Action, Refused
from live.intent import needs_view
from brain.request_bounds import forbids_save, forbids_send, needs_save
from live.steps import ClickSteps
from test_live_review import view


class SaveWords(unittest.TestCase):
    def test_a_negation_covers_every_effect_listed_after_it(self):
        for goal in ('Type "Bob" in Name, don\'t send, submit or save', "Don't submit, send, or save it.",
                     'Type "Bob" in Name, without sending, submitting or saving', '在姓名里输入"Bob"，不要保存、提交或者发送',
                     "送信も提出も保存もしないで"):
            with self.subTest(goal=goal):
                self.assertTrue(forbids_save(goal))
                self.assertTrue(forbids_send(goal))
                self.assertFalse(needs_save(goal))

    def test_a_negation_does_not_reach_a_save_outside_its_list(self):
        for goal in ("Save it, don't send", "Type hello, don't send, save it",
                     "输入hello，保存，不要发送", "helloと入力して保存して、送信しないで"):
            with self.subTest(goal=goal):
                self.assertFalse(forbids_save(goal))
                self.assertTrue(needs_save(goal))
                self.assertTrue(forbids_send(goal))
        self.assertTrue(forbids_save("Capture the screen and don't save"))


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
                self.assertEqual(needs_view(text, "ask"), view)


class ClickGrammar(unittest.TestCase):
    def test_a_quote_with_more_words_after_it_and_a_clicking_that_is_no_order_name_no_step(self):
        for goal, titles in (
                ("先点保存，然后点击「删除」以外的任何按钮", ("保存", "删除")), ("先点保存，再点击『发送』前面的复选框", ("保存", "发送")),
                ("点击保存，然后点「付款」左边那个按钮，再点关闭", ("保存", "付款")),
                ("Click Save, then click 'Delete' ... no wait, click Close", ("Save", "Delete")),
                ('Click Save, then press "Send" only if I say so, then click Close', ("Save", "Send")),
                ("Click Save, without clicking Delete, then click Close.", ("Save", "Delete")),
                ("Click Save, instead of pressing Send, click Close.", ("Save", "Send")),
                ("Press OK; no clicking Pay; press Done", ("OK", "Pay")),
                ("Click Save, I keep clicking Pay by mistake, then click Close", ("Save", "Pay"))):
            page = view((0, "AXWindow", "Setup", ""), *((1, "AXButton", title, "") for title in titles))
            steps = ClickSteps(goal)
            named, other = (Action({"action": "press", "element_id": title}, dict(x=20, y=60, width=120, height=24), title)
                            for title in titles)
            with self.subTest(goal=goal):
                steps.check(named, page, None)
                steps.applied(named, True, True, page)
                with self.assertRaises(Refused):
                    steps.check(other, page, dict(verified=True))


if __name__ == "__main__":
    unittest.main()
