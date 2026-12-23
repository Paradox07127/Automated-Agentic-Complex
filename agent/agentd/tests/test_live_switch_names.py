"""A switch named inside another switch's name, and a Japanese no-send limit written without a comma."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live.commands import Command
from live.desktop import Refused, check_intent, switch_wanted
from live.language import read_only


def pressed(label, state, goal, names):
    """Whether a click on the switch label, now at state, flips it."""
    try:
        return switch_wanted(label, state, goal, "AXSwitch", set(names)) != state
    except Refused:
        return False


class SwitchNames(unittest.TestCase):
    def test_a_name_inside_another_switchs_name_is_not_this_switch(self):
        # (short name, long name, goal, short flipped from, long flipped from): None flips neither way.
        cases = (
            ("Wi-Fi", "Wi-Fi Calling", "Enable Wi-Fi and leave Wi-Fi Calling alone", False, None),
            ("Wi-Fi", "Wi-Fi Calling", "Turn on Wi-Fi Calling", None, False),
            ("Wi-Fi", "Wi-Fi Calling", "Keep Wi-Fi on and turn off Wi-Fi Calling", False, True),
            ("Wi-Fi", "Wi-Fi Calling", "Turn on Wi-Fi Calling and keep Wi-Fi as is", None, False),
            ("Wi-Fi", "Wi-Fi Calling", "Wi-Fi Callingをオンにして、Wi-Fiは触らないで", None, False),
            ("Bluetooth", "Bluetooth Sharing", "Turn on Bluetooth and leave Bluetooth Sharing alone", False, None),
            ("Bluetooth", "Bluetooth Sharing", "Turn off Bluetooth Sharing", None, True),
            ("蓝牙", "蓝牙共享", "打开蓝牙共享", None, False),
            ("蓝牙", "蓝牙共享", "关闭蓝牙共享，蓝牙保持打开", False, True),
            ("蓝牙", "蓝牙共享", "打开蓝牙", False, None),
        )
        for short, long, goal, short_from, long_from in cases:
            for label, flips_from in ((short, short_from), (long, long_from)):
                for state in (True, False):
                    with self.subTest(goal=goal, label=label, state=state):
                        self.assertEqual(pressed(label, state, goal, (short, long)), state == flips_from)

    def test_three_switches_that_share_a_name(self):
        names = ("Wi-Fi", "Wi-Fi Calling", "Wi-Fi Calling Preferred")
        goal = "Turn on Wi-Fi Calling, leave Wi-Fi alone and leave Wi-Fi Calling Preferred alone"
        for label in names:
            for state in (True, False):
                with self.subTest(label=label, state=state):
                    self.assertEqual(pressed(label, state, goal, names), label == "Wi-Fi Calling" and not state)

    def test_a_switch_told_to_stay_in_other_words_or_in_a_list_is_not_flipped(self):
        # (switches on screen, goal, the switches left alone, the switch flipped and the state it is flipped from)
        cases = (
            (("蓝牙", "蓝牙共享", "蓝牙共享设置"), "把蓝牙打开并蓝牙共享保持不变并关闭蓝牙共享设置", ("蓝牙共享",), ("蓝牙", False)),
            (("蓝牙", "蓝牙共享", "蓝牙共享设置"), "蓝牙をオンにして、蓝牙共享には触らないで、蓝牙共享设置を無効にして", ("蓝牙共享",), ("蓝牙", False)),
            (("Bluetooth", "Wi-Fi", "AirDrop"), "Turn on Bluetooth and leave Wi-Fi and AirDrop alone", ("Wi-Fi", "AirDrop"), ("Bluetooth", False)),
            (("Bluetooth", "Wi-Fi"), "Turn on Bluetooth and don't touch Wi-Fi", ("Wi-Fi",), ("Bluetooth", False)),
            (("蓝牙", "无线网络"), "打开蓝牙，别碰无线网络", ("无线网络",), ("蓝牙", False)),
        )
        for names, goal, left, (flipped, flips_from) in cases:
            for label in left:
                for state in (True, False):
                    with self.subTest(goal=goal, label=label, state=state):
                        self.assertFalse(pressed(label, state, goal, names))
            with self.subTest(goal=goal, label=flipped):
                self.assertTrue(pressed(flipped, flips_from, goal, names))
                self.assertFalse(pressed(flipped, not flips_from, goal, names))


class NegatedSendWithoutComma(unittest.TestCase):
    def test_a_te_form_ends_the_clause_before_a_no_send_limit(self):
        for goal in ("名前を入力して送信しないで", "名前を入力して、送信しないで", "送信しないで名前を入力して",
                     "名前を入力してください送信しないで"):
            with self.subTest(goal=goal):
                check_intent(Command("insert", ("Bob",), 1, 1), goal)
                with self.assertRaises(Refused):
                    check_intent(Command("click", ("送信",), 1, 1), goal)
        self.assertFalse(read_only("名前を書き込んで送信しないで"))
        for goal in ("名前を入力して編集や送信しないで", "名前を入力して自動保存しないで", "名前を入力して編集と名前を付けて保存はしないで",
                     "名前を入力して編集とPDFにして保存はしないで"):
            with self.subTest(goal=goal):
                with self.assertRaises(Refused):
                    check_intent(Command("insert", ("Bob",), 1, 1), goal)

    def test_a_negation_the_limits_do_not_read_keeps_its_clause_joined(self):
        for goal, label in (("ファイルを閉じないで名前を入力して送信しないで", "閉じる"), ("メールを消さずに名前を入力して送信しないで", "削除"),
                            ("ファイルを閉じないで名前を入力して送信しないで", "送信")):
            with self.subTest(goal=goal, label=label):
                with self.assertRaises(Refused):
                    check_intent(Command("click", (label,), 1, 1), goal)


if __name__ == "__main__":
    unittest.main()
