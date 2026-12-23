"""Which resolved desktop steps ask the user to confirm: only those with heavy consequences."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live.desktop import Refused, check_intent, resolve

BOUNDS = dict(x=0, y=0, width=800, height=600)
FRAME = dict(width=800, height=600, bounds=BOUNDS)
ROLES = {"AXButton": "button", "AXStaticText": "static text", "AXTextField": "text field", "AXSheet": "sheet",
         "AXWindow": "window", "AXGroup": "group", "AXImage": "image", "AXComboBox": "combo box"}


def view(*items, **extra):
    """items: (depth, role, label, value[, bounds]); ids are their line numbers. A window fills BOUNDS;
    bounds None keeps the row out of elements; role "more" is the helper's line of left-out siblings."""
    elements, lines = [], []
    for i, (depth, role, label, value, *rest) in enumerate(items, 1):
        if role == "more":
            lines.append("\t" * depth + f"… {label} more")
            continue
        bounds = rest[0] if rest else BOUNDS if role == "AXWindow" else dict(x=20, y=30 * i, width=120, height=24)
        actions = ["AXPress"] if role in ("AXButton", "AXGroup") else []
        if bounds is not None:
            elements.append(dict(element_id=str(i), role=role, enabled=True, actions=actions, bounds=bounds))
        line = "\t" * depth + f"{i} {ROLES[role]}" + (f" {label}" if label else "") + (f", Value: {value}" if value else "")
        lines.append(line)
    return dict(target=dict(pid=1, window_id=2, bounds=BOUNDS), elements=elements, tree="\n".join(lines), **extra)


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
# (command, goal, view, review?)
CARD = [
    # A label that sends, pays, deletes, authorizes or ends something asks, even when the user named it.
    *[(click(label), f"click {label}", button(label), True) for label in (
        "发送", "Submit", "Place your order", "Delete", "D&elete", "删除(&D)", "Clear History", "Uninstall", "Authorise",
        "Resend", "Move to Recycle Bin", "Sign out", "支払う", "ゴミ箱に入れる", "恢复出厂设置",
        "Cancel Subscription", "取消订单", "解約", "Ｓｅｎｄ", "Save&Send")],
    *[(click(label), f"click {label}", button(label), False) for label in (
        "Cancel", "取消", "キャンセル", "Next", "下一步", "Save", "上書き保存", "Format", "Archive", "Sent Items", "已发送", "Payment Methods",
        "Recently Deleted", "还原")],
    # A label that says nothing is judged by its description and its caption.
    (click("→"), "click the arrow", view((0, "AXWindow", "App", ""), (1, "AXButton", "→, Description: Send message", "")), True),
    (click("→"), "click the arrow", view((0, "AXWindow", "App", ""), (1, "AXButton", "→", ""), (2, "AXStaticText", "", "Send", None)), True),
    # An acknowledgement asks beside a heavy goal or warning, or when rows are left out.
    (click("OK"), "click OK", sheet("Changes saved", "OK"), False),
    (click("OK"), "click OK, then delete the file", sheet("Changes saved", "OK"), True),
    (click("OK"), "click OK", sheet("3 items will be permanently deleted.", "OK"), True),
    (click("OK"), "click the button", sheet("Your card will be charged $49.", "OK"), True),
    (click("确定"), "点确定", sheet("确定要清空回收站吗？", "确定"), True),
    (click("はい(Y)"), "はいをクリック", sheet("このファイルを削除しますか？", "はい(Y)"), True),
    (click("はい(Y)"), "はいをクリック", sheet("変更を保存しますか？", "はい(Y)"), False),
    (click("OK"), "click OK", view((0, "AXWindow", "App", ""), (1, "AXSheet", "Delete Account", ""), (2, "AXButton", "OK", "")), True),
    (click("OK"), "click OK", view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""), (2, "AXStaticText", "", "Hi"),
                                   (2, "more", "3", ""), (2, "AXButton", "OK", "")), True),
    # A point asks when what lies under it is heavy, unnamed or unknown.
    (click("图标", 400, 300), "click the icon", canvas("AXGroup", "Delete"), True),
    (click("Delete", 400, 300), "click the icon", canvas("AXStaticText", "Settings"), True),
    (click("Settings", 400, 300), "click the icon", canvas("AXStaticText", "Settings"), False),
    (click("Settings", 400, 300), "click the icon", canvas("AXImage", ""), True),
    (click("Settings", 400, 300), "click the icon", view((0, "AXWindow", "Canvas", "")), True),
    (click("Settings", 400, 300), "click the icon", dict(canvas("AXStaticText", "Settings"), truncated=True), True),
    # A drag asks by its goal or its drop target, and when either end is unknown.
    (drag(110, 100, 400, 300), "把这个文件拖到右边的文件夹", FILES, False),
    (drag(110, 100, 400, 300), "把它拖进废纸篓删除", FILES, True),
    (drag(300, 100, 400, 300), "drag it there", FILES, True),
    (drag(100, 100, 400, 300), "drag it there", canvas("AXButton", "Trash"), True),
    # Text that may submit, and Return, ask; plain text and a save do not.
    *[(insert(f"hi{end}"), "输入 hi", field(), True) for end in ("\n", "\r", "\x03", "\u2028")],
    (insert("hi"), "输入 hi", field(), False),
    (Command("key", ("return",), 1, 1), "按回车", button("OK"), True),
    (Command("key", (SHORTCUT_MODIFIER + "+s",), 1, 1), "保存", button("OK"), False),
]


