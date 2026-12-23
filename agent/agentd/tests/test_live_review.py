"""What of a desktop step cannot be taken back: only that asks the user, unless their words asked for it."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live.desktop import View, resolve

BOUNDS = dict(x=0, y=0, width=800, height=600)
FRAME = dict(width=800, height=600, screens=[BOUNDS], views=[BOUNDS], focus=BOUNDS)
ROLES = {"AXButton": "button", "AXStaticText": "static text", "AXTextField": "text field", "AXSheet": "sheet",
         "AXWindow": "window", "AXGroup": "group", "AXImage": "image", "AXComboBox": "combo box",
         "AXSearchField": "search field", "AXTextArea": "text area", "AXSwitch": "switch", "AXCheckBox": "check box",
         "AXRadioButton": "radio button"}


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


def box(x, y, width=60, height=40):
    return dict(x=x, y=y, width=width, height=height)


def button(label):
    return view((0, "AXWindow", "App", ""), (1, "AXButton", label, ""))


def sheet(text, label):
    return view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""), (2, "AXStaticText", "", text),
                (2, "AXButton", label, ""))


def drag(*points):
    return Command("drag", points, 1, 1)


def insert(text):
    return Command("insert", (text,), 1, 1)


def field():
    return view((0, "AXWindow", "Chat", ""), (1, "AXTextField", "Message", ""), focused="2")


def canvas(role, label):
    """A window whose only control at (400, 300) is not a button."""
    return view((0, "AXWindow", "Canvas", ""), (1, role, label, "", box(380, 280)))


def click(label, *point):
    return Command("click", (*point, label), 1, 1)


FILES = view((0, "AXWindow", "Finder", ""), (1, "AXImage", "Report.pdf", "", box(80, 80)), (1, "AXImage", "Projects", "", box(380, 280)))
RETURN = Command("key", ("return",), 1, 1)


def key(name):
    return Command("key", (name,), 1, 1)


# (command, view, what of it cannot be taken back)
KINDS = [
    *[(click(label), button(label), "send") for label in ("发送", "Submit", "Resend", "Ｓｅｎｄ", "送信", "发布", "Post")],
    *[(click(label), button(label), "pay") for label in ("Place your order", "支払う", "立即购买", "确认付款", "Subscribe", "Order", "立即订购",
                                                     "Pay $1,249.00 to Northwind Traders International Holdings with Visa 4242")],
    *[(click(label), button(label), "delete") for label in (
        "Delete", "D&elete", "删除(&D)", "Uninstall", "Move to Recycle Bin", "ゴミ箱に入れる", "恢复出厂设置", "Don't Save", "不保存",
        "Cancel Subscription", "取消订单", "解約", "Remove", "Empty")],
    *[(click(label), button(label), "allow") for label in ("Authorise", "允许", "Allow")],
    *[(click(label), button(label), "") for label in (
        "Cancel", "取消", "キャンセル", "Next", "下一步", "Format", "Archive", "Sent Items", "已发送", "Payment Methods", "支付方式",
        "Recently Deleted", "还原", "Share", "Sign out", "Clear", "Don't Allow", "不允许", "Send to Back", "Remove bold",
        "Order history", "Empty state", "Checkout", "去结算")],
    # A button named only by its description or its caption.
    (click("→"), view((0, "AXWindow", "App", ""), (1, "AXButton", "→, Description: Send message", "")), "send"),
    (click("→"), view((0, "AXWindow", "App", ""), (1, "AXButton", "→", ""), (2, "AXStaticText", "", "Send", None)), "send"),
    # An acknowledgement does what its dialog, or a question of its window, says.
    (click("OK"), sheet("Changes saved", "OK"), ""),
    (click("OK"), sheet("Your message was sent.", "OK"), ""),
    (click("OK"), sheet("3 items will be permanently deleted.", "OK"), "delete"),
    (click("OK"), sheet("Your card will be charged $49.", "OK"), "pay"),
    (click("Replace"), sheet("“a.pdf” already exists. Do you want to replace it?", "Replace"), "delete"),
    (click("确定"), sheet("确定要清空回收站吗？", "确定"), "delete"),
    (click("はい(Y)"), sheet("このファイルを削除しますか？", "はい(Y)"), "delete"),
    (click("はい(Y)"), sheet("変更を保存しますか？", "はい(Y)"), "save"),
    (click("OK"), sheet("変更を保存しました。", "OK"), ""),
    (click("好"), sheet("已保存到文稿", "好"), ""),
    (click("OK"), view((0, "AXWindow", "App", ""), (1, "AXSheet", "Delete Account", ""), (2, "AXButton", "OK", "")), "delete"),
    (click("OK"), view((0, "AXWindow", "Mail", ""), (1, "AXStaticText", "", "Delete this message?"), (1, "AXButton", "OK", "")), "delete"),
    (click("Continue"), view((0, "AXWindow", "Blog", ""), (1, "AXStaticText", "", "Posted by Ann. Delete old posts in Settings."),
                             (1, "AXButton", "Continue", "")), ""),
    # A point does what lies under it, or what the model says is there.
    (click("图标", 400, 300), canvas("AXGroup", "Delete"), "delete"),
    (click("Delete", 400, 300), canvas("AXStaticText", "Settings"), "delete"),
    (click("Settings", 400, 300), canvas("AXStaticText", "Settings"), ""),
    (click("Settings", 400, 300), view((0, "AXWindow", "Canvas", "")), ""),
    (click("option", 400, 300), view((0, "AXWindow", "Canvas", ""), (1, "AXStaticText", "", "Delete account", box(380, 280))), "delete"),
    (click("mail", 400, 300), view((0, "AXWindow", "Mail", ""), (1, "AXStaticText", "", "Send me the report by Friday please", box(380, 280))), ""),
    (click("图标", 400, 300), view((0, "AXWindow", "Canvas", ""), (1, "AXGroup", "Delete", "", box(380, 280)),
                                 (2, "AXImage", "", "", box(380, 280))), "delete"),
    (Command("right", (400, 300, "Delete"), 1, 1), canvas("AXGroup", "Delete"), ""),
    (drag(110, 100, 400, 300), FILES, ""),
    (drag(100, 100, 400, 300), canvas("AXButton", "Trash"), "delete"),
    (drag(100, 100, 400, 300), view((0, "AXWindow", "Desk", ""), (1, "AXGroup", "Trash", "", box(370, 270, 80, 60)),
                                    (2, "AXImage", "", "", box(380, 280))), "delete"),
    (drag(100, 100, 400, 300), view((0, "AXWindow", "Notes", ""), (1, "AXTextArea", "Body", "take out the trash", box(380, 280))), ""),
    # Return sends a message or a form, and does what a dialog says. No other key does anything final in a field.
    (RETURN, field(), "send"),
    (RETURN, view((0, "AXWindow", "Shop", ""), (1, "AXTextField", "Name", ""), (1, "AXButton", "Buy now", ""), focused="2"), "pay"),
    (RETURN, view((0, "AXWindow", "Shop", ""), (1, "AXSearchField", "", ""), (1, "AXButton", "Buy now", ""), focused="2"), ""),
    *[(RETURN, view((0, "AXWindow", "Shop", ""), (1, "AXTextField", label, ""), (1, "AXButton", submit, ""), focused="2"), kind)
      for label, submit, kind in (
          ("Email address", "Place order", "pay"), ("收货地址", "立即支付", "pay"), ("How did you find us?", "Place order", "pay"),
          ("Research topic", "Submit", "send"), ("Address and search bar", "Buy now", ""), ("搜索商品", "立即购买", ""),
          ("Name", "Pay $1,249.00 to Northwind Traders International Holdings with Visa 4242", "pay"))],
    (RETURN, view((0, "AXWindow", "Notes", ""), (1, "AXTextArea", "Body", "x"), focused="2"), ""),
    (RETURN, sheet("Delete 3 files?", "OK"), "delete"),
    (RETURN, view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""), (2, "AXTextField", "Note", ""), (2, "AXButton", "", ""),
                  (3, "AXStaticText", "", "Send", None), focused="3"), "send"),
    (RETURN, View(sheet("Delete 3 files?", "OK"), focused="1"), "delete"),
    (RETURN, view((0, "AXWindow", "Repo", ""), (1, "AXStaticText", "", "Permanently delete this repository?"), (1, "AXTextField", "Name", ""),
                  (1, "AXButton", "Delete this repository", ""), focused="3"), "delete"),
    (RETURN, view((0, "AXWindow", "Notes", ""), (1, "AXTextArea", "Body", "How do I delete a file?"), focused="2"), ""),
    (RETURN, view((0, "AXWindow", "App", ""), (1, "AXTextField", "Note", ""), (1, "AXButton", "→", ""),
                  (2, "AXStaticText", "", "Send", None), focused="2"), "send"),
    *[(key(name), view((0, "AXWindow", "App", ""), (1, "AXGroup", "Delete", ""), focused="2"), "delete") for name in ("return", "space")],
    (RETURN, view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""), (2, "AXStaticText", "", "Save the changes?"),
                  (2, "AXButton", "Save", ""), (2, "AXButton", "Don't Save", "")), "save"),
    (RETURN, view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""), (2, "AXStaticText", "", "Name"), (2, "AXButton", "Save", "")), "save"),
    *[(key(name), field(), "") for name in ("tab", "down", "pagedown", "escape", "backspace", SHORTCUT_MODIFIER + "+z",
                                            SHORTCUT_MODIFIER + "+c")],
    (key("backspace"), FILES, "delete"),
    (insert("hi\nthere"), field(), ""),
]


class Review(unittest.TestCase):
    def test_what_cannot_be_taken_back(self):
        for command, v, expected in KINDS:
            with self.subTest(op=command.op, args=command.args, tree=v["tree"]):
                self.assertEqual(resolve(command, FRAME, v).kinds, frozenset(filter(None, [expected])))

    def test_a_save_is_known_as_one_for_who_said_not_to_save(self):
        for command, v in ((click("Save"), button("Save")), (click("保存"), button("保存")), (key(SHORTCUT_MODIFIER + "+s"), button("OK"))):
            self.assertEqual(resolve(command, FRAME, v).kinds, {"save"})
        self.assertIn("save", resolve(click("Save&Send"), FRAME, button("Save&Send")).kinds)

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
