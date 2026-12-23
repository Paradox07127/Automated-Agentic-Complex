"""Fault injection at the native boundary, with a real lease and a streaming provider."""
from pathlib import Path
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from character.guide import Guide
from infra import plugins
from live import provider
from live.commands import Command, Lines
from infra.platform import SHORTCUT_MODIFIER
from live.desktop import Desktop, Refused, insertion_verified, literal, quoted_values, resolve
from live.effects import Effects
from live.journal import Journal
from live.session import LiveSessions
from live import turn as turns
from live.turn import message
from test_live_session import ScriptedSession, arm
from tool_gateway.gateway import ToolGateway

BOUNDS = dict(x=-800, y=45, width=800, height=520)
TARGET = dict(pid=88, window_id=123, bounds=BOUNDS)


def control(identifier, role, y):
    return dict(element_id=identifier, role=role, enabled=True, actions=["AXPress"],
                bounds=dict(x=480, y=y, width=120, height=36))


class StreamParsing(unittest.TestCase):
    def test_a_named_tab_row_or_scrolled_out_control_counts_as_named(self):
        from live.desktop import mentioned
        hidden = dict(control("3", "AXButton", 0), bounds=None)
        view = dict(elements=[control("1", "AXTab", 50), control("2", "AXRow", 100), hidden, control("4", "AXButton", 150)],
                    tree="1 tab Billing\n2 row Invoices\n3 button Archive\n4 button Delete")
        for goal, named in (("打开 Billing", "1"), ("open Invoices", "2"), ("点击 Archive", "3")):
            self.assertEqual([c.id for c in mentioned(view, goal)], [named])
        with self.assertRaisesRegex(Refused, "read_only"):
            resolve(Command("click", ("Delete",), 1, 1), dict(width=800, height=520, bounds=BOUNDS), view, "点击 Archive")

    def test_a_text_that_says_the_awaited_word_is_not_yet_reached_does_not_show_it(self):
        from live.desktop import shows
        for line, text, seen in (("Setup is not yet complete", "complete", False), ("Setup isn't complete", "complete", False),
                                 ("Setup has never completed", "completed", False),
                                 ("No step is complete", "complete", False), ("Setup incomplete", "complete", False),
                                 ("Setup complete", "complete", True), ("No errors, setup complete", "complete", True),
                                 ("Setup is now complete", "complete", True),
                                 ("安装尚未完成", "完成", False), ("安装还没有完成", "完成", False), ("安装已完成", "完成", True),
                                 ("セットアップは未完了です", "完了", False), ("セットアップが完了しました", "完了", True),
                                 ("完了していません", "完了", False), ("完了してない", "完了", False),
                                 ("完了ではありません", "完了", False), ("完了じゃない", "完了", False),
                                 ("まだ完了していない", "完了", False), ("完了しました", "完了", True),
                                 ("完了です", "完了", True), ("完了", "完了", True),
                                 ("完成不了", "完成", False), ("完成失败", "完成", False), ("完成了", "完成", True),
                                 ("安装完成，没有错误", "完成", True),
                                 # A dash ends the clause a negation reaches, as a comma does.
                                 ("No errors — setup complete", "complete", True), ("No issues – Complete", "complete", True),
                                 ("No errors - setup complete", "complete", True), ("没报错—完成", "完成", True),
                                 ("Setup — not complete", "complete", False), ("No errors — not yet complete", "complete", False),
                                 ("Set-up not complete", "complete", False), ("报错—未完成", "完成", False)):
            view = dict(elements=[dict(control("1", "AXStaticText", 0), actions=[])], tree=f"1 static text {line}")
            self.assertIs(shows(view, text), seen, line)

    def test_an_until_clause_names_no_button_and_a_typed_until_awaits_nothing(self):
        from live.steps import ClickSteps
        for goal, requested, until in (
            ("Click Next until it shows Finished, then click Close", ("next", "close"), "Finished"),
            ("Click Next 3 times until it shows Finished", ("next",) * 3, "Finished"),
            ("Click Next, then click Close", ("next", "close"), None),
            ("点击下一步直到显示完成，然后点击关闭", ("下一步", "关闭"), "完成"),
            ("「完了」と表示されるまで「次へ」をクリック", ("次へ",), "完了"),
            ('Click "Wait until ready", then click Close', ("waituntilready", "close"), None),
            ('Type "keep going until it says ok", then click Save', ("save",), None),
            ("Type keep going, then click Save until it says ok", ("save",), "ok"),
            ("输入「直到显示完成」，然后点击保存", ("保存",), None),
            ("输入你好，然后点击保存直到显示完成", ("保存",), "完成"),
            # A quoted button before the until, and a stop after the awaited text.
            ('Click "Next" until it says Finished', ("next",), "Finished"),
            ('Click "Next" until it says Finished, then click Close', ("next", "close"), "Finished"),
            ("点击「下一步」直到显示完成，然后点击关闭", ("下一步", "关闭"), "完成"),
            ("Click Next until it says Done and then stop", ("next",), "Done"),
            ("Click Next until it says Done and stop", ("next",), "Done"),
            ('Click Next until it says "Done" and then stop', ("next",), "Done"),
            ("一直点下一步直到显示完成就停", ("下一步",), "完成"),
            ("点下一步直到出现完成再停下", ("下一步",), "完成"),
            ('Click Stop until it says Done', ("stop",), "Done"),
            ('Click Next until it says "Done and stop"', ("next",), "Done and stop"),
            # Without 直到, a press up to a shown text; the text before "appears"; a button before を.
            ("一直点击下一步到显示完成", ("下一步",), "完成"),
            ("Click Next until Finished appears, then click Close", ("next", "close"), "Finished"),
            ('Click Next until "Step 3 of 3" appears', ("next",), "Step 3 of 3"),
            ("次へを完了と表示されるまでクリック", ("次へ",), "完了"),
            ("ファイルを保存しましたと表示されるまで次へをクリック", ("次へ",), "ファイルを保存しました"),
            # Not a text to wait for: a pronoun, a thing in general, a negated text, a switch to a display setting.
            ("Click Next until it appears, then click Close", ("next", "close"), None),
            ("Click Next until the dialog appears", ("next",), None),
            ("Click Next until Loading no longer appears", ("next",), None),
            ("点击确定，然后切换到显示设置", ("确定",), None),
            ("点击下一步到显示器", ("下一步",), None),
            # Without 一直, 到 is where a press goes, never a text to wait for; nor is a wait without a press.
            ("点击下一步到显示完成，然后点击关闭", ("下一步", "关闭"), None),
            ("点下一步到出现完成为止", ("下一步",), None),
            ("点击切换到显示模式", ("切换",), None),
            ("点击发送到显示组", ("发送",), None),
            ("wait until Ready appears, then click Next", ("next",), None),
            # A pair of 『』 holds the text; an unpaired quote holds nothing back.
            ("一直点Next直到显示『Done!』", ("next",), "Done!"),
            ("「完了』と表示されるまで「次へ」をクリック", ("完了』と表示されるまで「次へ",), "完了"),
        ):
            steps = ClickSteps(goal)
            self.assertEqual((steps.requested, steps.until), (requested, until), goal)

    def test_never_dispatch_a_prefix_incomplete_or_unsupported_line(self):
        stream = Lines(41, 3, 900, 400)
        self.assertEqual(list(stream.feed('["insert","a\\n中')), [])
        self.assertEqual(list(stream.feed('文"]\n["click","Draft"]\n["unknown"]\n["key","return"]')),
                         [Command("insert", ("a\n中文",), 41, 3), Command("click", ("Draft",), 41, 3),
                          Command("invalid", (), 41, 3)])
        self.assertEqual(list(stream.feed("", final=True)), [])
        for invalid in ('I suggest ["click","Post"]', '["move",NaN,30]', '["key","cmd+cmd+s"]',
                        '["ink","a",40,[[false,2],[10,30]]]', '["fill","x"]["click","Submit"]',
                        '["click",', '["scroll",10,300,900]', '["insert","\\udfff"]', "0" * 9000):
            self.assertEqual([c.op for c in Lines(1, 1, 100, 400).feed(invalid, final=True)], ["invalid"], invalid)

    def test_a_spoken_preamble_can_only_precede_a_read_only_drawing(self):
        prefix = "I’ll point to the amount first."
        drawing = '["point",190,142,300,50,"本周预估"]'
        for read_only, line, expected in (
            (True, prefix + drawing, "point"), (False, prefix + drawing, "invalid"),
            (True, prefix + '["click","删除"]', "invalid"), (True, '[bad]' + drawing, "invalid"),
            (True, prefix + drawing + '["click","删除"]', "invalid"),
        ):
            parser = Lines(1, 1, 640, 400, read_only=read_only)
            self.assertEqual([c.op for c in parser.feed(line, final=True)], [expected])

    def test_adjacent_read_only_marks_are_atomic_even_when_the_second_is_invalid(self):
        line = '["point",355,181,500,50,"本周预测"]["box","underline",350,173,520,15]'
        for wire, want in ((line, ["point", "box"]), (line + '["click","Send"]', ["invalid"])):
            stream = Lines(4, 2, 1280, 800, read_only=True)
            self.assertEqual([c.op for c in stream.feed(wire, final=True)], want)

    def test_repeated_identical_terminal_array_has_one_effect(self):
        results = list(Lines(1, 1, 100, 100).feed('["click","Review"]["click", "Review"]', final=True))
        self.assertEqual(results, [Command("click", ("Review",), 1, 1)])

    def test_page_text_cannot_carry_css_or_change_geometry(self):
        line = '["aside","n",40,50,"Draft","mono",16,500,"#c5e3fd","#123456"]'
        result = next(Lines(1, 2, 2000, 1000, True).feed(line, final=True))
        self.assertEqual(result.args[1:4], (80, 50, "Draft"))
        self.assertEqual(result.args[4:], ("mono", 16, 500, "#c5e3fd", "#123456"))
        for invalid in ("url(x)", "#FFF", "#00FFFF00"):
            self.assertEqual(next(Lines(1, 2, 800, 400).feed(line.replace("#123456", invalid), final=True)).op, "invalid")
        for bad in (line.replace("16,", "true,"), line.replace("500,", "501,"),
                    line.replace("16,", "290,"), line.replace("aside", "button"), line.replace("mono", "url(x)")):
            self.assertEqual(next(Lines(1, 2, 800, 400).feed(bad, final=True)).op, "invalid")

    def test_offset_and_scale_follow_the_large_view_and_never_click_a_thumbnail(self):
        main = dict(x=-1920, y=260, width=1920, height=1080)
        frame = dict(width=2400, height=1080, screens=[main, BOUNDS], bounds=BOUNDS, pid=88, window_id=123,
                     views=[dict(x=0, y=0, width=1920, height=1080), dict(x=1920, y=390, width=480, height=300)],
                     focus=dict(x=-1820, y=300, width=1720, height=900))
        def action(x, y):
            return resolve(Command("scroll", (x, y, 4), 1, 1), frame, {}, "scroll")
        self.assertEqual(action(550, 450).params["x"], 450)
        self.assertEqual(action(550, 450).params["y"], 410)
        frame["focus"] = BOUNDS
        with self.assertRaises(Refused):
            action(2010, 512)

    def test_spoken_spelling_must_not_authorize_a_different_code(self):
        self.assertTrue(literal("REVIEW-92", "type uppercase Review, hyphen, nine, two"))
        self.assertFalse(literal("X-92", "type uppercase Review, hyphen, nine, two"))
        self.assertFalse(literal("REVIEW", "把旧内容替换为「REVIEW-92」"))
        self.assertFalse(literal("旧内容", "把旧内容替换为「REVIEW-92」"))

    def test_every_value_chained_to_an_edit_verb_is_written_before_the_save(self):
        for goal in ('Type "Bob" into First and "Smith" into Last, then save',
                     'Type "Bob" into the "First" field and "Smith" into the "Last" field, then save'):
            with self.subTest(goal=goal):
                self.assertEqual(quoted_values(goal), ("Bob", "Smith"))
                effects = Effects(goal)
                effects.applied(Command("fill", ("Bob",), 1, 1), dict(sent=True, verified=True))
                self.assertIsNone(effects.final_save(1, 1))
                with self.assertRaises(Refused):
                    list(effects.before(Command("key", (SHORTCUT_MODIFIER + "+s",), 1, 1)))
                effects.applied(Command("fill", ("Smith",), 1, 1), dict(sent=True, verified=True))
                self.assertIsNotNone(effects.final_save(1, 1))
        for mark in ("『Bob』", "‘Bob’", "'Bob'", "`Bob`"):
            self.assertEqual(quoted_values(f"type {mark}"), ("Bob",), mark)
        # Names of targets, buttons and expected results are not values to type.
        self.assertEqual(quoted_values('Type "Bob" into "First" and "Last"'), ("Bob",))
        self.assertEqual(quoted_values('Type "Bob", then click "Save" and "Close"'), ("Bob",))
        self.assertEqual(quoted_values('Type "Bob". And "Smith" is the title'), ("Bob",))
        self.assertFalse(literal("Last", 'Type "Bob" into "First" and "Last"'))
        # A joined quote the request then expects on screen is a result: the one value written is all the save needs.
        for goal in ('Type "X" in the field and "Save" should appear, then save', 'Type "X" and "Saved" is shown, then save',
                     '在框里输入"X"，"Save"应该出现，然后保存', '输入「X」，「已保存」会显示，然后保存', '输入「X」、「已保存」应该显示，然后保存'):
            with self.subTest(goal=goal):
                self.assertEqual(quoted_values(goal), ("X",))
                effects = Effects(goal)
                effects.applied(Command("fill", ("X",), 1, 1), dict(sent=True, verified=True))
                self.assertIsNotNone(effects.final_save(1, 1))
        for goal in ('Type "X" and "Y", then save', '输入「X」和「Y」，然后保存', 'Type "X" and "Y" into Notes, then save'):
            with self.subTest(goal=goal):
                self.assertEqual(quoted_values(goal), ("X", "Y"))
                effects = Effects(goal)
                effects.applied(Command("fill", ("X",), 1, 1), dict(sent=True, verified=True))
                self.assertIsNone(effects.final_save(1, 1))

    def test_each_switch_takes_on_or_off_from_its_own_clause(self):
        def press(goal, name, wifi="1", bluetooth="1", dark="1"):
            view = dict(elements=[control(str(i), "AXSwitch", i * 50) for i in range(1, 4)],
                        tree=f"1 switch Wi-Fi, Value: {wifi}\n2 switch Bluetooth, Value: {bluetooth}\n"
                             f"3 switch Dark mode, Value: {dark}")
            action = resolve(Command("click", (name,), 1, 1), dict(width=800, height=520, bounds=BOUNDS), view, goal)
            return action.switch, action.already
        both = "Turn on Wi-Fi and turn off Bluetooth"
        self.assertEqual(press(both, "Wi-Fi"), (True, True))
        self.assertEqual(press(both, "Bluetooth"), (False, False))
        self.assertEqual(press(both, "Wi-Fi", wifi="0"), (True, False))
        self.assertEqual(press(both, "Bluetooth", bluetooth="0"), (False, True))
        self.assertEqual(press("关闭 Wi-Fi 然后打开 Bluetooth", "Wi-Fi"), (False, False))
        self.assertEqual(press("关闭 Wi-Fi 然后打开 Bluetooth", "Bluetooth"), (True, True))
        self.assertEqual(press("Turn Wi-Fi off", "Wi-Fi"), (False, False))
        self.assertEqual(press("Turn Wi-Fi on", "Wi-Fi"), (True, True))
        self.assertEqual(press("Toggle Wi-Fi and turn off Bluetooth", "Bluetooth", bluetooth="0"), (False, True))
        self.assertEqual(press("Toggle Wi-Fi and turn off Bluetooth", "Wi-Fi"), (False, False))
        # Clicking a named switch asks for it to flip; naming the wanted state does not.
        self.assertEqual(press("Click Dark mode", "Dark mode"), (False, False))
        self.assertEqual(press("Click on Dark mode", "Dark mode", dark="0"), (True, False))
        self.assertEqual(press("点 Dark mode", "Dark mode"), (False, False))
        self.assertEqual(press("Turn on Dark mode", "Dark mode"), (True, True))
        self.assertEqual(press("Click Dark mode on", "Dark mode"), (True, True))
        self.assertEqual(press('Click "Wi-Fi"', "Wi-Fi"), (False, False))
        self.assertEqual(press("点「Wi-Fi」", "Wi-Fi"), (False, False))
        self.assertEqual(press('Type "turn off" in Notes and turn on Wi-Fi', "Wi-Fi"), (True, True))
        # Disabled is off; the state a condition tests is not the state asked for.
        for goal in ("Set Wi-Fi to disabled", "Make Wi-Fi disabled", "把 Wi-Fi 设为禁用", "把 Wi-Fi 设成关",
                     "Turn off Wi-Fi if it is on", "Disable Wi-Fi when it's enabled", "如果 Wi-Fi 开着就关掉",
                     "如果方便的话关闭 Wi-Fi", "If you can, turn Wi-Fi off"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "Wi-Fi"), (False, False))
                self.assertEqual(press(goal, "Wi-Fi", wifi="0"), (False, True))
        for goal in ("Enable Wi-Fi if it is off", "Turn on Wi-Fi if it isn't on", "If Wi-Fi is off, turn it on",
                     "If Wi-Fi is off turn it on and turn off Bluetooth", "如果 Wi-Fi 是关闭的，就打开它", "Wi-Fi 关闭的话就打开"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "Wi-Fi"), (True, True))
                self.assertEqual(press(goal, "Wi-Fi", wifi="0"), (True, False))
        self.assertEqual(press("If Wi-Fi is off turn it on and turn off Bluetooth", "Bluetooth"), (False, False))

    def test_a_shared_off_a_condition_and_a_switch_name_keep_each_switch_as_asked(self):
        def press(goal, name, state="1", role="AXSwitch", labels=("Wi-Fi", "Bluetooth", "Disable notifications")):
            rows = {"AXSwitch": "switch", "AXRadioButton": "radio button"}
            view = dict(elements=[control(str(i), role, i * 50) for i in range(1, len(labels) + 1)],
                        tree="\n".join(f"{i} {rows[role]} {label}, Value: {state if label == name else '1'}"
                                       for i, label in enumerate(labels, 1)))
            action = resolve(Command("click", (name,), 1, 1), dict(width=800, height=520, bounds=BOUNDS), view, goal)
            return action.switch, action.already
        # One off word over a list of switches, and "it" for the switch a condition names.
        for goal in ("Turn off Wi-Fi and Bluetooth", "Disable Wi-Fi and Bluetooth", "关闭 Wi-Fi 和 Bluetooth",
                     "Wi-FiとBluetoothをオフにして", "Turn Wi-Fi and Bluetooth off"):
            for name in ("Wi-Fi", "Bluetooth"):
                with self.subTest(goal=goal, name=name):
                    self.assertEqual(press(goal, name), (False, False))
                    self.assertEqual(press(goal, name, "0"), (False, True))
        # The on or off in another switch's name is no word of the request, and a switch left alone is not pressed.
        timer = ("Auto-off timer", "Wi-Fi")
        self.assertEqual(press("Enable Auto-off timer and Wi-Fi", "Wi-Fi", labels=timer), (True, True))
        self.assertEqual(press("Enable Auto-off timer and Wi-Fi", "Wi-Fi", "0", labels=timer), (True, False))
        self.assertEqual(press("Turn on Wi-Fi but leave Auto-off timer alone", "Wi-Fi", labels=timer), (True, True))
        self.assertTrue(press("Turn on Wi-Fi but leave Auto-off timer alone", "Auto-off timer", labels=timer)[1])
        self.assertTrue(press("Turn on Wi-Fi but leave Auto-off timer alone", "Auto-off timer", "0", labels=timer)[1])
        for goal in ("If Wi-Fi is on, disable it", "If Wi-Fi is enabled, turn it off", "如果 Wi-Fi 开着，就把它关掉",
                     "Wi-Fiがオンなら、オフにして"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "Wi-Fi"), (False, False))
                self.assertEqual(press(goal, "Wi-Fi", "0"), (False, True))
        self.assertEqual(press("Turn on Wi-Fi and Bluetooth", "Bluetooth", "0"), (True, False))
        # A click under a condition on the switch's own state presses only when the condition holds.
        for goal in ("Click Wi-Fi if it is off", "Tap Wi-Fi if it isn't on", "Click Wi-Fi unless it is on",
                     "If Wi-Fi is off, click it", "如果 Wi-Fi 关着就点一下", "如果 Wi-Fi 没开着就点 Wi-Fi", "Wi-Fiがオフならクリックして"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "Wi-Fi"), (True, True))
                self.assertEqual(press(goal, "Wi-Fi", "0"), (True, False))
        self.assertEqual(press("Click Wi-Fi if it is on", "Wi-Fi"), (False, False))
        self.assertEqual(press("Click Wi-Fi if it is on", "Wi-Fi", "0"), (False, True))
        # Words in the switch's own name ask nothing.
        for goal in ('Enable "Disable notifications"', 'Turn on "Disable notifications"', "Enable Disable notifications"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "Disable notifications", "0"), (True, False))
                self.assertEqual(press(goal, "Disable notifications"), (True, True))
        self.assertEqual(press('Turn off "Disable notifications"', "Disable notifications"), (False, False))
        # A switch named only as a condition's subject is not asked to change; a name next to CJK text is still a name.
        for goal in ("If Wi-Fi is off, turn on Bluetooth", "Turn on Bluetooth if Wi-Fi is off", "Wi-FiがオフならBluetoothをオンにして"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "Wi-Fi", "0"), (False, True))
                self.assertEqual(press(goal, "Wi-Fi"), (True, True))
        self.assertEqual(press("Wi-Fiがオフならオンにして", "Wi-Fi", "0"), (True, False))
        self.assertEqual(press("Disable notificationsをオンにして", "Disable notifications", "0"), (True, False))
        self.assertEqual(press("Disable notificationsをオンにして", "Disable notifications"), (True, True))
        # A click selects a radio button; it does not flip it.
        for goal in ("Click Basic", "点 Basic", "Basicをクリックして", "点Basic"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "Basic", role="AXRadioButton", labels=("Basic", "Advanced")), (True, True))
                self.assertEqual(press(goal, "Basic", "0", role="AXRadioButton", labels=("Basic", "Advanced")), (True, False))
        # Everything but this switch, not this switch, a condition word left unread: nothing is pressed.
        for goal, name, state in (("Turn off everything except Wi-Fi", "Wi-Fi", "1"), ("Wi-Fi以外都关掉", "Wi-Fi", "1"),
                                  ("Turn Wi-Fi off, not Bluetooth", "Bluetooth", "1"),
                                  ("Wi-Fiは触らずにBluetoothをオフにして", "Wi-Fi", "1"),
                                  ("If Wi-Fi is on, leave it, otherwise turn on Bluetooth", "Bluetooth", "0"),
                                  ("Wi-FiがオフでなければBluetoothをオンにして", "Bluetooth", "1"),
                                  ("Wi-Fi开着就关掉Bluetooth", "Bluetooth", "1"), ("Wi-Fi开着的时候关掉Bluetooth", "Bluetooth", "1"),
                                  ("Turn off Wi-Fi", "Bluetooth", "1")):
            with self.subTest(goal=goal, name=name), self.assertRaises(Refused):
                press(goal, name, state)
        self.assertEqual(press("Leave Wi-Fi as it is and turn off Bluetooth", "Wi-Fi"), (True, True))
        self.assertEqual(press("Leave Wi-Fi as it is and turn off Bluetooth", "Bluetooth"), (False, False))

    def test_every_reading_of_a_request_stays_linear_on_a_long_request(self):
        code = """import time
from live import desktop, effects, tables
from live.language import click_words
n = 50000
data = [["Origin", "Destination", "Sales"], ["Paris", "Rome", "10"], ["Rome", "Paris", "20"]]
view = dict(selected_text="hi", tree="1 check box Bold, Value: 0", elements=[dict(element_id="1", role="AXCheckBox",
            enabled=True, actions=["AXPress"], bounds=dict(x=1, y=1, width=50, height=20))])
for goal in ("Enable bold if it is disabled, " * (n // 31), "Wi-Fi关闭的话" * (n // 9), "Aがオフなら" * (n // 6),
             "leave Wi-Fi " * (n // 12), "Click Bold for " * (n // 15), "Click Cancel " * (n // 13), "点" * n, "a" * n,
             "x" + " " * n + "x", "，" * n, "显示「" + "x" * n, '"' + "x " * (n // 2)):
    for name, read in (("switch_wanted", lambda: desktop.switch_wanted("Wi-Fi", False, goal, "AXSwitch", {"Wi-Fi", "Bluetooth"})),
                       ("format_action", lambda: desktop.format_action(view, "bold", True, goal + " bold")),
                       ("desired_state", lambda: desktop.desired_state("bold", goal)),
                       ("clicks_other", lambda: [desktop.clicks_other(label, click_words(goal)) for label in ("Cancel", "Delete (All)", "取消会议")]),
                       ("explicit_result", lambda: desktop.explicit_result(goal)), ("Effects", lambda: effects.Effects(goal)),
                       ("focus_rows", lambda: tables.focus_rows(data, goal))):
        start = time.monotonic()
        try:
            read()
        except desktop.Refused:
            pass
        assert time.monotonic() - start < 1, (name, goal[:30])
print('linear')
"""
        result = subprocess.run([sys.executable, "-c", code], cwd=Path(__file__).resolve().parents[1],
                                text=True, capture_output=True, timeout=60, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_mukou_said_to_a_switch_turns_it_off_and_a_kept_state_is_that_state(self):
        a, b = "Disable notifications", "通知を無効"

        def press(goal, name, states):
            view = dict(elements=[control("1", "AXSwitch", 50), control("2", "AXSwitch", 100)],
                        tree=f"1 switch {a}, Value: {states[0]}\n2 switch {b}, Value: {states[1]}")
            try:
                action = resolve(Command("click", (name,), 1, 1), dict(width=800, height=520, bounds=BOUNDS), view, goal)
            except Refused:
                return "refused"
            return action.switch, action.already
        # 無効にして asks the named switch off, as 有効にして asks it on; its own name saying 無効 asks nothing.
        for goal in (f"{a}を無効にして", f"{a}を無効化して", f"{a}を無効にする", f"{a}は無効にしてください", f"{a}と{b}を無効にして"):
            with self.subTest(goal=goal):
                self.assertEqual((press(goal, a, "10"), press(goal, a, "00")), ((False, False), (False, True)))
        for goal in (f"{b}を有効にして", f"{b}をオンにして"):
            with self.subTest(goal=goal):
                self.assertEqual((press(goal, b, "00"), press(goal, b, "01")), ((True, False), (True, True)))
        # A 無効 tested, negated, asked about or beside an on is no direction.
        self.assertEqual((press(f"{a}が無効なら有効にして", a, "00"), press(f"{a}が無効なら有効にして", a, "10")),
                         ((True, False), (True, True)))
        for goal in (f"{b}が無効なら{a}を無効にして", f"{b}が有効なら{a}を無効にして"):
            with self.subTest(goal=goal):
                self.assertEqual((press(goal, a, "00"), press(goal, a, "10")), ("refused", "refused"))
        for goal in (f"{a}を無効にしないで", f"{a}を無効にすると？", f"{a}を無効にしてから{b}を有効にして", f"{a}を無効にすべきか教えて",
                     f"{a}は無効のまま"):
            with self.subTest(goal=goal):
                self.assertEqual((press(goal, a, "00"), press(goal, a, "10")), ("refused", "refused"))
        # 让/保持 … 开着 and 把 … 关着 ask that state; a negated, asked or conditional one does not.
        for goal, on in ((f"让{a}开着", True), (f"保持{a}开着", True), (f"让{a}一直开着", True), (f"把{a}关着", False)):
            with self.subTest(goal=goal):
                self.assertEqual((press(goal, a, "00"), press(goal, a, "10")), ((on, not on), (on, on)))
        for goal in (f"别让{a}开着", f"{a}开着吗", f"{a}关着就打开", f"让{a}和{b}开着"):
            with self.subTest(goal=goal):
                self.assertEqual((press(goal, a, "00"), press(goal, a, "10")), ("refused", "refused"))

    def test_a_condition_on_another_switch_or_a_direction_not_read_presses_nothing(self):
        a, b = "Disable notifications", "Turn off animations"

        def press(goal, name, states):
            view = dict(elements=[control("1", "AXSwitch", 50), control("2", "AXSwitch", 100)],
                        tree=f"1 switch {a}, Value: {states[0]}\n2 switch {b}, Value: {states[1]}")
            try:
                action = resolve(Command("click", (name,), 1, 1), dict(width=800, height=520, bounds=BOUNDS), view, goal)
            except Refused:
                return "refused"
            return action.switch, action.already
        # A condition on the other switch is not judged, holding or not; the switch it names is not pressed.
        for goal in (f"{a}がオフなら{b}をオンにして", f"如果{a}关着就打开{b}", f"打开{b}，如果{a}是关着的话"):
            for states in ("10", "00"):
                with self.subTest(goal=goal, states=states):
                    self.assertEqual(press(goal, b, states), "refused")
            with self.subTest(goal=goal, name=a):
                self.assertEqual(press(goal, a, "10"), (True, True))
        for goal, expected in ((f"{a}关闭的话就打开{b}", {"00": (False, True), "10": (True, True), "11": (True, True)}),
                               (f"如果{a}没开，打开{b}", {"00": "refused", "10": "refused", "11": "refused"})):
            for states, result in expected.items():
                with self.subTest(goal=goal, states=states):
                    self.assertEqual(press(goal, a, states), result)
                    self.assertEqual(press(goal, b, states), "refused")
        # Words before the condition in its clause, or a subject too long to read, leave it a condition all the same.
        for goal in (f"Hey if {a} is on, turn off {b}", f"麻烦你如果{a}开着，关掉{b}",
                     f"設定画面の上の方にある長い名前の項目の{a}がオンなら、{b}をオフにして"):
            for states in ("01", "11"):
                with self.subTest(goal=goal, states=states):
                    self.assertEqual(press(goal, b, states), "refused")
        goal = f"如果设置页面最上面那个名字很长很长的项目{a}是关闭的，就打开它"
        self.assertEqual((press(goal, a, "00"), press(goal, a, "10")), ("refused", "refused"))
        goal = f"{a}が有効なら{b}を無効にして"
        self.assertEqual(press(goal, b, "00"), "refused")
        self.assertEqual(press(goal, a, "00"), (False, True))
        # Each direction word in the switch's own clause reads right or refuses; none falls back to on.
        for goal, off, on in ((f"{b}をオフにして", (False, True), (False, False)), (f"{b}をオンにして", (True, False), (True, True)),
                              (f"{b}を有効にして", (True, False), (True, True)), (f"{b}を無効にして", (False, True), (False, False)),
                              (f"{b}を無効にしてください", (False, True), (False, False)), (f"{b}は無効", "refused", "refused"),
                              (f"让{b}关着", (False, True), (False, False)), (f"让{b}开着", (True, False), (True, True)),
                              (f"{b}没开", "refused", "refused"), (f"{b}没关", "refused", "refused"), (b, "refused", "refused"),
                              (f"{b}的设置", "refused", "refused")):
            with self.subTest(goal=goal):
                self.assertEqual((press(goal, b, "00"), press(goal, b, "01")), (off, on))
        # Nor does such a clause borrow the direction of the clause beside it.
        for goal in (f"{b}没关，打开{a}", f"{b}关着，打开{a}", f"{b}は無効のまま、{a}はオンにして"):
            with self.subTest(goal=goal):
                self.assertEqual((press(goal, b, "00"), press(goal, b, "01")), ("refused", "refused"))

    def test_a_style_condition_tests_the_state_and_asks_nothing(self):
        def press(goal, state, label="Bold"):
            view = dict(elements=[control("1", "AXCheckBox", 50), control("2", "AXCheckBox", 100)],
                        tree=f"1 check box Bold, Value: {state}\n2 check box Italic, Value: 0", selected_text="hi")
            action = resolve(Command("click", (label,), 1, 1), dict(width=800, height=520, bounds=BOUNDS), view, goal)
            return action.toggle, action.already
        for goal in ("Enable bold if it is disabled", "Turn on bold if it's off", "如果加粗是关着的就打开加粗",
                     "太字がオフなら太字にして"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "1"), (("bold", True), True))
                self.assertEqual(press(goal, "0"), (("bold", True), False))
        for goal in ("Disable bold if it is enabled", "Turn off bold if it is on", "如果加粗开着就关闭加粗"):
            with self.subTest(goal=goal):
                self.assertEqual(press(goal, "1"), (("bold", False), False))
                self.assertEqual(press(goal, "0"), (("bold", False), True))
        # A condition that does not hold asks no change; one on something else, or naming the style only in it, is
        # not read.
        self.assertEqual(press("Enable bold if it is enabled", "0"), (("bold", True), True))
        self.assertEqual(press("太字を有効にして", "0"), (("bold", True), False))
        # 無効 is not read as on, and a style the request does not name is not pressed beside one it does.
        for goal, label in (("Make the title bold if dark mode is disabled", "Bold"), ("Enable italic if bold is disabled", "Bold"),
                            ("Enable italic if bold is disabled", "Italic"), ("Wi-Fi 关闭的话就加粗", "Bold"),
                            ("太字を無効にして", "Bold"), ("如果加粗是关着的就打开加粗", "Italic"), ("Make it bold", "Italic")):
            for state in ("0", "1"):
                with self.subTest(goal=goal, label=label, state=state), self.assertRaises(Refused):
                    press(goal, state, label)

    def test_rebuilt_editor_selection_needs_both_unchanged_context_and_new_text(self):
        def view(i, value, selection):
            return dict(focused=i, elements=[control(i, "AXTextArea", 12)],
                        tree=f"{i} text area file, Value: {value} (collapsed)", selected_text=selection)
        before = view("1", "A / old / C", "old")
        self.assertTrue(insertion_verified(before, view("2", "A / 周三 / C", None), "周三"))
        for value in ("周三", "A / 周三 / D", "A / old / C", "A / 周三周三 / C"):
            self.assertFalse(insertion_verified(before, view("2", value, None), "周三"))