class Review(unittest.TestCase):
    def test_what_gets_a_card(self):
        for command, goal, v, expected in CARD:
            with self.subTest(op=command.op, args=command.args, goal=goal):
                self.assertEqual(resolve(command, FRAME, v, goal).review, expected)

    def test_a_clicked_name_is_never_a_longer_label_that_starts_with_it(self):
        for goal, label in (("Click Cancel", "Cancel Meeting"), ('Click "Cancel"', "Cancel Meeting"), ("点取消", "取消订阅"),
                            ("キャンセルをクリックして", "キャンセル会議"), ("Click Save", "Save Changes"), ("Click Cancel", "Save"),
                            ("点取消", "Cancel Subscription"), ("点Delete按钮", "Delete (All)")):
            with self.subTest(goal=goal, label=label), self.assertRaises(Refused):
                resolve(click(label), FRAME, button(label), goal)
        for goal, label in (("Click Cancel", "Cancel"), ("点取消", "Cancel"), ("点Cancel按钮", "Cancel"), ("Click Print", "Print…"),
                            ("点确定", "确定(Y)")):
            with self.subTest(goal=goal, label=label):
                self.assertEqual(resolve(click(label), FRAME, button(label), goal).params["action"], "press")

    def test_do_not_send_bars_a_combo_box_which_confirms_itself_once_set(self):
        for role, refused in (("AXComboBox", True), ("AXTextField", False)):
            page = view((0, "AXWindow", "Mail", ""), (1, role, "Notes", ""))
            command = Command("fill", ("abc",), 1, 1)
            with self.subTest(role=role):
                try:
                    resolve(command, FRAME, page, "在 Notes 填入“abc”，不要发送")
                    self.assertFalse(refused)
                except Refused as error:
                    self.assertEqual((error.code, refused), ("read_only", True))
                resolve(command, FRAME, page, "在 Notes 填入“abc”")

    def test_what_the_user_forbade_is_refused(self):
        for goal, label, v in (("点保存草稿，不要发送", "发送", button("发送")), ("click the button, don't send", "Save&Send", button("Save&Send")),
                               ("click Resend without sending", "Resend", button("Resend")),
                               ("click the arrow, don't send", "→, Description: Send message", button("→, Description: Send message")),
                               ("名前を入力して送信しないで", "送信", button("送信")),
                               ("Click OK, do not submit", "OK", sheet("Submit the form?", "OK"))):
            with self.subTest(goal=goal, label=label), self.assertRaises(Refused) as caught:
                resolve(click(label.split(",")[0]), FRAME, v, goal)
            self.assertEqual(caught.exception.code, "read_only")
        with self.assertRaises(Refused):
            check_intent(click("S&end"), "click Save, don't send")
        # A limit written without a comma bars only the sending, a list that ends in it bars every item.
        check_intent(insert("Bob"), "名前を入力して送信しないで")
        with self.assertRaises(Refused):
            check_intent(insert("Bob"), "名前を入力して編集や送信しないで")


if __name__ == "__main__":
    unittest.main()
