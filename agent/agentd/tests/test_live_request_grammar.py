"""How the words of a request bound what she may do: saves, edits, prohibitions and counted presses."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live.desktop import Action, Refused, check_intent, explicit_result
from live.effects import Effects
from live.intent import needs_view, no_view
from live.language import forbids_action, forbids_save, forbids_send, needs_save, read_only
from live.steps import ClickSteps, form_route, page_advanced, pointing_route
from test_live_review import view


def insert(text):
    return Command("insert", (text,), 1, 1)


def fill(text):
    return Command("fill", (text,), 1, 1)


def click(label):
    return Command("click", (label,), 1, 1)


def key(name):
    return Command("key", (SHORTCUT_MODIFIER + "+" + name,), 1, 1)


def before(effects, command):
    return list(effects.before(command))


def refused(step):
    try:
        step()
    except Refused as exc:
        return exc.code
    return None


VERIFIED = dict(sent=True, verified=True)


class SaveWords(unittest.TestCase):
    def test_a_dictated_save_is_text_to_type_not_a_save(self):
        self.assertFalse(needs_save("type the word save"))
        self.assertFalse(Effects("type the word save").save)
        self.assertTrue(needs_save("type hello and save"))

    def test_a_ban_on_sending_and_submitting_does_not_ban_a_requested_save(self):
        goal = "Fill in the form and save, do not send or submit"
        self.assertFalse(forbids_save(goal))
        self.assertTrue(needs_save(goal))
        self.assertTrue(forbids_send(goal))
        self.assertTrue(forbids_save("不要发送或保存"))

    def test_a_negation_covers_every_effect_listed_after_it(self):
        for goal in ('Type "Bob" in Name, don\'t send, submit or save', "Don't submit, send, or save it.",
                     'Type "Bob" in Name, do not save, submit, or send', 'Type "Bob" in Name, without sending, submitting or saving',
                     '在姓名里输入"Bob"，不要发送、提交或保存', '在姓名里输入"Bob"，不要保存、提交或者发送',
                     "送信も提出も保存もしないで", "送信や保存はしないで"):
            with self.subTest(goal=goal):
                self.assertTrue(forbids_save(goal))
                self.assertTrue(forbids_send(goal))
                self.assertFalse(needs_save(goal))
                self.assertFalse(Effects(goal).save)

    def test_a_negation_does_not_reach_a_save_outside_its_list(self):
        for goal in ("Save it, don't send", "Type hello, save it, don't send or submit", "Type hello, don't send, save it",
                     "输入hello，保存，不要发送", "helloと入力して保存して、送信しないで"):
            with self.subTest(goal=goal):
                self.assertFalse(forbids_save(goal))
                self.assertTrue(needs_save(goal))
                self.assertTrue(forbids_send(goal))
        self.assertTrue(forbids_save("Capture the screen and don't save"))

    def test_an_effect_outside_the_known_ones_does_not_cut_the_negated_list(self):
        for goal in ("Type Bob, don't send, save, or share", "Type Bob, do not share, print, or save",
                     'Type "Bob" in Name, without saving, sharing or printing'):
            with self.subTest(goal=goal):
                self.assertTrue(forbids_save(goal))
                self.assertFalse(needs_save(goal))
                effects = Effects(goal)
                effects.applied(fill("Bob"), VERIFIED)
                self.assertIsNone(effects.final_save(1, 1))
        for goal in ("Type Bob and save it, don't send or share", "Type Bob, don't send, print, save it"):
            with self.subTest(goal=goal):
                self.assertFalse(forbids_save(goal))
                self.assertTrue(needs_save(goal))
                effects = Effects(goal)
                effects.applied(fill("Bob"), VERIFIED)
                self.assertEqual(effects.final_save(1, 1), key("s"))


    def test_a_negated_list_with_an_edit_or_a_modifier_in_it_stays_a_prohibition(self):
        for goal in ("Click Review, do not edit or send", "Click Review, don't send or edit", "Open the draft, never change or submit it",
                     "Type hello, do not send or automatically save", "Type hello, never submit, or save it",
                     "Type Bob, dont reply or save it", "Type hello, do not share, print, or save",
                     "点击审阅，不要发送或者自动保存", "在姓名里输入Bob，不必发送以及保存",
                     "レビューをクリックして、編集や送信はしないで", "helloと入力して、送信や自動保存はしないで",
                     "helloと入力して、返信、送信もしないで",
                     # A list that holds printing, or a Japanese one that opens on a word that is no send or save.
                     "Type Bob and do not send or print", "Type Bob and save it, don't send, share, or print",
                     "名前にBobと入力して、編集も上書き保存もしないで", "名前にBobと入力して、入力も上書き保存もしないで",
                     "フォームに入力して、まだ編集、保存はしないで", "名前にBobと入力して、まだエクスポート、送信はしないで",
                     "名前にBobと入力して、編集と名前を付けて保存はしないで"):
            with self.subTest(goal=goal):
                self.assertTrue(read_only(goal))
                self.assertTrue(forbids_action(goal))
                self.assertFalse(needs_save(goal))
                self.assertEqual(refused(lambda: check_intent(fill("X"), goal)), "read_only")
                self.assertEqual(refused(lambda: check_intent(key("s"), goal, True)), "read_only")
        # A list of sends and saves alone limits only those, and a plain request still acts.
        for goal in ("Type hello, don't send or save", "Type Bob, don't send, save, or share", "在姓名里输入Bob，不要发送或保存",
                     "名前にBobと入力して、送信も保存もしないで", "名前にBobと入力して、送信はしないで",
                     "名前にBobと入力して、まだ送信はしないで", "Click Send", "点发送", "打开 Wi-Fi", "Wi-Fiをオンにして"):
            with self.subTest(goal=goal):
                self.assertFalse(read_only(goal))
                self.assertFalse(forbids_action(goal))


class ViewWords(unittest.TestCase):
    def test_a_negation_covers_every_way_of_looking_listed_after_it(self):
        for text in ("Summarize my notes without capturing or sharing my screen", "avoid capturing or sharing the screen",
                     "without looking at or capturing the screen", "don't look at, read or capture the screen",
                     "Summarize my notes without using, taking or sharing screenshots", "总结我的笔记，不要看或者截取屏幕",
                     "メモを要約して、画面を見たり共有したりしないで", "メモを要約して、スクリーンショットを撮ったり共有したりしないで"):
            with self.subTest(text=text):
                self.assertTrue(no_view(text))
                self.assertFalse(needs_view(text, "ask"))

    def test_a_negation_of_what_the_screen_shows_is_a_negation_of_the_screen(self):
        # Phrasing -> whether she may look.
        table = (
            ("Don't read what's on my screen", False), ("Don't share the contents of my screen", False),
            ("Please don't look at what is shown on my screen", False), ("Ignore whatever's on my screen", False),
            ("Never capture anything on the screen", False),
            ("别读我屏幕上的内容", False), ("不要看我屏幕上显示的东西", False), ("请不要截取或读取我屏幕上的任何内容", False),
            ("画面を見たり、使ったりしないで", False), ("画面の内容を読まないで", False),
            ("画面に映っているものを見ないでください", False), ("画面を読み取らないで", False),
            ("Read what's on my screen", True), ("Why is there no content on my screen?", True),
            ("Don't save, read what's on my screen", True), ("读一下屏幕上的内容", True),
            ("不要保存，读一下屏幕上的内容", True), ("画面の内容を読んで", True), ("保存しないで、画面の内容を読んで", True),
        )
        for text, view in table:
            with self.subTest(text=text):
                self.assertEqual(needs_view(text, "ask"), view)

    def test_a_negation_of_something_else_still_lets_her_look(self):
        for text in ("Capture the screen and don't save", "Read the screen, don't share it",
                     "Don't save, read my screen and tell me what changed", "看一下屏幕，不要保存", "画面を見て、保存しないで"):
            with self.subTest(text=text):
                self.assertFalse(no_view(text))
                self.assertTrue(needs_view(text, "ask"))


class Saves(unittest.TestCase):
    def test_every_requested_value_is_written_before_the_save(self):
        effects = Effects('fill Name with "Ada" and City with "Rome" and save')
        effects.applied(fill("Ada"), VERIFIED)
        self.assertTrue(effects.missing())
        self.assertIsNone(effects.final_save(1, 1))
        effects.applied(fill("Rome"), VERIFIED)
        self.assertEqual(effects.final_save(1, 1), key("s"))

    def test_no_format_shortcut_or_format_button_after_the_save(self):
        effects = Effects("bold the selection and save")
        effects.saved = True
        for command in (key("b"), click("Bold")):
            with self.assertRaises(Refused) as refused:
                before(effects, command)
            self.assertEqual(refused.exception.code, "missing_steps", command)


class ClickGrammar(unittest.TestCase):
    def test_the_result_to_see_may_sit_in_any_quote(self):
        for goal in ("填好后确认显示『完成』", "Check the page shows `Done`", 'Check the page shows "Done"', "确认显示「完成」"):
            with self.subTest(goal=goal):
                self.assertIn(explicit_result(goal), ("完成", "Done"))
        self.assertIsNone(explicit_result("Check the page shows Done"))

    def test_a_value_with_an_escaped_quote_gets_no_form_route(self):
        self.assertEqual(form_route(r'Fill Name with "Ada \"Q\"", then click Apply. Check the page shows "Ready".'), ())

    def test_an_until_repeats_only_its_own_press_and_only_once_the_page_moved_on(self):
        page = view((0, "AXWindow", "Setup", ""), (1, "AXButton", "Next", ""), (1, "AXButton", "下一步", ""),
                    (1, "AXButton", "Close", ""), (1, "AXButton", "关闭", ""))

        def press(title):
            return Action({"action": "press", "element_id": title}, dict(x=20, y=60, width=120, height=24), title)

        def run(goal, titles, advanced=True, shown=None):
            """shown: the until text on the page before the last press."""
            steps, prior = ClickSteps(goal), None
            for i, title in enumerate(titles):
                now = view(*page_rows, (1, "AXStaticText", "", shown)) if shown and i == len(titles) - 1 else page
                steps.check(press(title), now, prior)
                steps.applied(press(title), True, advanced, now)
                prior = dict(verified=True)
            return steps

        page_rows = ((0, "AXWindow", "Setup", ""), (1, "AXButton", "Next", ""), (1, "AXButton", "下一步", ""),
                     (1, "AXButton", "Close", ""), (1, "AXButton", "关闭", ""))
        for goal, ahead, last, text in (("Click Next until it says Finished, then click Close", "Next", "Close", "Finished"),
                                        ("Click Next until it shows Finished, then click Close", "Next", "Close", "Finished"),
                                        ("一直点下一步直到显示完成，然后点关闭", "下一步", "关闭", "完成"),
                                        ("一直点下一步，直到显示完成，然后点关闭", "下一步", "关闭", "完成")):
            with self.subTest(goal=goal):
                self.assertFalse(run(goal, (ahead, ahead, ahead, last), shown=text).missing())
                self.assertFalse(run(goal, (ahead, last), shown=text).missing())
                # The press after the repeated one waits for the text the until names.
                for titles in ((ahead, last), (ahead, ahead, last)):
                    with self.assertRaises(Refused):
                        run(goal, titles)
                with self.assertRaises(Refused):
                    run(goal, (ahead, ahead), advanced=False)
                with self.assertRaises(Refused):
                    run(goal, (last,), shown=text)
        for goal, titles in (("Click Next, then click Close", ("Next", "Next")),
                             ("点下一步，然后点关闭", ("下一步", "下一步")),
                             ("Click Next 2 times until it shows Finished, then click Close", ("Next", "Next", "Next")),
                             ("Click Close, then click Next until it says Finished", ("Close", "Close"))):
            with self.subTest(goal=goal), self.assertRaises(Refused):
                run(goal, titles)


    def test_an_until_after_a_point_first_keeps_its_presses_open(self):
        for goal in ("First point, then click Next until it says Done", "先指出来，然后一直点下一步直到显示完成",
                     "まず指し示して、完了と表示されるまで次へをクリックして"):
            with self.subTest(goal=goal):
                self.assertEqual(pointing_route(goal), ())
                self.assertTrue(ClickSteps(goal).open_ended)
        self.assertEqual(pointing_route("First point, then click Next"), ("next",))
        self.assertEqual(form_route('Fill Name with "Ada", then click Next until it says Done. Check the page shows "Done".'), ())


class Advance(unittest.TestCase):
    def test_only_a_real_next_page_counts_as_advancing(self):
        untitled = view((0, "AXHeading", "Connecting", "")), view((0, "AXHeading", "Error", ""))
        self.assertFalse(page_advanced(*untitled, "Next"))
        past_end = (view((0, "AXWindow", "Setup", ""), (1, "AXStaticText", "Page 3 of 3", "")),
                    view((0, "AXWindow", "Setup", ""), (1, "AXStaticText", "Page 4 of 3", "")))
        self.assertFalse(page_advanced(*past_end, "Next"))
        forward = (view((0, "AXWindow", "Setup", ""), (1, "AXStaticText", "Step 1 of 3", "")),
                   view((0, "AXWindow", "Setup", ""), (1, "AXStaticText", "Step 2 of 3", "")))
        self.assertTrue(page_advanced(*forward, "Next"))


if __name__ == "__main__":
    unittest.main()