class DesktopStream(unittest.TestCase):
    def setUp(self):
        self.events, self.dispatches, self.calls, self.order = [], [], [], []
        self.monitor = True
        self.state = "待处理"
        self.actions = {"1": "保存草稿", "2": "发送", "3": "审核"}
        self.guide = Guide(self.publish)
        self.guide.on_change(lambda place: self.order.append("point") if place else None)
        self.client = SimpleNamespace(call=self.call, config=object(), session_id="isolated", timeout=3)
        self.controller = SimpleNamespace(tools=ToolGateway(Mock(), computer_control=lambda: self.client.config),
                                          busy=lambda: False, server=SimpleNamespace(usage=None))
        for mock in (patch.dict(plugins.resolved, computer_use=True, screen_reading=True),
                     patch("tool_gateway.desktop.ComputerControlClient", return_value=self.client),
                     patch("tool_gateway.desktop.revoke_session"),
                     patch.dict(provider.PROVIDERS, {"local": self.open})):
            mock.start()
            self.addCleanup(mock.stop)
        self.live = LiveSessions(self.guide, self.publish, lambda: False, lambda: "local",
                                 lambda: "zh-Hans", lambda: None, controller=lambda: self.controller,
                                 appearance=lambda: self.appearance)
        self.appearance = "game"
        self.session = self.live.start()[1]["session_id"]
        self.addCleanup(self.live.stop)
        self.frame(1)
        self.revision = 0
        self.after = lambda _: {}

    def frame(self, n, bounds=BOUNDS):
        self.live.frame(n, "dGVzdA==", 1600, 1040, 123, bounds, n, .2, pid=88)

    def open(self, config):
        self.provider = ScriptedSession(config)
        return self.provider

    def publish(self, name, data):
        self.events.append((name, data))
        if self.monitor:
            arm(self.live, name, data)

    def call(self, method, args, **kwargs):
        self.calls.append((method, args))
        result = {}
        if method == "desktop_act":
            self.order.append("act")
            self.dispatches.append(args.get("element_id"))
            result = dict(action_id="local", verified=False)
            result.update(self.after(args))
        rows = [f"{i} button {title}" for i, title in self.actions.items()]
        rows += [f"4 static text, Value: {self.state}", f"5 static text, Value: 12:01:{len(self.calls) % 60:02}"]
        elements = [control(i, "AXButton", int(i)*50) for i in self.actions] + [control("4","AXStaticText",240),
            {**control("5", "AXStaticText", 10), "actions": []}]
        return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), elements=elements, tree="\n".join(rows),
                    user_inputs=0, **result)

    def request(self, text, mode="act", **extra):
        self.revision += 1
        return self.live.input(dict(phase="text", session_id=self.session, mode=mode, text=text, **extra), None)

    def emit(self, op, *args):
        self.provider.emit(Command(op, args, 1, self.revision))

    def done(self):
        self.provider.emit(provider.Say("", True, 1, self.revision))
        self.assertTrue(support.wait_for(lambda: any(e == "live.notice" and d["code"] == "ready" for e,d in self.events)))
        return "".join(d["text_delta"] for e,d in self.events if e == "line")

    def form(self, value=""):
        """A Name field holding value, and the Review and Public buttons. A dispatched fill writes its text unless
        after() says the input was "lost"; with self.moved the window gains a Draft button."""
        self.field, self.moved = value, False
        def read(method, args, **kw):
            self.calls.append((method, args))
            result = {}
            if method == "desktop_act":
                result = dict(action_id="local", verified=False, **self.after(args))
                if not result.get("error"):
                    self.dispatches.append(args.get("element_id") or args["action"])
                    if "text" in args and not result.pop("lost", False):
                        self.field = args["text"]
            elements = [control("1", "AXTextField", 10), control("2", "AXButton", 60), control("3", "AXButton", 110)]
            rows = [f"1 text field Name, Value: {self.field}", "2 button Review", "3 button Public"]
            if self.moved:
                elements.append(control("4", "AXButton", 160))
                rows.append("4 button Draft")
            return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), elements=elements,
                        tree="\n".join(rows), user_inputs=0, **result)
        self.client.call = read

    def results(self):
        """The result each turn started from now on ends with, in order."""
        seen, run = [], turns.Turn._run
        def record(turn):
            run(turn)
            seen.append(turn.result)
        mock = patch.object(turns.Turn, "_run", record)
        mock.start()
        self.addCleanup(mock.stop)
        return seen

    def test_wizard_rebinds_next_after_real_progress_and_ignores_replayed_line(self):
        self.actions = {"3": "下一步"}
        def update(_):
            self.state = f"第{len(self.dispatches) + 1}步"
            return {}
        self.state = "第1步"
        self.after = update
        self.request("请点击「下一步」两次", request_id="wizard")
        first = Command("click", ("下一步",), 1, self.revision, line=1, response="one")
        self.provider.emit(first)
        self.provider.emit(first)
        self.provider.emit(Command("click", ("下一步",), 1, self.revision, line=2, response="one"))
        self.assertIn("核对好了", self.done())
        self.request("请点击「下一步」两次", request_id="wizard")
        self.assertEqual((self.dispatches, self.state), (["3", "3"], "第3步"))
        self.assertEqual([r["verified"] for r in self.provider.receipts], [True, True])

    def test_a_named_form_cannot_skip_the_field_or_delegate_a_different_value(self):
        for goal, op, value in (
                ("在代号填入「BLUE」，点击审核，最后显示「完成」。", "click", "审核"),
                ('Fill Item with "BLUE", then click Review. Check the page shows "Ready".', "fill", "RED")):
            self.events.clear()
            self.request(goal)
            self.emit(op, value)
            self.done()
            self.assertFalse(self.dispatches)
            self.assertFalse(any(n == "live.notice" and d.get("code") == "review" for n, d in self.events))

    def test_unresolved_prohibitions_do_not_grant_the_last_verb(self):
        from live.desktop import permits
        for goal in ("不要发送或删除", "禁止保存和付款", "禁止发送、保存以及支付", "Do not send or delete"):
            self.assertFalse(permits(goal), goal)

    def test_a_word_the_request_only_mentions_is_never_pressed(self):
        for actions, state, goal, clicks, pressed in (
                ({"1": "安装", "2": "Delete"}, "待处理", "点'安装'到显示“Delete”", ("安装", "Delete"), ["1"]),
                ({"1": "刷新", "2": "Cancel"}, "Cancel", "按刷新到显示“Cancel”", ("Cancel",), []),
                ({"1": "重试", "2": "显示", "3": "返回"}, "显示", '一直点重试直到显示"显示，接着按"返回', ("显示",), []),
                ({"1": "保存", "2": "Sign out"}, "Sign out", '"Sign outと表示されるまで"保存をクリック、表示をクリック',
                 ("Sign out",), [])):
            with self.subTest(goal=goal):
                self.events.clear()
                self.dispatches.clear()
                self.actions, self.state = actions, state
                self.after = lambda _: dict(verified=True)
                self.request(goal)
                for title in clicks:
                    self.emit("click", title)
                self.done()
                self.assertEqual(self.dispatches, pressed)
                self.assertFalse(any(n == "live.notice" and d.get("code") == "review" for n, d in self.events))

    def test_navigation_cannot_repeat_on_same_step_even_if_native_accepted_a_press(self):
        self.actions = {"3": "Next"}
        self.state = "Step 1 of 3"
        self.after = lambda _: dict(verified=True)
        self.request("Click Next then click Next")
        self.emit("click", "Next")
        self.emit("click", "Next")
        self.assertIn("还没能核实", self.done())
        self.assertEqual(self.dispatches, ["3"])

    def test_changed_or_unverified_button_does_not_get_a_second_press(self):
        for change in (False, True):
            self.events.clear()
            self.dispatches.clear()
            def update(_):
                if change:
                    self.actions["4"] = self.actions.pop("3")
                return dict(verified=change)
            self.after = update
            self.request("点击审核两次")
            self.emit("click", "审核")
            self.emit("click", "审核")
            self.assertNotIn("核对好了", self.done())
            self.assertEqual(self.dispatches, ["3"])

    def test_uncertain_duplicate_never_becomes_success_or_a_second_review(self):
        self.after = lambda _: dict(verified=True)
        self.request("点击审核")
        self.emit("click", "审核")
        self.emit("click", " 审核 ")
        self.assertIn("没有重复", self.done())
        self.assertEqual(self.dispatches, ["3"])
        self.assertEqual(self.provider.receipts[-1]["reason"], "duplicate")

    def test_user_intervenes_between_steps_no_second_input(self):
        self.after = lambda _: {"user_acted": True}
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2)):
            self.request("点击保存草稿，然后点击审核")
            self.emit("click", "保存草稿")
            self.notice("yielding")
            self.emit("click", "审核")
            # The window did not change, so no newer picture comes: she asks again on the newest.
            self.assertTrue(support.wait_for(lambda: self.provider.receipts[-1].get("skipped") == "user_input"))
        self.done()
        self.assertEqual(self.dispatches, ["1"])

    def test_lost_receipt_or_duplicate_request_never_replays(self):
        self.after = lambda _: {"error": {"code": "bridge_timeout"}}
        self.request("点击审核", request_id="one")
        self.emit("click", "审核")
        self.emit("click", "审核")
        self.done()
        self.request("点击审核", request_id="one")
        self.assertEqual(self.dispatches, ["3"])
        self.assertEqual(self.provider.texts, ["点击审核"])
        self.assertIsNone(self.provider.receipts[-1]["sent"])
        self.assertFalse(any(a["kind"] in ("ring", "ink") for e, d in self.events if e == "annotations"
                             for a in d["annotations"]))

    def test_ambiguous_or_negated_goals_and_guidance_do_not_write(self):
        self.actions["6"] = "审核"
        for text, mode in [("先别点，只说在哪", "act"), ("点击审核", "guide"), ("点击审核", "act")]:
            self.events.clear()
            self.request(text, mode)
            self.emit("click", "审核")
            self.done()
        self.assertFalse(self.dispatches)

    def test_takeover_retires_queued_actions_and_only_the_current_grant(self):
        self.request("点击保存草稿，然后点击审核")
        self.emit("click", "保存草稿")
        self.assertTrue(support.wait_for(lambda: any(e.get("sent") is True for e in getattr(self.provider, "receipts", []))))
        token = next(d["token"] for _, d in self.events if d.get("code") == "acting")
        interrupt = dict(phase="interrupt", session_id=self.session, mode="act", token=token)
        self.assertEqual(self.live.input(interrupt, None)[0], 200)
        self.emit("click", "审核")
        self.assertEqual(self.provider.receipts[-1], {"skipped": "user_takeover"})
        self.revision += 1
        self.request("点击审核")
        self.assertEqual(self.live.input(interrupt, None)[0], 409)
        self.emit("click", "审核")
        self.done()
        self.assertEqual(self.dispatches, ["1", "3"])

    def test_reviewed_dictation_rechecks_the_original_selection_before_pressing(self):
        def changed(method, args, **kw):
            result = self.call(method, args, **kw)
            result.update(selected_text="same", selection_length=4, selection_start=2 if len(self.calls) == 1 else 20)
            return result
        self.client.call = changed
        req = dict(mode="auto", session_id=self.session, draft_id="recording")
        self.assertEqual(self.live.input(dict(req, phase="draft_begin"), None)[0], 200)
        self.assertTrue(support.wait_for(lambda: self.live._live.voice_anchor is not None))
        self.assertFalse(self.dispatches)
        self.assertEqual(self.live.input(dict(req, phase="draft_ready"), None)[0], 200)
        self.revision = 2
        self.assertEqual(self.live.input(dict(req, phase="text", text="点击审核", request_id="edited"), None)[0], 200)
        self.emit("click", "审核")
        self.assertIn("变了", self.done())
        self.assertFalse(self.dispatches)

    def test_dictation_without_focus_can_prepare_text_but_has_no_permission_to_click(self):
        req = dict(mode="auto", session_id=self.session, draft_id="unbound")
        self.assertEqual(self.live.input(dict(req, phase="draft_begin", unbound=True), None)[0], 200)
        self.assertEqual(self.live.input(dict(req, phase="draft_ready"), None)[0], 200)
        self.assertFalse(self.calls)
        self.revision = 2
        self.assertEqual(self.live.input(dict(req, phase="text", text="点击审核", request_id="late"), None)[0], 200)
        self.emit("click", "审核")
        self.assertIn("没能确认操作目标", self.done())
        self.assertFalse(self.dispatches)

    def test_disabled_acting_does_not_spend_a_response_or_accept_recording(self):
        with patch.dict(plugins.resolved, computer_use=False):
            with self.assertRaises(provider.ProviderError):
                self.request("点击保存草稿")
            result = self.live.input(dict(phase="begin", mode="act", session_id=self.session), None)
            self.assertEqual(result, (409, {"error": "computer_use_off"}))
            self.assertFalse(self.provider.texts)

    def test_cross_window_draft_only_uses_the_twice_read_title_and_never_submits(self):
        self.live.stop()
        self.session = self.live.start("desktop")[1]["session_id"]
        left = dict(pid=74, window_id=211, bounds=dict(x=-1600, y=45, width=800, height=520))
        self.live.frame(1, "dGVzdA==", 1000, 520, 123, dict(x=-1600, y=45, width=1600, height=520),
                        1.0, 1, pid=88, screens=[BOUNDS, left["bounds"]], left=left, focus=BOUNDS,
                        views=[dict(x=0, y=0, width=800, height=520), dict(x=800, y=0, width=200, height=130)])
        observed, changes = [], []
        def read(method, params, **kw):
            if method in ("desktop_cancel", "desktop_release"):
                return {}
            source = params.get("target", {}).get("pid") == 74
            if source:
                observed.append(self.state)
                return dict(mode="full", target=left, snapshot_id="source", elements=[control("0", "AXWindow", 0)],
                            tree="0 window " + self.state, user_inputs=0)
            if method == "desktop_act":
                changes.append(params)
            return dict(mode="full", target=TARGET, snapshot_id="right", action_id="request" if changes else None,
                        elements=[control("1", "AXTextField", 10)],
                        tree="1 text field 草稿" + (", Value: " + changes[0]["text"] if changes else ""), user_inputs=0)
        self.client.call = read
        self.state = "Forecast / 五月"
        self.request("把左窗标题填入右窗草稿，不发送")
        self.emit("fill", "Wrong title from the previous frame")
        self.emit("click", "发送")
        self.assertIn("没有发送", self.done())
        self.assertEqual(observed, [self.state, self.state])
        self.assertEqual(changes, [dict(snapshot_id="right", action="set_value", element_id="1", text=self.state)])
        self.assertNotIn(self.state, str(self.provider.receipts))
        self.assertEqual(self.provider.texts, [], "this user-selected field transfer stays local")

    def test_a_changed_source_or_nonempty_draft_never_receives_a_write_or_uses_a_model_guess(self):
        self.live.stop()
        self.session = self.live.start("desktop")[1]["session_id"]
        left = dict(pid=74, window_id=211, bounds=dict(x=-1600, y=45, width=800, height=520))
        self.live.frame(1, "dGVzdA==", 1000, 520, 123, dict(x=-1600, y=45, width=1600, height=520),
                        1.0, 1, pid=88, screens=[BOUNDS, left["bounds"]], left=left, focus=BOUNDS,
                        views=[dict(x=0, y=0, width=800, height=520), dict(x=800, y=0, width=200, height=130)])
        seen = []
        def read(method, params, **kw):
            if method == "desktop_act":
                self.dispatches.append(params)
            if method != "desktop_observe":
                return {}
            if params["target"]["pid"] == 74:
                seen.append(1)
                title = "New" if case == "changed" and len(seen) > 1 else "Old"
                return dict(mode="full", target=left, snapshot_id="a", elements=[control("0", "AXWindow", 0)],
                            tree="0 window " + title, user_inputs=0)
            return dict(mode="full", target=TARGET, snapshot_id="b", elements=[control("1", "AXTextField", 10)],
                        tree="1 text field 内部草稿" + (", Value: existing" if case == "occupied" else ""), user_inputs=0)
        self.client.call = read
        for case, goal, reads in (("occupied", "把左窗标题填入右窗内部草稿，不要发送", 1),
                                  ("changed", "把左窗标题填入右窗内部草稿，不要发送", 2),
                                  ("reversed", "把右窗草稿写入左窗标题，不要发送", 0),
                                  ("missing", "把左窗标题填入右窗客户草稿，不要发送", 0)):
            self.events.clear()
            seen.clear()
            self.request(goal, "auto")
            self.assertTrue(support.wait_for(lambda: any(e == "live.notice" and d["code"] == "ready" for e,d in self.events)))
            self.assertEqual(len(seen), reads, case)
            self.assertFalse(self.dispatches)
            self.assertFalse(self.provider.texts)

    def test_changed_selection_without_a_key_event_cannot_be_overwritten(self):
        selection = iter(("old", "other"))
        def read(method, params, **kw):
            if method == "desktop_act":
                self.dispatches.append(params)
            if method != "desktop_observe":
                return {}
            return dict(mode="full", target=TARGET, snapshot_id="t", elements=[control("1", "AXTextArea", 10)],
                        tree="1 text area, Value: old and other", focused="1", selected_text=next(selection), user_inputs=0)
        self.client.call = read
        self.request("把选中的文字替换为新内容")
        self.emit("insert", "新内容")
        self.assertIn("变了", self.done())
        self.assertFalse(self.dispatches)

    def test_matching_words_at_a_different_offset_cannot_be_overwritten(self):
        offsets = iter((0, 6))
        def read(method, params, **kwargs):
            self.calls.append(method)
            return dict(mode="full", target=TARGET, snapshot_id="t", elements=[control("1", "AXTextArea", 10)],
                        tree="1 text area, Value: old / old", focused="1", selected_text="old",
                        selection_start=next(offsets), selection_length=3, user_inputs=0)
        self.client.call = read
        self.request("把选中的内容替换为新内容")
        self.emit("insert", "新内容")
        self.assertIn("变了", self.done())
        self.assertNotIn("desktop_act", self.calls)

    def test_takeover_sent_during_transcription_survives_route_change(self):
        with patch("live.turn.Turn.start"):
            for phase in ("begin", "pcm", "commit"):
                data = dict(session_id=self.session, phase=phase, mode="auto")
                if phase == "pcm":
                    data["pcm"] = "AAAA" * 1800
                self.assertEqual(self.live.input(data, None)[0], 200)
            token = self.notice("transcribing")["token"]
            self.provider.emit(provider.Transcript("点击审核", "auto", 1))
            self.assertEqual(self.notice("acting")["token"], token)
            self.assertEqual(self.live.input(dict(session_id=self.session, phase="interrupt", mode="act", token=token), None)[0], 200)
            self.assertFalse(self.live.state().get("panel_pending"))
            self.assertFalse(self.dispatches)

    def speak(self, text):
        for phase in ("begin", "pcm", "commit"):
            data = dict(session_id=self.session, phase=phase, mode="auto")
            if phase == "pcm":
                data["pcm"] = "AAAA" * 1800
            self.assertEqual(self.live.input(data, None)[0], 200)
        self.revision += 1
        self.provider.emit(provider.Transcript(text, "auto", self.revision))

    def test_a_spoken_stop_phrase_stops_her_work_and_keeps_the_session(self):
        with patch("live.turn.Turn.start"):
            self.request("点击审核")
            self.speak("等等")
            self.assertEqual(self.events[-2][1]["code"], "interrupted")
            self.request("点击审核")
            self.speak("停")
            self.assertTrue(self.live.state()["on"])
            self.speak("算了")
            self.assertTrue(self.live.state()["on"])
            self.assertIsNone(self.live._live.turn)
            self.speak("停")
            self.assertFalse(self.live.state()["on"])

    def test_a_distant_clock_allows_review_but_target_occlusion_and_return_or_missing_samples_revoke_it(self):
        from live.geometry import tile_count
        seq = 1
        def frame(tile, gap=False):
            nonlocal seq
            changed = bytearray(tile_count(1600, 1040))
            changed[tile] = 1
            seq += 1
            return self.live.frame(seq, f"frame-{seq}", 1600, 1040, 123, BOUNDS, float(seq), .1,
                                   pid=88, regions=None if gap else (seq - 1, bytes(changed)), gap=gap)

        for failure in ("clock", "covered", "gap", "status"):
            self.events.clear()
            self.request("点击画布中间")
            original = seq
            frame(20)
            self.provider.emit(Command("click", (800, 520, "画布"), original, self.revision))
            token = self.notice("review")["token"]
            if failure == "covered":
                frame(8 * 25 + 12)
            elif failure == "status":
                self.state = "点击后将直接提交"
            frame(20, gap=failure == "gap")
            self.assertEqual(self.live.input(dict(session_id=self.session, phase="confirm", mode="act", token=token), None)[0], 200)
            self.provider.emit(provider.Say("", True, seq, self.revision))
            self.notice("ready")
            self.assertEqual(self.dispatches, [None], failure)

    def test_selection_moved_to_equal_text_during_dictation_has_no_write_or_save(self):
        released = threading.Event()
        offset = 0

        def read(method, params, **kwargs):
            self.calls.append(method)
            return dict(mode="full", target=TARGET, snapshot_id="voice", elements=[control("6", "AXTextArea", 10)],
                        tree="6 text area, Value: July / July", focused="6", selected_text="July",
                        selection_start=offset, selection_length=4, user_inputs=0)
        self.client.call = read

        def send(phase, **data):
            record = dict(phase=phase, session_id=self.session, mode="act", **data)
            self.assertEqual(self.live.input(record, None)[0], 200)

        with patch("tool_gateway.desktop.revoke_session", side_effect=lambda *a, **kw: released.set()):
            send("begin")
            self.revision += 1
            self.assertTrue(released.wait(2))
        self.assertEqual(self.calls, ["desktop_observe"])
        offset = 7
        send("pcm", pcm="AAAA" * 1800)
        send("commit")
        self.provider.emit(provider.Transcript("把选中的文字替换为「八月」并保存", "act", self.revision))
        self.emit("insert", "八月")
        self.emit("key", SHORTCUT_MODIFIER + "+s")
        self.assertIn("选区变了", self.done())
        self.assertNotIn("desktop_act", self.calls)
        self.assertNotIn("July", str(self.provider.receipts))

    def formatting_view(self):
        self.styles = {"Bold": False, "Italic": False, "Align Center": False}
        self.inputs = 0

        def read(method, params, **kw):
            names = list(self.styles)
            if method == "desktop_act":
                name = names[int(params["element_id"]) - 1]
                self.dispatches.append(name)
                self.styles[name] = not self.styles[name]
            return dict(mode="full", target=TARGET, snapshot_id="v", selected_text="Friday",
                        action_id="local" if method == "desktop_act" else None, user_inputs=self.inputs,
                        elements=[control(str(i), "AXCheckBox", i*50) for i in range(1, 4)],
                        tree="\n".join(f"{i} check box {s}, Value: {int(self.styles[s])}"
                                       for i, s in enumerate(names, 1)))
        self.client.call = read

    def notice(self, code):
        def find():
            return next((d for name, d in self.events if name == "live.notice" and d["code"] == code), None)
        self.assertTrue(support.wait_for(find), self.events)
        if code not in ("manual", "review"):
            return find()
        self.assertNotIn("label", find())
        self.assertNotIn("token", find())
        self.assertTrue(self.live.state()["panel_pending"])
        result = self.live.input(dict(session_id=self.session, phase="panel", mode="ask"), None)
        self.assertEqual(result[1]["code"], code)
        return result[1]

    def test_review_grants_only_the_unchanged_named_action_once(self):
        original = self.client.call
        def consistent(*args, **kwargs):
            value = original(*args, **kwargs)
            value["tree"] = value["tree"].split("\n5 static text")[0]
            return value
        self.client.call = consistent
        self.request("请点击发送")
        self.emit("click", "发送")
        review = self.notice("review")
        self.assertIn("发送", review["label"])
        grant = dict(session_id=self.session, phase="confirm", mode="act", token=review["token"])
        self.assertEqual(self.live.input({**grant, "text": "not a text field"}, None)[0], 409)
        self.assertEqual(self.live.input(grant, None)[0], 200)
        self.assertEqual(self.live.input(grant, None)[0], 409)
        self.emit("click", "发送")
        self.done()
        self.assertEqual(self.dispatches, ["2"])

    def test_already_off_and_mixed_switches_are_never_reversed_by_a_guessed_click(self):
        for state, answer in [("0", "已经"), ("mixed", "指明")]:
            self.events.clear()
            def read(method, params, **kw):
                self.calls.append(method)
                return dict(mode="full", target=TARGET, snapshot_id="t", elements=[control("1", "AXSwitch", 10)],
                            tree=f"1 switch 自动同步, Value: {state}", user_inputs=0)
            self.client.call = read
            self.request("请关闭自动同步")
            self.emit("click", "自动同步")
            self.assertIn(answer, self.done())
        self.assertNotIn("desktop_act", self.calls)

    def test_busy_view_and_wait_loops_cannot_spend_another_response_without_progress(self):
        self.provider.feedback = Mock()
        self.request("点击审核")
        for seq in range(2, 105):
            self.frame(seq)
        self.emit("click", "审核")
        self.provider.emit(Command("wait", (), 104, self.revision))
        self.frame(105)
        self.done()
        self.assertEqual(self.dispatches, ["3"])
        self.assertFalse(any(c.kwargs.get("resume") for c in self.provider.feedback.call_args_list))

    def test_delegation_uses_only_a_confirmed_user_request_and_no_screen_or_chat_history(self):
        goal = "请在后台整理以下会议要点，周三评估，周五复盘"
        self.controller.jobs = Mock()
        self.controller.jobs.store.get.return_value = {"state": "queued"}
        self.controller.submit_job = Mock(return_value={"job_id": "task"})
        with patch.dict(plugins.resolved, personal_agent=True):
            self.request(goal)
            review = self.notice("review")
            self.assertIn(goal, review["label"])
            self.controller.submit_job.assert_not_called()
            confirm = dict(session_id=self.session, phase="confirm", mode="act", token=review["token"])
            self.live.input(confirm, None)
            self.notice("ready")
            self.assertEqual(self.live.input(confirm, None)[0], 409)
        self.assertEqual(self.controller.submit_job.call_args.args, (goal, goal, goal))
        self.assertIsNone(self.controller.submit_job.call_args.kwargs["conversation_id"])
        self.assertEqual(self.provider.texts, [])
        self.assertFalse(self.calls)
        self.live.job_updated("unrelated", "failed")
        self.live.job_updated("task", "succeeded")
        self.live.job_updated("task", "succeeded")
        lines = "".join(d["text_delta"] for name, d in self.events if name == "line")
        self.assertEqual(lines.count("有结果了"), 1)
        self.assertNotIn("没完成", lines)

    def test_an_unrequested_button_or_background_job_cannot_be_added_by_a_model(self):
        self.request("点击审核")
        self.emit("click", "保存草稿")
        self.done()
        self.assertFalse(self.dispatches)
        self.events.clear()
        self.request("点击审核")
        self.emit("handoff")
        self.done()
        self.assertFalse(any(d.get("code") == "review" for _, d in self.events))

    def test_sensitive_act_requires_its_own_review_and_rechecks_the_target(self):
        self.request("点击发送")
        self.emit("click", "发送")
        self.assertTrue(support.wait_for(lambda: any(d.get("code")=="review" for _,d in self.events)))
        review = self.notice("review")
        self.assertFalse(self.dispatches)
        confirm = dict(phase="confirm", session_id=self.session, mode="act", token="old")
        self.assertEqual(self.live.input(confirm, None)[0], 409)
        self.actions["2"] = "删除"
        confirm["token"] = review["token"]
        self.assertEqual(self.live.input(confirm, None)[0], 200)
        self.done()
        self.assertFalse(self.dispatches)

    def test_window_geometry_change_during_read_revokes_grant(self):
        started, release = threading.Event(), threading.Event()
        request = self.client.call
        def paused(*a, **kw):
            started.set()
            release.wait(2)
            return request(*a, **kw)
        self.client.call = paused
        self.request("点击审核")
        self.assertTrue(started.wait(1))
        self.emit("click", "审核")
        self.frame(2, {**BOUNDS, "x": -660})
        release.set()
        self.provider.emit(Command("click", ("审核",), 1, self.revision))
        self.assertFalse(self.dispatches)

    def test_forbidden_submission_does_not_become_a_review(self):
        self.request("点保存草稿，不要发送")
        self.emit("click", "发送")
        self.done()
        self.assertFalse(self.dispatches)
        self.assertFalse(any(d.get("code") == "review" for _, d in self.events))

    def test_the_card_of_a_point_click_names_the_control_under_the_point_not_the_models_words(self):
        def read(method, args, **kw):
            self.calls.append((method, args))
            return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), user_inputs=0,
                        elements=[control("1", "AXGroup", 50)], tree="1 group Delete")
        self.client.call = read
        self.request("打开这个菜单")
        self.emit("click", 1080, 136, "Continue")
        label = self.notice("review")["label"]
        self.assertIn("Delete", label)
        self.assertIn("(540, 68)", label)
        self.assertNotIn("Continue", label)

    def test_a_requested_save_waits_for_every_requested_step(self):
        self.form()
        results = self.results()
        self.request('Fill Name with "Bob", click Review, click Public, then save')
        self.emit("fill", "Bob")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["1"], ["missing_steps"]))

    def test_a_masked_placeholder_is_never_typed(self):
        self.form()
        results = self.results()
        self.request('Fill Name with "[已遮蔽:密钥]"')
        self.emit("fill", "[已遮蔽:密钥]")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), ([], ["blocked"]))

    def test_a_line_with_no_picture_in_an_ordinary_act_reply_is_refused(self):
        self.request("点击审核")
        self.provider.emit(Command("click", ("审核",), -1, self.revision))
        self.done()
        self.assertEqual(self.dispatches, [])

    def test_a_windows_app_whose_exe_the_blacklist_lists_is_not_opened(self):
        import tempfile
        from observation.blacklist import Blacklist
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.live.blacklist = Blacklist(Path(folder.name) / "blacklist.json")
        app = "{6D809377-6AF0-444B-8957-A3773F02200E}\\Telegram Desktop\\Telegram.exe"
        results = self.results()
        with patch("live.turn.applications", return_value=[("Telegram", app, app)]), patch("live.turn.launch") as launch:
            self.request("打开 Telegram", "auto")
            self.assertTrue(support.wait_for(lambda: results))
        launch.assert_not_called()
        self.assertEqual(results, ["blocked"])

    def test_an_app_excluded_by_one_of_its_names_is_not_opened_by_another(self):
        import tempfile
        from observation.blacklist import Blacklist
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        apps = [("Calculator", "/Applications/Calculator.app", "com.apple.calculator"),
                ("计算器", "/Applications/Calculator.app", "com.apple.calculator"),
                ("計算機", "/Applications/Calculator.app", "com.apple.calculator"),
                ("Notes", "/Applications/Notes.app", "com.apple.notes")]
        for excluded in ("Calculator", "计算器", "計算機"):
            self.live.blacklist = Blacklist(Path(folder.name) / f"{excluded}.json")
            self.live.blacklist.add("app_names", excluded)
            for said in ("打开计算器", "open Calculator", "計算機を開いて", "启动计算器"):
                with self.subTest(excluded=excluded, said=said):
                    results = self.results()
                    with patch("live.turn.applications", return_value=apps), patch("live.turn.launch") as launch:
                        self.request(said, "auto")
                        self.assertTrue(support.wait_for(lambda: results))
                    launch.assert_not_called()
                    self.assertEqual(results, ["blocked"])
            # Another app still opens.
            results = self.results()
            with patch("live.turn.applications", return_value=apps), patch("live.turn.launch") as launch:
                self.request("open Notes", "auto")
                self.assertTrue(support.wait_for(lambda: results))
            launch.assert_called_once_with("/Applications/Notes.app", website=False)
        # An allow list goes by the name she opens it by, as before.
        self.live.blacklist = Blacklist(Path(folder.name) / "allow.json")
        self.live.blacklist.set_mode("allow")
        self.live.blacklist.add("app_names", "Calculator", allow=True)
        results = self.results()
        with patch("live.turn.applications", return_value=apps), patch("live.turn.launch") as launch:
            self.request("open Calculator", "auto")
            self.assertTrue(support.wait_for(lambda: results))
        launch.assert_called_once_with("/Applications/Calculator.app", website=False)

    def test_system_settings_opens_the_settings_app_by_its_name_on_either_system(self):
        for said, installed in (("打开系统设置", "System Settings"), ("打开系统设置", "Settings"), ("打开系统设置", "设置"),
                                ("open System Settings", "System Settings"), ("open System Settings", "Settings"),
                                ("open System Settings", "设置")):
            with self.subTest(said=said, installed=installed):
                results = self.results()
                with patch("live.turn.applications", return_value=[(installed, "settings-id", "settings-id")]), \
                        patch("live.turn.launch") as launch:
                    self.request(said, "auto")
                    self.assertTrue(support.wait_for(lambda: results))
                launch.assert_called_once()
                self.assertEqual(launch.call_args.args[0], "settings-id")


