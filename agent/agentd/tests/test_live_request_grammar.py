"""How the words of a request bound what she may do: saves, edits, prohibitions and counted presses."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live.desktop import Refused
from live.effects import Effects
from live.language import forbids_save, forbids_send, needs_save
from live.steps import form_route, page_advanced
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
    def test_a_value_with_an_escaped_quote_gets_no_form_route(self):
        self.assertEqual(form_route(r'Fill Name with "Ada \"Q\"", then click Apply. Check the page shows "Ready".'), ())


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
