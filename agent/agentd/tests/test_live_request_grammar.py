"""How the words of a request bound what she may do: saves, edits, prohibitions and counted presses."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live.desktop import Refused
from live.effects import Effects
from live.language import forbids_action, forbids_save, forbids_send, needs_edit, needs_save, read_only
from live.steps import ClickSteps, form_route, page_advanced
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


VERIFIED = dict(sent=True, verified=True)
SENT = dict(sent=True, verified=False)


class SaveWords(unittest.TestCase):
    def test_a_dictated_save_is_text_to_type_not_a_save(self):
        self.assertFalse(needs_save("type the word save"))
        self.assertFalse(Effects("type the word save").save)
        self.assertTrue(needs_save("type hello and save"))

    def test_a_change_update_enter_or_set_is_an_edit_to_save(self):
        goal = 'change the selected text to "Ada" and save'
        self.assertTrue(needs_edit(goal))
        self.assertTrue(Effects(goal).save)
        self.assertFalse(needs_edit("open the settings"))

    def test_a_ban_on_sending_and_submitting_does_not_ban_a_requested_save(self):
        goal = "Fill in the form and save, do not send or submit"
        self.assertFalse(forbids_save(goal))
        self.assertTrue(needs_save(goal))
        self.assertTrue(forbids_send(goal))
        self.assertTrue(forbids_save("不要发送或保存"))


class ActWords(unittest.TestCase):
    def test_then_stop_ends_a_click_request_instead_of_forbidding_it(self):
        for goal in ("Click Next, then stop", "点击下一步，然后停下"):
            self.assertFalse(read_only(goal), goal)
        self.assertTrue(read_only("停下"))

    def test_only_needing_a_click_is_a_click_request(self):
        for goal in ("你只需要帮我点一下确定", "只需点保存就行"):
            self.assertFalse(read_only(goal), goal)
            self.assertFalse(forbids_action(goal), goal)
        for goal in ("不用你点，我自己来", "不用了"):
            self.assertTrue(read_only(goal), goal)
            self.assertTrue(forbids_action(goal), goal)


class Saves(unittest.TestCase):
    def test_a_save_button_waits_for_the_edit_and_counts_as_the_save(self):
        effects = Effects('type "A" and click Save')
        with self.assertRaises(Refused) as refused:
            before(effects, click("Save"))
        self.assertEqual(refused.exception.code, "missing_steps")
        effects.applied(insert("A"), VERIFIED)
        effects.applied(click("Save"), SENT)
        self.assertIsNone(effects.final_save(1, 1))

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
    def test_a_value_with_an_escaped_quote_gets_no_form_route(self):
        self.assertEqual(form_route(r'Fill Name with "Ada \"Q\"", then click Apply. Check the page shows "Ready".'), ())

    def test_a_quoted_button_label_holding_and_stays_whole(self):
        self.assertEqual(ClickSteps('Fill Name with "Bob" and click "Save and Close"').requested, ("saveandclose",))
        form = ClickSteps('Fill Name with "Bob", then click "Save and Close". Check the page shows "Ready".').form
        self.assertEqual(form[-1], ("click", "saveandclose"))

    def test_an_until_names_its_text_without_the_sentence_end(self):
        for goal, text in (("Click Next until it says Done.", "Done"), ('Click Next until it says "Done".', "Done"),
                           ("「完了」と表示されるまで次へを押して", "完了")):
            self.assertEqual(ClickSteps(goal).until, text, goal)

    def test_counts_from_once_to_twenty_one(self):
        self.assertEqual(ClickSteps("点击下一页十一次").requested, ("下一页",) * 11)
        self.assertEqual(ClickSteps("点击下一页二十一次").requested, ("下一页",) * 21)
        self.assertEqual(ClickSteps("Click Next once, then click Finish").requested, ("next", "finish"))

    def test_a_label_left_ending_in_a_count_names_no_button(self):
        self.assertEqual(ClickSteps("Click Next 100 times, then click Finish").requested, ("finish",))

    def test_press_down_keeps_the_next_of_next_step(self):
        for goal, label in (("按下一步", "下一步"), ("按下下一步", "下一步"), ("按下一页", "下一页")):
            self.assertEqual(ClickSteps(goal).requested, (label,), goal)

    def test_then_stop_after_a_count_keeps_the_count(self):
        self.assertEqual(ClickSteps("Click Next twice then stop").requested, ("next", "next"))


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
