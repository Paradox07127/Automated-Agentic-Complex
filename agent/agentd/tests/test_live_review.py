"""Which steps of live collaboration another model is asked about."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live.commands import Command
from live.desktop import Refused, View, described, resolve

BOUNDS = dict(x=0, y=0, width=800, height=600)
FRAME = dict(width=800, height=600, screens=[BOUNDS], views=[BOUNDS], focus=BOUNDS)
ROLES = {"AXButton": "button", "AXStaticText": "static text", "AXTextField": "text field", "AXSheet": "sheet",
         "AXWindow": "window", "AXGroup": "group", "AXImage": "image", "AXComboBox": "combo box",
         "AXSearchField": "search field", "AXTextArea": "text area", "AXSwitch": "switch", "AXCheckBox": "check box",
         "AXRadioButton": "radio button", "AXMenuItem": "menu item", "AXLink": "link", "AXRow": "row", "AXTab": "tab"}


def view(*items, **extra):
    """items: (depth, role, label, value[, bounds]); ids are their line numbers. A window fills BOUNDS;
    bounds None keeps the row out of elements; role "more" is the helper's line of left-out siblings."""
    elements, lines = [], []
    for i, (depth, role, label, value, *rest) in enumerate(items, 1):
        if role == "more":
            lines.append("\t" * depth + f"… {label} more")
            continue
        bounds = rest[0] if rest else BOUNDS if role == "AXWindow" else dict(x=20, y=30 * i, width=120, height=24)
        actions = ["AXPress"] if role in ("AXButton", "AXGroup", "AXSwitch", "AXCheckBox", "AXRadioButton") else []
        if bounds is not None:
            elements.append(dict(element_id=str(i), role=role, enabled=True, actions=actions, bounds=bounds))
        line = "\t" * depth + f"{i} {ROLES[role]}" + (f" {label}" if label else "") + (f", Value: {value}" if value else "")
        lines.append(line)
    return View(target=dict(pid=1, window_id=2, bounds=BOUNDS), elements=elements, tree="\n".join(lines), **extra)


def button(label, role="AXButton"):
    return view((0, "AXWindow", "App", ""), (1, role, label, ""))


def click(label, *point):
    return Command("click", (*point, label), 1, 1)


RETURN = Command("key", ("return",), 1, 1)


def key(name):
    return Command("key", (name,), 1, 1)


def asked(command, v):
    """Whether another model is asked what a command does."""
    action = resolve(command, FRAME, v)
    return not described(v, action.params, command.effect, action.title).harmless


class Review(unittest.TestCase):
    def test_a_point_is_judged_when_the_model_reads_another_thing_there_than_the_window_lists(self):
        def tabs(name):
            return view((0, "AXWindow", "Canvas", ""), (1, "AXTab", name, "", BOUNDS))
        self.assertEqual([asked(click(title, 400, 300), tabs("Settings")) for title in ("Settings", "Delete")], [False, True])
        self.assertTrue(asked(click("Settings", 400, 300), view((0, "AXWindow", "Canvas", ""))))

    def test_a_choice_in_a_form_does_not_send_the_form(self):
        form = view((0, "AXWindow", "App", ""), (1, "AXComboBox", "城市", ""), (1, "AXButton", "提交", ""))
        self.assertTrue(described(form, dict(action="set_value", element_id="2", text="上海")).harmless)

    def test_a_return_or_a_space_whose_focus_the_window_does_not_tell_is_not_sent(self):
        for command in (RETURN, key("space"), key("cmd+return")):
            with self.subTest(command.args), self.assertRaisesRegex(Refused, "focus_unknown"):
                asked(command, button("OK"))
        self.assertFalse(asked(key("down"), button("Send")))

    def test_a_switch_takes_the_state_the_model_gives_and_flips_without_one(self):
        def switch(role, state):
            return view((0, "AXWindow", "App", ""), (1, role, "Wi-Fi", state))
        for role, state, wanted, target in (("AXSwitch", "1", (True,), True), ("AXSwitch", "0", (True,), True),
                                            ("AXCheckBox", "1", (False,), False), ("AXCheckBox", "1", (), False),
                                            ("AXCheckBox", "0", (), True), ("AXRadioButton", "1", (), True)):
            with self.subTest(role=role, state=state, wanted=wanted):
                action = resolve(Command("click", ("Wi-Fi", *wanted), 1, 1), FRAME, switch(role, state))
                self.assertEqual((action.switch, action.already), (target, target == (state == "1")))


if __name__ == "__main__":
    unittest.main()