class SessionRecord(unittest.TestCase):
    """The session's record of desktop writes across the replies of one request and across requests."""

    def setUp(self):
        self.s = DesktopStream()
        self.addCleanup(self.s.doCleanups)
        self.s.setUp()

    def again(self, text):
        # A regenerated reply inside the same request: a new turn, no new user request.
        self.s.events.clear()
        with self.s.live._lock:
            self.s.live._route(self.s.live._live, text, "act", False, Journal(None))

    def states(self):
        live = self.s.live._live
        return [e.state for e in live.record.steps(live.task)]

    def test_an_unknown_write_is_not_sent_again_by_a_second_reply(self):
        s = self.s
        for failure in ({"error": {"code": "bridge_timeout"}}, {"action_id": None}):
            with self.subTest(failure=failure):
                s.dispatches.clear()
                s.events.clear()
                s.after = lambda _: dict(failure)
                s.request("点击审核")
                s.emit("click", "审核")
                s.done()
                s.after = lambda _: {"verified": True}
                self.again("点击审核")
                s.emit("click", "审核")
                reply = s.done()
                self.assertEqual(s.dispatches, ["3"])
                self.assertIn(message("unknown_result", "zh-Hans"), reply)
                self.assertEqual(self.states(), ["unknown", "refused"])

    def test_a_later_write_of_the_request_waits_for_the_unknown_one_but_a_look_does_not(self):
        s = self.s
        s.after = lambda _: {"error": {"code": "bridge_timeout"}}
        s.request("先点击保存草稿，再点击审核")
        s.emit("click", "保存草稿")
        s.done()
        s.after = lambda _: {"verified": True}
        self.again("点击审核")
        s.emit("point", 100, 70, 40, 80)
        s.emit("click", "审核")
        reply = s.done()
        self.assertEqual(s.dispatches, ["1"])
        self.assertIn(message("unknown_result", "zh-Hans"), reply)
        self.assertTrue(any(a["kind"] == "box" for e, d in s.events if e == "annotations" for a in d["annotations"]))
        self.assertEqual(self.states(), ["unknown", "refused"])

    def test_a_cancel_during_dispatch_leaves_the_write_unknown_until_its_late_result(self):
        s = self.s
        s.after = lambda _: {"verified": True}
        perform, seen = Desktop.perform, []
        def cancelled(desktop, action):
            result = perform(desktop, action)
            with s.live._lock:
                s.live._interrupt(s.live._live)
            seen.extend(self.states())
            return result
        with patch.object(Desktop, "perform", cancelled):
            s.request("点击审核")
            s.emit("click", "审核")
            self.assertTrue(support.wait_for(lambda: self.states() == ["verified"]))
        self.assertEqual(seen, ["unknown"])
        self.assertEqual(s.live._live.record.steps(s.live._live.task)[0].reason, "late")
        self.assertEqual(s.dispatches, ["3"])


