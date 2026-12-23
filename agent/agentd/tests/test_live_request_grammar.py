"""How the words of a request bound what she may do: saves, edits, prohibitions and counted presses."""
from pathlib import Path
import subprocess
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
                     (1, "AXButton", "Close", ""), (1, "AXButton", "关闭", ""), (1, "AXButton", "次へ", ""),
                     (1, "AXButton", "閉じる", ""), (1, "AXButton", "完成", ""), (1, "AXButton", "Refresh", ""),
                     (1, "AXButton", "移动", ""))
        page = view(*page_rows)
        for goal, ahead, last, text in (("Click Next until it says Finished, then click Close", "Next", "Close", "Finished"),
                                        ("Click Next until it shows Finished, then click Close", "Next", "Close", "Finished"),
                                        ("Click Next until Finished appears, then click Close", "Next", "Close", "Finished"),
                                        ("一直点下一步直到显示完成，然后点关闭", "下一步", "关闭", "完成"),
                                        ("一直点下一步，直到显示完成，然后点关闭", "下一步", "关闭", "完成"),
                                        ("一直点下一步到显示完成，然后点关闭", "下一步", "关闭", "完成"),
                                        ("次へを完了と表示されるまでクリックして。閉じるをクリックして", "次へ", "閉じる", "完了")):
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
        # The text an until waits for is not a press the user asked for, even as a button's title.
        for goal in ("一直点下一步直到显示完成", "一直点下一步到显示完成"):
            with self.subTest(goal=goal), self.assertRaises(Refused):
                run(goal, ("下一步", "完成"))
        self.assertFalse(run("一直点下一步直到显示完成，然后点完成", ("下一步", "完成"), shown="完成").missing())
        # A pronoun or a thing in general names no text: the press after it never comes, whatever shows.
        for goal, ahead, last, text in (("Click Refresh until one shows up, then click Close", "Refresh", "Close", "one"),
                                        ("一直点移动到出现它，然后点关闭", "移动", "关闭", "其它"),
                                        ("一直点移动直到出现它，然后点关闭", "移动", "关闭", "其它"),
                                        ("次へをそれと表示されるまでクリックして。閉じるをクリックして", "次へ", "閉じる", "それ")):
            with self.subTest(goal=goal), self.assertRaises(Refused):
                run(goal, (ahead, last), shown=text)
        with self.assertRaises(Refused):
            run("次へをそれと表示されるまでクリックして。次へをクリックして", ("次へ",), shown="それ")
        # Without 一直, 到 is where a press goes: one plain press each, and nothing to wait for.
        for goal, first, last in (("点击下一步到显示完成，然后点击关闭", "下一步", "关闭"), ("点击切换到显示模式", "切换", None),
                                  ("点击保存到显示文件夹", "保存", None), ("点击下载到显示目录", "下载", None),
                                  ("点击返回到显示首页", "返回", None), ("点击发送到显示组", "发送", None)):
            with self.subTest(goal=goal):
                steps = ClickSteps(goal)
                self.assertEqual((steps.requested, steps.open_ended, steps.repeated, steps.until),
                                 (tuple(t for t in (first, last) if t), False, None, None))
                self.assertTrue(run(goal, tuple(t for t in (first, last) if t)).done())
                with self.assertRaises(Refused):
                    run(goal, (first, first))
        for goal, titles in (("Click Next, then click Close", ("Next", "Next")),
                             ("点下一步，然后点关闭", ("下一步", "下一步")),
                             ("Click Next 2 times until it shows Finished, then click Close", ("Next", "Next", "Next")),
                             ("Click Close, then click Next until it says Finished", ("Close", "Close"))):
            with self.subTest(goal=goal), self.assertRaises(Refused):
                run(goal, titles)

    def test_until_words_in_a_quoted_button_name_are_only_its_name(self):
        def run(goal, titles):
            page = view((0, "AXWindow", "Setup", ""), *((1, "AXButton", t, "") for t in set(titles)))
            steps, prior = ClickSteps(goal), None
            for title in titles:
                action = Action({"action": "press", "element_id": title}, dict(x=20, y=60, width=120, height=24), title)
                steps.check(action, page, prior)
                steps.applied(action, True, True, page)
                prior = dict(verified=True)
            return steps

        for goal, name, last in (('Click "Wait until ready", then click Close', "Wait until ready", "Close"),
                                 ("点击「直到结束」，然后点击关闭", "直到结束", "关闭"),
                                 ("「最後まで」をクリック。閉じるをクリック", "最後まで", "閉じる"),
                                 ("「完了まで待つ」をクリック。閉じるをクリック", "完了まで待つ", "閉じる")):
            with self.subTest(goal=goal):
                steps = ClickSteps(goal)
                self.assertEqual((steps.open_ended, steps.repeated, steps.until), (False, None, None))
                self.assertTrue(run(goal, (name, last)).done())
                with self.assertRaises(Refused):
                    run(goal, (name, name))
        # Unquoted, the same words are an until with no text named: the press after it never comes.
        steps = ClickSteps("Click Wait until ready, then click Close")
        self.assertEqual((steps.requested, steps.open_ended, steps.repeated, steps.until), (("wait", "close"), True, 0, None))
        self.assertEqual(refused(lambda: run("Click Wait until ready, then click Close", ("Wait", "Close"))), "missing_steps")

    @staticmethod
    def presses(goal, titles, shown=(), others=()):
        """Each title pressed in turn on a page that holds every title and others as buttons, the texts in shown, and
        a count that each press moves on."""
        steps, prior = ClickSteps(goal), None
        for i, title in enumerate(titles):
            page = view((0, "AXWindow", "Setup", ""), (1, "AXStaticText", "", f"Pressed {i} times"),
                        *((1, "AXStaticText", "", text) for text in shown),
                        *((1, "AXButton", t, "") for t in dict.fromkeys((*titles, *others))))
            action = Action({"action": "press", "element_id": title}, dict(x=20, y=60, width=120, height=24), title)
            steps.check(action, page, prior)
            steps.applied(action, True, True, page)
            prior = dict(verified=True)
        return steps

    def test_a_press_is_a_step_read_from_the_request_never_a_name_it_only_mentions(self):
        run = self.presses
        for goal, titles, shown in (
                # Neither a text to wait for, nor a quoted word, nor any name a broken quote swallowed.
                ('一直点重试直到显示"显示，接着按"返回', ("显示",), ("显示",)),
                ("一直点“一直按”直到出现「Delete，然后点击Appears」", ("Delete",), ()),
                ('"Sign outと表示されるまで"保存をクリック、表示をクリック', ("Sign out",), ("Sign out",)),
                ("点'安装'到显示“Delete”", ("安装", "Delete"), ()),
                ("按刷新到显示“Cancel”", ("Cancel",), ("Cancel",)),
                ("按刷新到显示“Cancel”", ("刷新", "Cancel"), ()),
                ("Click まで until 到 appears，然后点Cancel", ("到",), ()),
                # Once the steps are done, no other name.
                ("点下一步", ("下一步", "Cancel"), ()),
                # After a quote mark that pairs with none, nothing is read.
                ('点击保存，然后点"关闭', ("保存", "关闭"), ()),
                ('点"安装', ("安装",), ()),
                # Press words read as no press, or a clause with two untils, grant no press at all.
                ("点击下载到まで", ("下载",), ()),
                ("一直点Wait until ready直到出现Wait", ("Wait",), ())):
            with self.subTest(goal=goal, titles=titles):
                self.assertEqual(refused(lambda: run(goal, titles, shown)), "missing_steps")
        # A press the user did not ask to repeat comes once, whatever the page shows after it.
        for goal, title in (("点击保存", "保存"), ("点'安装'到显示“Delete”", "安装"), ("按刷新到显示“Cancel”", "刷新"),
                            ("点下一步", "下一步")):
            with self.subTest(goal=goal):
                self.assertEqual(refused(lambda: run(goal, (title, title))), "duplicate")
        for goal, titles in (("点'安装'到显示“Delete”", ("安装",)), ("按刷新到显示“Cancel”", ("刷新",)),
                             ("点击保存，然后点关闭", ("保存", "关闭"))):
            with self.subTest(goal=goal):
                self.assertTrue(run(goal, titles).done())
        self.assertEqual(ClickSteps('点击保存，然后点"关闭').requested, ("保存",))
        # A request with no press words leaves the choice to the model, as before.
        self.assertFalse(run("打开这个菜单", ("Continue",)).requested)
        # The press an until repeats still comes again while the page moves on.
        self.assertFalse(run("一直点击保存直到显示已保存", ("保存", "保存", "保存")).done())

    def test_a_step_named_with_more_words_is_pressed_once_by_its_name(self):
        run = self.presses
        for goal, title in (("点击保存按钮", "保存"), ("Click the Save button", "Save"), ("点击右下角的确定", "确定"),
                            ("点击「保存」按钮", "保存")):
            with self.subTest(goal=goal):
                self.assertTrue(run(goal, (title,)).done())
                self.assertIsNotNone(refused(lambda: run(goal, (title, title))))
        for goal, titles, shown in (("「OKが出るまでSave」を押して", ("OK",), ()),  # an until in the name
                                    ("点击下载到成功", ("下载",), ("成功",)),  # the other words show on the page
                                    ("Click Wait", ("It",), ()),  # never a cut word
                                    ("点击等到", ("到",), ()),  # nor one character
                                    ("点击保存按钮，然后点击关闭", ("关闭",), ())):  # nor out of turn
            with self.subTest(goal=goal):
                self.assertEqual(refused(lambda: run(goal, titles, shown)), "missing_steps")
        self.assertEqual(refused(lambda: run("点下一步，然后点击保存按钮", ("下一步", "保存"))), "missing_steps")

    def test_a_quote_with_more_words_after_it_and_a_clicking_that_is_no_order_name_no_step(self):
        run = self.presses
        for goal, titles in (
                ("先点保存，再点击「删除」旁边的按钮", ("保存", "删除")), ("先点保存，然后点击「删除」以外的任何按钮", ("保存", "删除")),
                ("点保存，再点「发送」下面那个", ("保存", "发送")), ("先点保存，再点击『发送』前面的复选框", ("保存", "发送")),
                ("点击保存，然后点「付款」左边那个按钮，再点关闭", ("保存", "付款")), ("先点保存，再点击「帮助」旁边的按钮", ("保存", "帮助")),
                ("Click Save, then click 'Delete' ... no wait, click Close", ("Save", "Delete")),
                ('Click Save, then press "Send" only if I say so, then click Close', ("Save", "Send")),
                ("Click Save, avoid clicking Delete, then click Close.", ("Save", "Delete")),
                ("Click Save, without clicking Delete, then click Close.", ("Save", "Delete")),
                ("Click Save, instead of pressing Send, click Close.", ("Save", "Send")),
                ("Press OK; no clicking Pay; press Done", ("OK", "Pay")),
                ("Click Save, without clicking Settings, then click Close.", ("Save", "Settings")),
                ("Click Save, I keep clicking Pay by mistake, then click Close", ("Save", "Pay"))):
            with self.subTest(goal=goal):
                self.assertIsNotNone(refused(lambda: run(goal, titles)))

    def test_the_named_requests_read_as_the_user_says_them(self):
        run = self.presses
        for goal, requested, repeated, until in (
                ("一直点下一步直到显示完成，然后点关闭", ("下一步", "关闭"), 0, "完成"),
                ("click Next until Done appears, then click Close", ("next", "close"), 0, "Done"),
                ("keep clicking Next until Done appears, then click Close", ("next", "close"), 0, "Done"),
                ("Click on Next until Done appears", ("next",), 0, "Done"),
                ("「完了」と表示されるまで「次へ」をクリック", ("次へ",), 0, "完了"),
                ("完了が表示されるまで次へをクリックし続けて、閉じるをクリック", ("次へ", "閉じる"), 0, "完了"),
                ("一直点下一步到完成出现为止", ("下一步",), 0, None),
                ("点击保存到显示文件夹", ("保存",), None, None),
                ('Click "Wait until ready", then click Close', ("waituntilready", "close"), None, None),
                ("点下一步，然后点完成", ("下一步", "完成"), None, None),
                ("wait until Ready appears, then click Next", ("next",), None, None),
                ("保存をクリック、閉じるをクリック", ("保存", "閉じる"), None, None),
                ("按下载", ("下载",), None, None)):
            with self.subTest(goal=goal):
                steps = ClickSteps(goal)
                self.assertEqual((steps.requested, steps.repeated, steps.until), (requested, repeated, until))
        for goal, ahead, last, text in (("一直点下一步直到显示完成，然后点关闭", "下一步", "关闭", "完成"),
                                        ("click Next until Done appears, then click Close", "Next", "Close", "Done")):
            with self.subTest(goal=goal):
                steps = run(goal, (ahead, ahead, ahead), others=(last,))
                self.assertFalse(steps.done())
                self.assertEqual(refused(lambda: run(goal, (ahead, last))), "missing_steps")
                steps.check(Action({"action": "press", "element_id": last}, dict(x=20, y=60, width=120, height=24), last),
                            view((0, "AXWindow", "Setup", ""), (1, "AXStaticText", "", text),
                                 (1, "AXButton", ahead, ""), (1, "AXButton", last, "")), dict(verified=True))
        self.assertTrue(run("「完了」と表示されるまで「次へ」をクリック", ("次へ", "次へ")).open_ended)
        for goal, titles in (("点击保存到显示文件夹", ("保存",)), ('Click "Wait until ready", then click Close',
                                                            ("Wait until ready", "Close")),
                             ("点下一步，然后点完成", ("下一步", "完成")), ("wait until Ready appears, then click Next", ("Next",))):
            with self.subTest(goal=goal):
                self.assertFalse(run(goal, titles).missing())

    def test_an_until_after_a_point_first_keeps_its_presses_open(self):
        for goal in ("First point, then click Next until it says Done", "先指出来，然后一直点下一步直到显示完成",
                     "まず指し示して、完了と表示されるまで次へをクリックして"):
            with self.subTest(goal=goal):
                self.assertEqual(pointing_route(goal), ())
                self.assertTrue(ClickSteps(goal).open_ended)
        self.assertEqual(pointing_route("First point, then click Next"), ("next",))
        self.assertEqual(form_route('Fill Name with "Ada", then click Next until it says Done. Check the page shows "Done".'), ())

    def test_every_step_pattern_stays_fast_on_a_long_request(self):
        code = """import re, time
import live.language as language
import live.steps as steps
n = 50000
words = ('点', '按', '一直', '一直点', '一直点x', '直到', '直到显示', '一直点x到显示', 'until ', 'click ', 'click x until ',
         'until says ', 'まで', 'を', 'xを', 'と表示されるまで', 'step ', '第1', 'then click ', '1', '2次', 'a', ' ')
bodies = [w * (n // len(w)) for w in words] + [(w + ' ' * 1000) * (n // (1000 + len(w))) for w in words] + \\
    [w + ' ' * n + w for w in words] + [q + 'a' * n for q in '「『“‘"\\''] + [q + 'until ' * (n // 6) for q in '「『“‘"\\''] + \\
    [q + '一直点' * (n // 3) for q in '「『“‘"\\'']
for name, pattern in vars(steps).items():
    if isinstance(pattern, re.Pattern) and getattr(language, name, None) is not pattern:
        for body in bodies:
            start = time.monotonic()
            pattern.search(body)
            assert time.monotonic() - start < .5, (name, body[:20])
print('fast')
"""
        result = subprocess.run([sys.executable, '-c', code], cwd=Path(__file__).resolve().parents[1],
                                text=True, capture_output=True, timeout=120, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)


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