class Acts:
    """A router that calls every request an action of `steps`."""

    def __init__(self, steps):
        self.steps = steps

    def route(self, text, state, timeout):
        return {"route": "act", "view": True, "steps": self.steps}

    def usage(self):
        return {}

    def close(self):
        pass


class StepLoop(unittest.TestCase):
    """Repeats of one control decided by what the view shows, and a turn that asks again with each new view."""

    def setUp(self):
        self.s = DesktopStream()
        self.addCleanup(self.s.doCleanups)
        self.s.setUp()
        self.seq, self.resumed, self.asked = 1, [], []
        self.listen()

    def listen(self):
        """Record each new view the turn asks the session's model about, and in asked its receipts and when."""
        def feedback(revision, entries, resume=False):
            self.s.provider.receipts = entries
            if resume:
                self.resumed.append(len(entries))
                self.asked.append((entries, time.monotonic()))
        self.s.provider.feedback = feedback

    def wizard(self, last):
        """Next moves "Step N of last" on up to last, and a new picture follows each press."""
        s = self.s
        s.actions = {"3": "Next"}
        s.state = f"Step 1 of {last}"

        def advance(_):
            s.state = f"Step {min(int(s.state.split()[1]) + 1, last)} of {last}"
            self.seq += 1
            s.live.frame(self.seq, "dGVzdA==", 1600, 1040, 123, BOUNDS, time.time(), .2, pid=88)
            return {}
        s.after = advance

    def end(self):
        self.s.provider.emit(provider.Say("", True, 1, self.s.revision))

    def routed(self, text, steps="many"):
        """Ask in a session whose router calls every request an action, as the model does for words the local rules do not know."""
        s = self.s
        s.live.stop()
        s.live._router = lambda key: Acts(steps)
        s.session, s.revision = s.live.start()[1]["session_id"], 0
        self.listen()
        s.frame(self.seq)
        s.request(text, "auto")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is not None))

    def test_one_step_per_reply_continues_with_each_new_view_until_the_check(self):
        s = self.s
        self.wizard(12)
        s.request("Click Next until it says Step 12 of 12")
        for n in range(1, 11):
            s.emit("click", "Next")
            self.end()
            self.assertTrue(support.wait_for(lambda: len(self.resumed) == n))
        s.emit("click", "Next")
        reply = s.done()  # the eleventh press shows the text: no new view is asked for
        self.assertEqual((s.dispatches, s.state), (["3"] * 11, "Step 12 of 12"))
        self.assertIn("Step 12 of 12", reply)
        self.assertEqual(self.resumed, list(range(1, 11)))

    def test_a_check_of_the_named_text_before_it_shows_does_not_end_an_until(self):
        s = self.s
        self.wizard(12)
        s.request("Click Next until it says Step 12 of 12")
        for _ in range(6):  # the model miscounts and checks for the end too early
            s.emit("click", "Next")
        s.emit("check", "Step 12 of 12")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [6]))
        for _ in range(5):
            s.emit("click", "Next")
        reply = s.done()
        self.assertEqual((s.dispatches, s.state), (["3"] * 11, "Step 12 of 12"))
        self.assertIn("Step 12 of 12", reply)

    UNTIL_THEN = ("Click Next until it says Step 3 of 3, then click Close", "一直点击Next到显示Step 3 of 3，然后点击Close",
                  "Click Next until Step 3 of 3 appears, then click Close",
                  "NextをStep 3 of 3と表示されるまでクリックして。Closeをクリックして")

    def test_the_press_after_an_until_comes_once_its_text_shows_and_ends_the_request(self):
        for goal in self.UNTIL_THEN:
            with self.subTest(goal=goal):
                self.setUp()
                s = self.s
                self.wizard(3)
                s.actions = {"3": "Next", "1": "Close"}
                s.request(goal)
                for title in ("Next", "Next", "Close"):
                    s.emit("click", title)
                s.done()
                self.assertEqual((s.dispatches, s.state), (["3", "3", "1"], "Step 3 of 3"))

    def test_the_press_after_an_until_waits_for_its_text(self):
        for goal in self.UNTIL_THEN:
            with self.subTest(goal=goal):
                self.setUp()
                s = self.s
                self.wizard(3)
                s.actions = {"3": "Next", "1": "Close"}
                s.request(goal)
                s.emit("click", "Next")
                s.emit("click", "Close")
                s.done()
                self.assertEqual((s.dispatches, s.state), (["3"], "Step 2 of 3"))

    def test_a_named_press_comes_again_only_after_a_verified_press_that_changed_the_view(self):
        s = self.s
        until = "一直点击保存草稿直到显示已保存2次"
        for goal, case, presses in ((until, "changed", 2), ("点击保存草稿", "changed", 1), (until, "unchanged", 1),
                                    (until, "unverified", 1), (until, "unknown", 1)):
            with self.subTest(goal=goal, case=case):
                s.dispatches.clear()
                s.events.clear()
                s.state = "未提交"

                def after(_):
                    if case == "unknown":
                        return {"error": {"code": "bridge_timeout"}}
                    if case != "unchanged":
                        s.state = f"已保存{len(s.dispatches)}次"
                    return {"verified": case != "unverified"}
                s.after = after
                s.request(goal)
                s.emit("click", "保存草稿")
                s.emit("click", "保存草稿")
                reply = s.done()
                self.assertEqual(s.dispatches, ["1"] * presses)
                self.assertEqual("核对过了" in reply, presses == 2)
                # A press whose result was not verified and seen is never reported as checked.
                if case != "changed":
                    self.assertFalse("核对好了" in reply or "核对过了" in reply, reply)
                # A press the user did not ask to repeat is never pressed again, whatever the view shows.
                self.assertEqual("没有重复" in reply, case in ("unchanged", "unverified") or goal == "点击保存草稿")

    def test_a_reviewed_press_is_never_repeated(self):
        s = self.s
        original = s.client.call

        def consistent(*args, **kwargs):
            value = original(*args, **kwargs)
            value["tree"] = value["tree"].split("\n5 static text")[0]
            return value
        s.client.call = consistent

        def sent(_):
            s.state = "已发送"
            return {"verified": True}
        s.after = sent
        s.request("请点击发送")
        s.emit("click", "发送")
        review = s.notice("review")
        grant = dict(session_id=s.session, phase="confirm", mode="act", token=review["token"])
        self.assertEqual(s.live.input(grant, None)[0], 200)
        s.emit("click", "发送")
        reply = s.done()
        self.assertEqual(s.dispatches, ["2"])
        self.assertIn("没有重复", reply)
        self.assertEqual(sum(d["code"] == "review" for e, d in s.events if e == "live.notice"), 1)

    def test_a_pointer_click_is_never_repeated(self):
        s = self.s
        original = s.client.call

        def unpressable(*args, **kwargs):
            value = original(*args, **kwargs)
            for item in value["elements"]:
                if item["element_id"] == "1":
                    item["actions"] = []
            return value
        s.client.call = unpressable

        def saved(_):
            s.state = f"已保存{len(s.dispatches)}次"
            return {"verified": True}
        s.after = saved
        s.request("点击保存草稿")
        s.emit("click", "保存草稿")
        s.emit("click", "保存草稿")
        reply = s.done()
        self.assertEqual([args["action"] for method, args in s.calls if method == "desktop_act"], ["click"])
        self.assertIn("没有重复", reply)

    def test_the_loop_ends_at_its_cap_with_its_own_message(self):
        for goal in ("Click Next until it says Step 60 of 60", "一直点击Next到显示Step 60 of 60",
                     "Click Next until Step 60 of 60 appears"):
            with self.subTest(goal=goal):
                self.setUp()
                s = self.s
                self.wizard(60)
                s.request(goal)
                for n in range(1, 41):
                    s.emit("click", "Next")
                    self.end()
                    self.assertTrue(support.wait_for(lambda: len(self.resumed) == n))
                s.emit("click", "Next")
                reply = s.done()
                self.assertEqual((len(s.dispatches), len(self.resumed)), (41, 40))
                self.assertIn(message("step_limit", "zh-Hans"), reply)

    def test_a_stop_phrase_during_the_loop_ends_it(self):
        s = self.s
        self.wizard(12)
        s.request("Click Next until it says Step 12 of 12")
        s.emit("click", "Next")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1]))
        s.speak("等等")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        s.provider.emit(Command("click", ("Next",), 1, s.revision - 1))
        self.assertEqual(s.dispatches, ["3"])
        self.assertTrue(s.live.state()["on"])

    def touch(self, kind):
        """The user's own input of kind while she acts, as the shell reports it."""
        s = self.s
        token = s.notice("acting")["token"]
        return s.live.input(dict(session_id=s.session, phase="interrupt", mode="act", token=token, input=kind), None)[0]

    def picture(self):
        """A new picture of the window, taken now."""
        self.seq += 1
        self.s.live.frame(self.seq, "dGVzdA==", 1600, 1040, 123, BOUNDS, time.time(), .2, pid=88)

    def said(self):
        return "".join(d["text_delta"] for e, d in self.s.events if e == "line")

    def first(self):
        """Her first press, read back."""
        self.s.emit("click", "Next")
        self.assertTrue(support.wait_for(lambda: any(r.get("reason") in ("readback", "dispatched")
                                                     for r in getattr(self.s.provider, "receipts", []))))

    def cut_press(self, lands):
        """Her first press the user's input cuts before its read-back; lands: whether it moved the step on."""
        s = self.s
        advance = s.after
        s.after = lambda args: {**(advance(args) if lands or len(s.dispatches) > 1 else {}), "user_acted": len(s.dispatches) == 1}
        s.request("Click Next until it says Step 5 of 5")
        s.emit("click", "Next")
        self.assertTrue(support.wait_for(
            lambda: any(d["code"] == "yielding" for e, d in s.events if e == "live.notice")))
        self.picture()
        self.assertTrue(support.wait_for(lambda: self.asked))
        seq = self.seq
        for _ in range(4 if lands else 5):
            s.provider.emit(Command("click", ("Next",), seq, s.revision))
        s.provider.emit(provider.Say("", True, seq, s.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))

    def test_a_press_cut_before_its_read_back_counts_once_the_new_picture_shows_it_took_effect(self):
        s = self.s
        self.wizard(5)
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .3)):
            self.cut_press(True)
        self.assertEqual(self.asked[0][0][0]["verified"], True)
        self.assertEqual((s.dispatches, s.state), (["3"] * 4, "Step 5 of 5"))
        self.assertIn("Step 5 of 5", self.said())

    def test_input_that_goes_on_past_the_limit_hands_the_request_over(self):
        s = self.s
        self.wizard(5)
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .3)), patch.object(turns, "HANDOVER", .5):
            s.request("Click Next until it says Step 5 of 5")
            self.first()
            for _ in range(4):
                self.assertEqual(self.touch("move"), 200)
                time.sleep(.2)
            self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertTrue(support.wait_for(lambda: "接下来交给你" in self.said()))
        self.assertEqual(s.provider.receipts[-1], {"skipped": "user_takeover"})
        self.assertEqual((self.asked, s.dispatches), ([], ["3"]))

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_dictated_insert_does_not_follow_focus_the_user_moved_while_she_waited(self):
        s = self.s
        focus = ["1"]

        def read(method, args, **kw):
            s.calls.append((method, args))
            if method == "desktop_act":
                s.dispatches.append(args["action"])
            return dict(mode="full", target=TARGET, snapshot_id=str(len(s.calls)), focused=focus[0],
                        elements=[control("1", "AXTextField", 10), control("2", "AXTextField", 60)],
                        tree="1 text field Title\n2 text field Note", user_inputs=0,
                        **({"action_id": "local"} if method == "desktop_act" else {}))
        s.client.call = read
        results = s.results()
        req = dict(mode="auto", session_id=s.session, draft_id="dictated")
        self.assertEqual(s.live.input(dict(req, phase="draft_begin"), None)[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor is not None))
        self.assertEqual(s.live.input(dict(req, phase="draft_ready"), None)[0], 200)
        self.assertEqual(s.live.input(dict(req, phase="text", text="输入「周三」", request_id="dictated"), None)[0], 200)
        turn = s.live._live.turn
        self.assertTrue(support.wait_for(lambda: turn.yields))
        focus[0] = "2"
        self.assertEqual(self.touch("click"), 200)
        self.picture()
        self.assertTrue(support.wait_for(lambda: results or self.asked))
        if self.asked:
            s.provider.emit(Command("insert", ("周三",), self.seq, turn.revision))
            s.provider.emit(provider.Say("", True, self.seq, turn.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, results), ([], ["target_changed"]))

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_dictated_insert_does_not_replace_a_selection_the_user_made_while_she_waited(self):
        s = self.s
        selection = [{}]

        def read(method, args, **kw):
            s.calls.append((method, args))
            if method == "desktop_act":
                s.dispatches.append(args["action"])
            return dict(mode="full", target=TARGET, snapshot_id=str(len(s.calls)), focused="1",
                        elements=[control("1", "AXTextField", 10)], tree="1 text field Title, Value: 周一周二",
                        user_inputs=0, **selection[0], **({"action_id": "local"} if method == "desktop_act" else {}))
        s.client.call = read
        results = s.results()
        req = dict(mode="auto", session_id=s.session, draft_id="dictated")
        self.assertEqual(s.live.input(dict(req, phase="draft_begin"), None)[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor is not None))
        self.assertEqual(s.live.input(dict(req, phase="draft_ready"), None)[0], 200)
        self.assertEqual(s.live.input(dict(req, phase="text", text="输入「周三」", request_id="dictated"), None)[0], 200)
        turn = s.live._live.turn
        self.assertTrue(support.wait_for(lambda: turn.yields))
        selection[0] = dict(selected_text="周二", selection_start=2, selection_length=2)
        self.assertEqual(self.touch("click"), 200)
        self.picture()
        self.assertTrue(support.wait_for(lambda: results or self.asked))
        if self.asked:
            s.provider.emit(Command("insert", ("周三",), self.seq, turn.revision))
            s.provider.emit(provider.Say("", True, self.seq, turn.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, results), ([], ["target_changed"]))

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_corrected_write_read_back_after_the_user_stepped_in_ends_the_turn(self):
        s = self.s
        note = [""]

        def read(method, args, **kw):
            s.calls.append((method, args))
            result = {}
            if method == "desktop_act":
                s.dispatches.append(args.get("element_id") or args["action"])
                note[0] += args.get("text", "")
                result = dict(action_id="local", verified=True, user_acted=len(s.dispatches) == 1)
            return dict(mode="full", target=TARGET, snapshot_id=str(len(s.calls)), focused="1",
                        elements=[control("1", "AXTextField", 10), control("2", "AXButton", 60)],
                        tree=f"1 text field Note, Value: {note[0]}\n2 button Save", user_inputs=0, **result)
        s.client.call = read
        results = s.results()
        s.request('Type "Wed\nThu" then click Save')
        s.emit("insert", "Wed\nThu")
        review = s.notice("review")
        grant = dict(session_id=s.session, phase="confirm", mode="act", token=review["token"], text="Fri\nSat")
        self.assertEqual(s.live.input(grant, None)[0], 200)
        self.assertTrue(support.wait_for(
            lambda: any(d["code"] == "yielding" for e, d in s.events if e == "live.notice")))
        self.picture()
        self.assertTrue(support.wait_for(lambda: results or self.asked))
        if self.asked:
            s.provider.emit(Command("click", ("Save",), self.seq, s.revision))
            s.provider.emit(provider.Say("", True, self.seq, s.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, note[0], self.asked, results), (["insert_text"], "Fri\nSat", [], ["corrected"]))

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_save_after_a_verified_edit_does_not_go_to_the_document_the_user_switched_to(self):
        s = self.s
        s.form()
        plain, document = s.client.call, ["Draft A"]

        def titled(method, args, **kw):
            view = plain(method, args, **kw)
            view["elements"].append(dict(control("0", "AXWindow", 0), actions=[]))
            view["tree"] = f"0 window {document[0]}\n" + view["tree"]
            return dict(view, focused="1")
        s.client.call = titled
        results = s.results()
        s.request('Fill Name with "Bob" and save')
        s.emit("fill", "Bob")
        self.assertTrue(support.wait_for(lambda: any(r.get("verified") for r in getattr(s.provider, "receipts", []))))
        document[0] = "Draft B"
        self.assertEqual(self.touch("click"), 200)
        self.picture()
        self.assertTrue(support.wait_for(lambda: self.asked))
        s.provider.emit(provider.Say("", True, self.seq, s.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, results), (["1"], ["target_changed"]))

    def test_an_until_whose_text_already_shows_presses_nothing(self):
        for goal in ("Click Next until it says Step 12 of 12", "一直点击Next到显示Step 12 of 12",
                     "Click Next until Step 12 of 12 appears", "NextをStep 12 of 12と表示されるまでクリック",
                     "「Step 12 of 12』と表示されるまで「Next」をクリック"):
            with self.subTest(goal=goal):
                self.setUp()
                s = self.s
                self.wizard(12)
                s.state = "Step 12 of 12"
                results = s.results()
                s.request(goal)
                s.emit("click", "Next")
                s.done()
                self.assertTrue(support.wait_for(lambda: results))
                self.assertEqual((s.dispatches, results), ([], ["already"]))

    def installer(self, changes):
        """A setup window titled Setup with one heading and Continue and Install; with changes each press shows the next
        page's heading in a new picture."""
        s = self.s
        heading = ["Welcome"]

        def read(method, args, **kw):
            s.calls.append((method, args))
            result = {}
            if method == "desktop_act":
                s.dispatches.append(args.get("element_id"))
                result = dict(action_id="local", verified=False)
                if changes:
                    heading[0] = {"1": "License", "2": "Installing"}[args["element_id"]]
                    self.picture()
            elements = [dict(control("0", "AXWindow", 0), actions=[]), dict(control("9", "AXHeading", 5), actions=[]),
                        control("1", "AXButton", 50), control("2", "AXButton", 100)]
            rows = ["0 window Setup", f"9 heading {heading[0]}", "1 button Continue", "2 button Install"]
            return dict(mode="full", target=TARGET, snapshot_id=str(len(s.calls)), elements=elements,
                        tree="\n".join(rows), user_inputs=0, **result)
        s.client.call = read

    def test_a_press_of_a_task_of_many_steps_that_changes_nothing_ends_it(self):
        s = self.s
        self.installer(False)
        results = s.results()
        self.routed("帮我把这个安装程序一路装完")
        s.emit("click", "Continue")
        s.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, self.resumed, results), (["1"], [], ["sent"]))
