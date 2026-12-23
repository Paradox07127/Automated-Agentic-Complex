"""Which resolved desktop steps ask the user to confirm: only those with heavy consequences."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live import desktop, editor
from live.desktop import Refused, check_intent, permits, resolve, same_review

BOUNDS = dict(x=0, y=0, width=800, height=600)
FRAME = dict(width=800, height=600, bounds=BOUNDS)
ROLES = {"AXButton": "button", "AXStaticText": "static text", "AXTextField": "text field", "AXTextArea": "text area",
         "AXComboBox": "combo box", "AXSheet": "sheet", "AXWindow": "window", "AXSwitch": "switch", "AXGroup": "group",
         "AXImage": "image", "AXHeading": "heading", "AXWebArea": "web area", "AXDialog": "dialog", "AXList": "list",
         "AXRow": "row", "AXToolbar": "toolbar", "AXScrollArea": "scroll area", "AXCheckBox": "check box",
         "AXTabGroup": "tab group", "AXMenu": "menu", "AXMenuBar": "menu bar", "AXUnknown": "unknown", "AXSlider": "slider",
         "AXTab": "tab", "AXLink": "link", "AXMenuItem": "menu item", "AXRadioButton": "radio button",
         "AXSearchField": "search field", "AXPopUpButton": "pop up button", "AXMenuButton": "menu button",
         "AXDisclosureTriangle": "disclosure triangle"}
PRESSABLE = ("AXButton", "AXSwitch", "AXGroup")


def view(*items, **extra):
    """items: (depth, role, label, value[, bounds[, actions]]); ids are their line numbers. A window fills BOUNDS;
    bounds None keeps the row out of elements; role "more" is the helper's line of left-out siblings."""
    elements, lines = [], []
    for i, (depth, role, label, value, *rest) in enumerate(items, 1):
        if role == "more":
            lines.append("\t" * depth + f"… {label} more")
            continue
        bounds = rest[0] if rest else BOUNDS if role == "AXWindow" else dict(x=20, y=30 * i, width=120, height=24)
        actions = rest[1] if len(rest) > 1 else ["AXPress"] if role in PRESSABLE else []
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


def canvas(role, label, value="", *rest):
    """A window whose only control at (400, 300) is not a button."""
    return view((0, "AXWindow", "Canvas", ""), (1, role, label, value, box(380, 280), *rest))


def click(label, *point):
    return Command("click", (*point, label), 1, 1)


def press(label, expected, goal=None):
    """A row: a click on the only button of a window."""
    return click(label), goal or f"click {label}", button(label), expected


def mail(*rows):
    """A mail window whose list leaves 40 rows out, beside `rows`."""
    return view((0, "AXWindow", "Mail", ""), (1, "AXList", "Messages", "", box(0, 0, 200, 600)),
                (2, "AXRow", "Inbox item", "", box(0, 0, 200, 30)), (2, "more", "40", ""), *rows)


def prefs(*outside):
    """A Windows-style Preferences dialog with Done, beside `outside` rows of the window."""
    return view((0, "AXWindow", "Files", ""), *outside, (1, "AXDialog", "Preferences", "", box(200, 100, 400, 300)),
                (2, "AXStaticText", "", "Theme saved", box(220, 140, 200, 24)),
                (2, "AXButton", "Done", "", box(500, 340, 80, 30)))


TOOLBAR = ((1, "AXToolbar", "", "", box(0, 0, 800, 40)), (2, "AXButton", "Delete", "", box(10, 5, 60, 30)))
SIDEBAR = ((1, "AXList", "Folders", "", box(0, 40, 180, 560)), (2, "AXRow", "Inbox", "", box(0, 40, 180, 30)),
           (2, "more", "15", ""))


class Review(unittest.TestCase):
    def test_a_risky_label_is_reviewed_even_when_the_user_named_it(self):
        for label in ("发送", "Submit", "删除", "Pay", "授权", "Uninstall", "Send now", "立即支付"):
            v = view((0, "AXWindow", "App", ""), (1, "AXButton", label, ""))
            for goal in (f"点击{label}", f"click {label}", "帮我继续这个流程", "continue this flow"):
                self.assertTrue(resolve(click(label), FRAME, v, goal).review, (label, goal))

    def test_a_clicked_name_is_never_a_longer_label_that_starts_with_it(self):
        for goal, label in (("Click Cancel", "Cancel Meeting"), ("Press the Cancel button", "Cancel subscription"),
                            ('Click "Cancel"', "Cancel Meeting"), ("Click Send", "Send Now"), ("点取消", "取消会议"),
                            ("点击取消", "取消订阅"), ("キャンセルをクリックして", "キャンセル会議"),
                            ("はいをクリック", "はい、お願いします"), ("Click Save", "Save Changes")):
            with self.subTest(goal=goal, label=label):
                v = view((0, "AXWindow", "App", ""), (1, "AXButton", label, ""))
                with self.assertRaises(Refused) as refused:
                    resolve(click(label), FRAME, v, goal)
                self.assertEqual(refused.exception.code, "not_found")
        # A Cancel or Stop clicked by name grants no control the request does not name, by title or by point.
        for goal, label in (("Click Cancel", "Save"), ("Click the Stop button", "OK"), ("点击取消", "确定"),
                            ("キャンセルをクリックして", "はい"), ("Click Cancel and save", "Save"),
                            ("Press the Cancel button, then stop", "Stop")):
            with self.subTest(goal=goal, label=label):
                with self.assertRaises(Refused) as refused:
                    resolve(click(label), FRAME, view((0, "AXWindow", "App", ""), (1, "AXButton", label, "")), goal)
                self.assertEqual(refused.exception.code, "not_found")
        with self.assertRaises(Refused) as refused:
            resolve(click("Cancel", 400, 300), FRAME, canvas("AXStaticText", "", "Save"), "Click Cancel")
        self.assertEqual(refused.exception.code, "not_found")
        self.assertEqual(resolve(click("Cancel", 400, 300), FRAME, canvas("AXStaticText", "", "Cancel"), "Click Cancel")
                         .params["action"], "click")
        # The name itself, the whole longer name, and a label that only adds marks are pressed as before.
        for goal, label, labels in (("Click Cancel", "Cancel", ("Cancel", "Cancel Meeting")),
                                    ("Click Cancel Meeting", "Cancel Meeting", ("Cancel Meeting",)),
                                    ("点取消", "取消", ("取消", "取消会议")), ("Click Print", "Print…", ("Print…",)),
                                    ("Click Cancelled orders", "Cancelled orders", ("Cancelled orders",)),
                                    ("点确定", "确定(Y)", ("确定(Y)",)), ("承諾をクリック", "承諾する", ("承諾する",)),
                                    ("Click Cancel, then click OK", "OK", ("OK",)), ("Click Stop", "Stop…", ("Stop…",))):
            with self.subTest(goal=goal, label=label):
                v = view((0, "AXWindow", "App", ""), *((1, "AXButton", name, "") for name in labels))
                self.assertEqual(resolve(click(label), FRAME, v, goal).params["action"], "press")

    def test_cancel_and_stop_answer_their_name_in_another_language_only_as_the_whole_name(self):
        for goal, label in (("点取消", "Cancel"), ("点击取消按钮", "Cancel"), ("Click Cancel", "取消"), ("キャンセルを押して", "Cancel"),
                            ("点停止", "Stop"), ("Click Stop", "ストップ"), ("点「取消」", "キャンセル"), ("Click the Cancel button", "取消(C)")):
            with self.subTest(goal=goal, label=label):
                self.assertEqual(resolve(click(label), FRAME, button(label), goal).params["action"], "press")
        for goal, label in (("点取消", "Cancel Subscription"), ("点取消", "取消订阅"), ("点取消会议", "Cancel"), ("点取消吧", "Cancel"),
                            ("Click Cancel Meeting", "取消"), ("Click Stop Sharing", "停止"), ("点停止", "Cancel"),
                            ("Click Stop", "止める"), ("点取消", "Save")):
            with self.subTest(goal=goal, label=label):
                with self.assertRaises(Refused):
                    resolve(click(label), FRAME, button(label), goal)

    def test_an_ascii_name_before_cjk_text_ends_at_the_last_ascii_letter(self):
        self.assertEqual(resolve(click("Cancel"), FRAME, button("Cancel"), "点Cancel按钮").params["action"], "press")
        self.assertEqual(resolve(click("Delete"), FRAME, button("Delete"), "点Delete按钮").params["action"], "press")
        for goal, label in (("点Delete按钮", "Delete (All)"), ("点Cancel按钮", "Cancel Subscription")):
            with self.subTest(goal=goal, label=label), self.assertRaises(Refused):
                resolve(click(label), FRAME, button(label), goal)

    def test_an_acknowledgement_is_reviewed_only_in_a_risky_context(self):
        plain = view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""), (2, "AXStaticText", "", "Changes saved"),
                     (2, "AXButton", "OK", ""), (2, "AXButton", "确定", ""), (2, "AXButton", "继续", ""))
        for label in ("OK", "确定", "继续"):
            self.assertTrue(resolve(click(label), FRAME, plain, f"点{label}，然后删除这个文件").review, label)
            self.assertFalse(resolve(click(label), FRAME, plain, f"点{label}").review, label)
        warned = view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""),
                      (2, "AXStaticText", "", "This will permanently delete 3 items."), (2, "AXButton", "OK", ""))
        self.assertTrue(resolve(click("OK"), FRAME, warned, "click OK").review)

    def test_editor_refusals_still_raise(self):
        area = view((0, "AXWindow", "Doc", ""), (1, "AXTextArea", "正文", "已有内容"))
        with self.assertRaises(Refused) as caught:
            resolve(Command("fill", ("新内容",), 1, 1), FRAME, area, "把正文改成新内容")
        self.assertEqual(caught.exception.code, "focus")
        code = dict(view((0, "AXWindow", "Code", ""), (1, "AXTextArea", "editor", ""), focused="2"),
                    target=dict(bundle_id="com.microsoft.vscode", bounds=BOUNDS))
        with self.assertRaises(Refused) as caught:
            resolve(Command("insert", ("f(x)",), 1, 1), FRAME, code, "输入 f(x)")
        self.assertEqual(caught.exception.code, "manual")
        with self.assertRaises(Refused) as caught:
            resolve(Command("fill", ("f(x)",), 1, 1), FRAME, code, "输入 f(x)")
        self.assertEqual(caught.exception.code, "manual")

    def test_an_unresolved_pixel_click_is_judged_by_the_model_label_and_what_lies_under_the_point(self):
        quiet = canvas("AXStaticText", "Settings")
        self.assertTrue(resolve(click("Delete", 400, 300), FRAME, quiet, "click the icon").review)
        self.assertFalse(resolve(click("Settings", 400, 300), FRAME, quiet, "click the icon").review)
        for role in ("AXGroup", "AXImage", "AXStaticText"):
            for label in ("Delete", "发送", "削除"):
                self.assertTrue(resolve(click("图标", 400, 300), FRAME, canvas(role, label), "click the icon").review,
                                (role, label))
        self.assertTrue(resolve(click("图标", 400, 300), FRAME, canvas("AXStaticText", "", "Pay now"),
                                "click the icon").review)

    def test_an_unresolved_pixel_click_on_an_unknown_target_is_reviewed(self):
        bare = view((0, "AXWindow", "Canvas", ""))
        self.assertTrue(resolve(click("Settings", 400, 300), FRAME, bare, "click the icon").review)
        blank = canvas("AXImage", "")
        self.assertTrue(resolve(click("Settings", 400, 300), FRAME, blank, "click the icon").review)
        # A labelled group around an unlabelled image does not name the image.
        nested = view((0, "AXWindow", "Canvas", ""), (1, "AXGroup", "Toolbar", "", box(300, 250, 300, 200)),
                      (2, "AXImage", "", "", box(380, 280)))
        self.assertTrue(resolve(click("图标", 400, 300), FRAME, nested, "click the icon").review)
        cut = dict(canvas("AXStaticText", "Settings"), truncated=True)
        self.assertTrue(resolve(click("Settings", 400, 300), FRAME, cut, "click the icon").review)

    def test_a_drag_is_reviewed_by_its_goal_or_its_drop_target(self):
        v = view((0, "AXWindow", "Finder", ""), (1, "AXImage", "Projects", "", box(480, 380)))
        self.assertTrue(resolve(drag(100, 100, 500, 400), FRAME, v, "把它拖进废纸篓删除").review)
        # No control holds the start point.
        self.assertTrue(resolve(drag(100, 100, 500, 400), FRAME, v, "把这个文件拖到右边的文件夹").review)
        source = view((0, "AXWindow", "Finder", ""), (1, "AXImage", "Report.pdf", "", box(80, 80)),
                      (1, "AXImage", "Projects", "", box(480, 380)))
        self.assertFalse(resolve(drag(100, 100, 500, 400), FRAME, source, "把这个文件拖到右边的文件夹").review)


class AccessKeys(unittest.TestCase):
    """agy#3: a Windows access key inside a word is not a different word."""

    def test_a_keyed_heavy_label_is_reviewed_and_refused_like_the_plain_word(self):
        for label in ("D&elete", "S&end", "Sub&mit", "P&ay", "C&lear", "Un&install", "删除(&D)"):
            self.assertTrue(resolve(click(label), FRAME, button(label), f"click {label}").review, label)
        with self.assertRaises(Refused) as caught:
            resolve(click("S&end"), FRAME, button("S&end"), "click S&end, don't send")
        self.assertEqual(caught.exception.code, "read_only")
        with self.assertRaises(Refused) as caught:
            check_intent(click("S&end"), "click Save, don't send")
        self.assertEqual(caught.exception.code, "read_only")


class DialogText(unittest.TestCase):
    def test_an_incomplete_dialog_reviews_an_acknowledgement(self):
        cut = view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""), (2, "AXStaticText", "", "Heads up"),
                   (2, "more", "4", ""), (2, "AXButton", "OK", ""), (2, "AXButton", "Open", ""))
        self.assertTrue(resolve(click("OK"), FRAME, cut, "click OK").review)
        # Any step in a view with rows left out asks.
        self.assertTrue(resolve(click("Open"), FRAME, cut, "click Open").review)
        for label in ("OK", "Open"):
            whole = dict(sheet("Heads up", label), truncated=True)
            self.assertFalse(desktop.light(whole, desktop.family(whole), list(desktop.controls(whole))[-1], f"click {label}",
                                           press=True), label)
            self.assertFalse(resolve(click(label), FRAME, sheet("Heads up", label), f"click {label}").review, label)


class Inserts(unittest.TestCase):
    def test_an_insert_with_a_line_break_is_reviewed_like_return(self):
        """agy#10: every character a text field may take as Return."""
        for text in ("hello\n", "hello\r", "a\r\nb", "hello\x03", "a\x0bb", "a\x0cb", "a\x85b", "a\u2028b", "a\u2029b"):
            self.assertTrue(resolve(insert(text), FRAME, field(), "输入 hello").review, repr(text))
        self.assertFalse(resolve(insert("hello"), FRAME, field(), "输入 hello").review)


# (command, goal, view, review?) — the whole rule in one table.
CARD = [
    # A heavy label: send, submit, pay, buy, delete, clear, uninstall, authorize, in any language.
    (click("发送"), "点击发送", button("发送"), True),
    (click("Submit"), "click Submit", button("Submit"), True),
    (click("Place your order"), "continue", button("Place your order"), True),
    (click("Check out"), "继续", button("Check out"), True),
    (click("Delete"), "click Delete", button("Delete"), True),
    (click("Clear History"), "click Clear History", button("Clear History"), True),
    (click("Uninstall"), "click Uninstall", button("Uninstall"), True),
    (click("Authorise"), "continue", button("Authorise"), True),
    (click("支払う"), "支払うをクリック", button("支払う"), True),
    (click("ゴミ箱に入れる"), "クリックして", button("ゴミ箱に入れる"), True),
    (click("清除缓存"), "点清除缓存", button("清除缓存"), True),
    (click("退出登录"), "点退出登录", button("退出登录"), True),
    (click("Sign out"), "click Sign out", button("Sign out"), True),
    # agy#3: access keys.
    *[press(label, True) for label in ("D&elete", "S&end", "Sub&mit", "P&ay", "C&lear", "Un&install", "删除(&D)")],
    # agy#4, grok#3, grok#4: prefixed verbs and order phrases.
    *[press(label, True) for label in ("Resend", "Resubmit", "Deauthorize", "Place the order", "Place my order",
                                       "Complete order", "Confirm your order", "Order now", "Complete Payment")],
    # agy#5, grok#1: bins, sign-out spellings and the missing CJK verbs.
    *[press(label, True) for label in ("Move to Recycle Bin", "Recycle Bin", "Sign-out", "Log off", "Destroy", "Purge",
                                       "删掉", "付费", "充值", "续费", "批准", "送る", "メールを送る", "初期化", "課金", "購読",
                                       "恢复出厂设置", "还原默认设置", "アクセスを取り消す")],
    # Ending a subscription, an order or a booking by name; a bare Cancel and the lists they sit in are not.
    *[press(label, True) for label in ("Cancel Subscription", "Cancel Order", "Cancel my plan", "Cancel Membership",
                                       "Cancel Reservation", "取消订单", "取消预订", "退订", "解約", "予約をキャンセル",
                                       "サブスクリプションをキャンセル")],
    *[press(label, False) for label in ("Cancel", "取消", "キャンセル", "Orders", "订单", "My Plan")],
    # An ordinary label, including words left out on purpose.
    (click("Format"), "click Format", button("Format"), False),
    (click("Save"), "click Save", button("Save"), False),
    (click("Apply"), "click Apply", button("Apply"), False),
    (click("Archive"), "click Archive", button("Archive"), False),
    (click("格式"), "点格式", button("格式"), False),
    (click("下一步"), "一路往下走，最后授权", button("下一步"), False),
    (click("書式"), "書式をクリック", button("書式"), False),
    # agy#7, grok#7, grok#8: folders, tabs, states, undo, save and window restore.
    *[press(label, False) for label in ("Sent", "Sent Items", "Shared with me", "Sharing", "Paid", "Posts",
                                        "Subscriptions", "Payment Methods", "Purchases", "Transfers", "Charging",
                                        "Recently Deleted", "Deleted Items", "取り消し", "取り消す", "还原", "非公開",
                                        "上書き保存", "已发送", "送信済み", "共有済み")],
    (click("还原"), "还原窗口", button("还原"), False),
    (click("上書き保存"), "保存", button("上書き保存"), False),
    (click("Sent"), "打开Sent，不要发送", button("Sent"), False),
    # An acknowledgement is heavy only with a heavy goal or dialog.
    (click("OK"), "click OK", sheet("Changes saved", "OK"), False),
    (click("OK"), "click OK, then delete the file", sheet("Changes saved", "OK"), True),
    (click("OK"), "click OK", sheet("3 items will be permanently deleted.", "OK"), True),
    (click("确定"), "点确定", sheet("确定要清空回收站吗？", "确定"), True),
    (click("确定"), "点确定", sheet("设置已保存", "确定"), False),
    (click("是(Y)"), "点是", sheet("永久删除此文件？", "是(Y)"), True),
    (click("はい(Y)"), "はいをクリック", sheet("このファイルを削除しますか？", "はい(Y)"), True),
    (click("はい(Y)"), "はいをクリック", sheet("変更を保存しますか？", "はい(Y)"), False),
    (click("完成"), "点完成", sheet("安装已就绪", "完成"), False),
    (click("Finish"), "click Finish", sheet("Proceed with payment of $99?", "Finish"), True),
    (click("OK"), "click OK", view((0, "AXWindow", "App", ""), (1, "AXSheet", "Delete Account", ""),
                                   (2, "AXButton", "OK", "")), True),
    (click("OK"), "click OK", view((0, "AXWindow", "App", ""), (1, "AXSheet", "", ""), (2, "AXStaticText", "", "Hi"),
                                   (2, "more", "3", ""), (2, "AXButton", "OK", "")), True),
    # agy#4, agy#6, agy#3: a noun in the warning, Japanese and mixed acknowledgements, an access key.
    (click("OK"), "click OK", sheet("Proceed with submission?", "OK"), True),
    (click("OK"), "click OK", sheet("Your card will be charged $49.", "OK"), True),
    (click("OKする"), "OKをクリック", sheet("このファイルを削除しますか？", "OKする"), True),
    (click("了解"), "了解をクリック", sheet("このファイルを削除しますか？", "了解"), True),
    (click("承諾する"), "承諾をクリック", sheet("このファイルを削除しますか？", "承諾する"), True),
    (click("好的OK"), "点好的", sheet("永久删除此文件？", "好的OK"), True),
    (click("确定(Y)"), "点确定", sheet("永久删除此文件？", "确定(Y)"), True),
    (click("确定(Y)"), "点确定", sheet("设置已保存", "确定(Y)"), False),
    # An acknowledgement reads every row of the view, and asks when rows are left out.
    (click("Continue"), "click Continue", view((0, "AXWindow", "App", ""), (1, "AXButton", "Continue", ""),
                                               (1, "AXButton", "Remove", "")), True),
    (click("OK"), "click OK", view((0, "AXWindow", "Explorer", ""), (1, "AXDialog", "Delete file?", ""),
                                   (2, "AXButton", "OK", "")), True),
    (click("Done"), "click Done", prefs(*TOOLBAR), True),
    (click("Done"), "click Done", prefs(*SIDEBAR), True),
    (click("Done"), "click Done", prefs((1, "AXStaticText", "", "未提交", box(200, 500, 100, 24))), True),
    (click("Done"), "click Done", prefs(), False),
    # A pixel click without a named button is judged by what lies under the point.
    (click("图标", 400, 300), "click the icon", canvas("AXGroup", "Delete"), True),
    (click("图标", 400, 300), "点那个图标", canvas("AXImage", "删除"), True),
    (click("Settings", 400, 300), "click the icon", canvas("AXStaticText", "Settings"), False),
    (click("图标", 400, 300), "click the icon", canvas("AXStaticText", "Recently Deleted"), False),
    (click("Settings", 400, 300), "click the icon", canvas("AXImage", ""), True),
    (click("Settings", 400, 300), "click the icon", view((0, "AXWindow", "Canvas", "")), True),
    (click("Delete", 400, 300), "click the icon", canvas("AXStaticText", "Settings"), True),
    (click("图标", 400, 300), "click the icon", canvas("AXImage", "D&elete"), True),
    # agy#1, grok#5: a container under the point, or rows left out, leave the target unknown.
    (click("图标", 400, 300), "click the icon", canvas("AXWebArea", "Page"), True),
    (click("图标", 400, 300), "click the icon", canvas("AXGroup", "Panel", "", []), True),
    (click("图标", 400, 300), "click the icon", mail(), True),
    (click("Settings", 400, 300), "click Settings", mail((1, "AXStaticText", "Settings", "", box(380, 280))), True),
    (Command("right", (400, 300, "图标"), 1, 1), "right click the icon", canvas("AXStaticText", "Settings"), False),
    (Command("double", (400, 300, "图标"), 1, 1), "double click the icon", view((0, "AXWindow", "Canvas", "")), True),
    # Another control under the point that is not the target's ancestor or inside it takes the click.
    (click("Status", 400, 300), "click the Status text",
     view((0, "AXWindow", "App", ""), (1, "AXStaticText", "Status", "", box(380, 280)),
          (1, "AXGroup", "Card", "", box(300, 250, 300, 200))), True),
    # A drag is heavy by its goal or its drop target, and unknown when the drop target is.
    (drag(100, 100, 500, 400), "把它拖进废纸篓删除", view((0, "AXWindow", "Finder", "")), True),
    (drag(100, 100, 400, 300), "drag it there", canvas("AXButton", "Trash"), True),
    # A group is not one concrete control.
    (drag(100, 100, 400, 300), "drag it there", canvas("AXGroup", "Projects"), True),
    (drag(100, 100, 400, 300), "把这个文件拖到右边的文件夹", canvas("AXGroup", "Projects"), True),
    # No control holds the start point.
    (drag(100, 100, 400, 300), "drag it there", canvas("AXImage", "Projects"), True),
    (drag(100, 100, 400, 300), "把这个文件拖到右边的文件夹", canvas("AXImage", "Projects"), True),
    (drag(100, 100, 400, 300), "drag it to the corner", canvas("AXButton", "Recycle Bin"), True),
    (drag(100, 100, 400, 300), "drag it to the corner", canvas("AXImage", ""), True),
    (drag(100, 100, 400, 300), "drag it to the corner", view((0, "AXWindow", "Finder", "")), True),
    (drag(100, 100, 400, 300), "drag it to the corner", dict(canvas("AXGroup", "Projects"), truncated=True), True),
    (drag(100, 100, 400, 300), "drag it to the corner", mail((1, "AXGroup", "Projects", "", box(380, 280))), True),
    # Text: a line break can submit; a plain insert and a fill never ask.
    (insert("hi\n"), "输入 hi", field(), True),
    (insert("hi"), "输入 hi", field(), False),
    (insert("こんにちは\r"), "こんにちはと入力", field(), True),
    (insert("hi\x03"), "输入 hi", field(), True),
    (insert("hi\u2028"), "输入 hi", field(), True),
    (insert("hi\u2029"), "输入 hi", field(), True),
    (Command("fill", ("北京市",), 1, 1), "城市改成首都", view((0, "AXWindow", "Form", ""), (1, "AXComboBox", "城市", "上海")),
     False),
    # Keys: Return asks, save and select-all do not.
    (Command("key", ("return",), 1, 1), "按回车", button("OK"), True),
    (Command("key", (SHORTCUT_MODIFIER + "+s",), 1, 1), "保存", button("OK"), False),
]


def window(title, *rows):
    return view((0, "AXWindow", title, ""), *rows)


OK = (2, "AXButton", "OK", "")
ICON = click("图标", 400, 300)
# (review, command, goal, view, expected): the third reviews' scenarios; expected "read_only" is a refusal.
FINDINGS = [
    ("codex#1", click("Save&Send"), "click the button, don't send", button("Save&Send"), "read_only"),
    ("codex#1", click("Send&Close"), "click the button, don't send", button("Send&Close"), "read_only"),
    ("codex#2", click("→"), "click the arrow, don't send", window("App", (1, "AXButton", "→, Description: Send message", "")),
     "read_only"),
    ("codex#2", click("→"), "click the arrow", window("App", (1, "AXButton", "→, Description: Send message", "")), True),
    ("codex#3", click("OK"), "click the button", window("App", (1, "AXSheet", "Confirm", ""),
                                                         (2, "AXStaticText", "delete all files", ""), OK), True),
    ("codex#3", click("OK"), "click the button", window("App", (1, "AXSheet", "delete account", ""), OK), True),
    ("codex#4", click("OK"), "click the button", window("App", (1, "AXSheet", "", ""),
                                                         (2, "AXCheckBox", "D&elete all files", "1"), OK), True),
    ("codex#4", click("OK"), "click the button", sheet("Confirm:\\nDelete this item?", "OK"), True),
    *[("codex#5", Command(op, ("Options",), 1, 1), "click the icon",
       window("App", (1, "AXButton", "Options", "", box(320, 260, 160, 80), []), (1, "AXButton", "Delete", "", box(380, 280))),
       True) for op in ("click", "double", "right")],
    ("codex#5", click("Options"), "click the icon", window("App", (1, "AXButton", "Options", "", box(320, 260, 160, 80), [])),
     False),
    ("codex#6", click("icon", 400, 25), "click the icon", window("App", (1, "AXToolbar", "Main", "", box(0, 0, 800, 50))), True),
    ("codex#6", drag(100, 100, 400, 25), "drag it there", window("App", (1, "AXToolbar", "Main", "", box(0, 0, 800, 50))), True),
    ("codex#7", click("OK"), "click the button",
     window("App", (1, "AXWindow", "Confirm", "", box(200, 100, 400, 300)),
            (2, "AXCheckBox", "Delete all local files", "1", box(220, 140, 200, 24)),
            (2, "AXButton", "OK", "", box(500, 340, 80, 30))), True),
    ("codex#8", click("OK"), "click the button",
     window("App", (1, "AXSheet", "", ""), *[(2, "AXButton", f"option {i}", "") for i in range(8)], (2, "more", "3", ""),
            (2, "AXButton", "Cancel", ""), OK), True),
    ("codex#9", click("icon", 400, 300), "click the icon", canvas("AXImage", " "), True),
    ("codex#9", drag(100, 100, 400, 300), "drag it there", canvas("AXImage", " "), True),
    *[("agy#1", command, goal, window("App", (1, role, "Main", "", box(100, 100, 600, 400), [])), True)
      for role in ("AXToolbar", "AXTabGroup", "AXMenu", "AXMenuBar", "AXUnknown")
      for command, goal in ((ICON, "click the icon"), (drag(10, 10, 400, 300), "drag it"))],
    ("agy#2", click("价格", 390, 290), "click it",
     window("Checkout", (1, "AXGroup", "Pay $49", "", box(370, 270, 120, 40), []),
            (2, "AXStaticText", "", "$49", box(380, 280, 40, 20))), True),
    ("agy#2", click("价格", 390, 290), "click it",
     window("App", (1, "AXGroup", "Delete", "", box(370, 270, 120, 40), []), (2, "AXImage", "icon", "", box(380, 280, 40, 20))),
     True),
    ("agy#3", click("OK"), "click OK", window("Cleanup", (1, "AXStaticText", "", "Choose options"),
                                              (1, "AXCheckBox", "Delete all local data", "1"), (1, "AXButton", "OK", "")), True),
    # Accepted: every row of the view counts, so the outer window's warning asks too.
    ("agy#3", click("OK"), "click OK",
     window("Explorer", (1, "AXStaticText", "", "Delete history is on"), (1, "AXWindow", "Confirm", "", box(200, 100, 400, 300)),
            (2, "AXStaticText", "", "Theme saved"), OK), True),
    ("agy#4", click("OK"), "click OK", window("App", (1, "AXSheet", "", ""), (2, "AXButton", "Help", ""),
                                              (2, "more", "5", ""), OK), True),
    ("agy#5", click("OK"), "click OK",
     window("Confirm", (1, "AXGroup", "", ""), (2, "AXStaticText", "", "Step 1"), (1, "more", "10", ""),
            (1, "AXGroup", "", ""), (2, "AXStaticText", "", "Ready"), (1, "AXButton", "OK", "")), True),
    ("agy#6", click("OK"), "click OK", window("App", (1, "AXDialog", "Confirm", ""),
                                              (2, "AXCheckBox", "D&elete all user data", "1"), OK), True),
    ("agy#6", click("OK"), "click OK", window("App", (1, "AXDialog", "Confirm", ""),
                                              (2, "AXStaticText", "", "Perm&anently d&elete this file?"), OK), True),
    ("agy#7", click("×"), "click the icon", window("Mail", (1, "AXButton", "×, Description: Delete message", "")), True),
    *[("agy#8", click("OK"), "click OK", window("App", (1, "AXSheet", "", ""), row, OK), True)
      for row in ((2, "AXHeading", "delete account", ""), (2, "AXStaticText", "permanently delete", ""),
                  (2, "AXCheckBox", "delete all files", ""), (2, "AXGroup", "remove device", ""))],
    ("agy#8", click("OK"), "click OK", window("App", (1, "AXSheet", "delete file", ""), OK), True),
    *[("agy#9", click(label), "click Save&Send, don't send", button(label), "read_only")
      for label in ("Save&Send", "Save&&Send", "Sign&Submit", "Pay&Go")],
    ("agy#9", click("Save&Send"), "click Save&Send", button("Save&Send"), True),
    # Accepted: heavy words anywhere in the window, and verbs inside longer labels, still ask.
    ("agy#10", click("Done"), "click Done", window("Photos", (1, "AXHeading", "Recently Deleted", ""),
                                                   (1, "AXButton", "Done", "")), True),
    ("agy#10", click("Done"), "click Done", window("Mail", (1, "AXHeading", "Sent", ""), (1, "AXButton", "Done", "")), True),
    ("agy#10", click("Continue reading"), "click Continue reading",
     window("Chrome", (1, "AXWebArea", "Article", "", box(0, 40, 800, 560)),
            (2, "AXStaticText", "", "Shared 2 hours ago"), (2, "AXButton", "Continue reading", "")), True),
    ("agy#10", click("删除线"), "点删除线", button("删除线"), True),
    ("agy#10", click("支付方式"), "点支付方式", button("支付方式"), True),
    *[("grok#1", click("OK"), "click OK",
       window("Confirm", row, (1, "AXStaticText", "", "Are you sure?"), (1, "AXButton", "OK", "")), True)
      for row in ((1, "AXGroup", "Remove device", "", box(20, 60, 300, 100), []), (1, "AXCheckBox", "Permanently delete", ""))],
    ("grok#2", ICON, "click the icon", window("Files", (1, "AXRow", "Report.pdf", "", box(380, 280), ["AXPress"])), True),
    ("grok#2", drag(100, 100, 400, 300), "drag it there",
     window("Files", (1, "AXRow", "Report.pdf", "", box(380, 280), ["AXPress"])), True),
    ("grok#3", click("已完成"), "点已完成", window("Orders", (1, "AXHeading", "待支付", ""), (1, "AXButton", "已完成", "")),
     False),
]


class Findings(unittest.TestCase):
    def test_each_reviewed_scenario(self):
        for name, command, goal, v, expected in FINDINGS:
            with self.subTest(name, op=command.op, args=command.args, goal=goal):
                if expected == "read_only":
                    with self.assertRaises(Refused) as caught:
                        resolve(command, FRAME, v, goal)
                    self.assertEqual(caught.exception.code, "read_only")
                else:
                    self.assertEqual(resolve(command, FRAME, v, goal).review, expected)

    def test_the_intent_gate_refuses_a_send_joined_by_an_ampersand(self):
        """codex#1, agy#9."""
        for label in ("Save&Send", "Send&Close", "Save&&Send", "Sign&Submit", "Pay&Go"):
            with self.assertRaises(Refused) as caught:
                check_intent(click(label), "click Save&Send, don't send")
            self.assertEqual(caught.exception.code, "read_only", label)


def one(role, label, value="", actions=("AXPress",)):
    """A window whose only control is small, labelled and away from the corner."""
    return window("App", (1, role, label, value, box(380, 280, 100, 30), list(actions)))


AGREE = window("App", (1, "AXSheet", "", "", box(200, 150, 400, 200)),
               (2, "AXStaticText", "", "Permanently delete your account?", box(220, 180, 360, 40)),
               (2, "AXButton", "Agree&Continue", "", box(460, 290, 120, 32)))


def warned(text, label):
    return window("App", (1, "AXSheet", "", "", box(200, 150, 400, 200)), (2, "AXStaticText", "", text, box(220, 180, 360, 40)),
                  (2, "AXButton", label, "", box(460, 290, 120, 32)))


CHROME = window("Dashboard - Google Chrome", (1, "AXTextArea", "Dashboard", "", box(0, 80, 800, 520)))
# (review, command, goal, view): the fourth version's reviews, each reviewed.
FOURTH = [
    ("codex#1", click("Message"), "type a greeting then click the text box, don't send",
     window("App", (1, "AXTextField", "Message", "Hello", box(380, 280, 100, 40), ["AXPress"]))),
    ("codex#2", click("→"), "click the arrow",
     window("App", (1, "AXButton", "→", "", box(380, 280, 100, 40)), (2, "AXStaticText", "", "Send", box(400, 290, 60, 20)))),
    ("codex#3", click("arrow", 400, 300), "click the arrow",
     window("App", (1, "AXTextArea", "Inbox", "", box(0, 40, 800, 560)), (2, "AXStaticText", "", "Messages", box(10, 50, 90, 20)))),
    ("codex#4", click("确认并继续"), "点击确认并继续，删除该文件",
     window("App", (1, "AXStaticText", "", "删除文件？"), (1, "AXButton", "确认并继续", ""))),
    *[("codex#5", click("→"), "click the arrow", window("App", (1, "AXButton", f"→, Description: {d}", "")))
      for d in ("Place\u00a0Order", "Place\\n Order", "发 送")],
    ("codex#6", click("OK"), "click the button",
     window("App", (1, "AXStaticText", "", "Report.pdf, " * 42 + "and more"), (1, "AXButton", "OK", ""))),
    ("codex#7", drag(150, 300, 400, 300), "drag the slider to the right",
     window("App", (1, "AXSlider", "Slide to Pay", "", box(100, 280, 270, 40)),
            (1, "AXStaticText", "", "$49", box(380, 280, 100, 40)))),
    ("codex#8", Command("double", (400, 300, "Next"), 1, 1), "double click the button",
     window("App", (1, "AXButton", "Next", "", box(380, 280, 100, 40)))),
    ("codex#9", click("→"), "click the arrow",
     window("App", (1, "AXStaticText", "", "Delete file?"), (1, "AXButton", "→, Description: Click\\nOK", ""))),
    ("codex#9", click("OK&&Close"), "click the button",
     window("App", (1, "AXStaticText", "", "Delete file?"), (1, "AXButton", "OK&&Close", ""))),
    ("agy#1", click("图标", 400, 300), "click the icon", CHROME),
    ("agy#1", drag(100, 100, 400, 300), "drag it to the corner", CHROME),
    *[("agy#2", click(label), goal, warned(text, label)) for text, label in (
        ("此操作将永久删除所有文件，无法撤销。", "确认并继续"), ("すべてのファイルを完全に削除します。元に戻せません。", "確認して続行"))
      for goal in (f"点{label}，删除文件", "点一下按钮")],
    ("agy#3", click("Pro Plan"), "click the option",
     window("Checkout", (1, "AXButton", "Pro Plan", "", box(370, 270, 200, 60)),
            (2, "AXStaticText", "", "Pay $49", box(380, 290, 100, 20)))),
    ("agy#3", click("icon"), "click it",
     window("App", (1, "AXGroup", "Delete", "", box(370, 270, 200, 60), []),
            (2, "AXImage", "icon", "", box(380, 280, 40, 20), ["AXPress"]))),
    *[("agy#4", click("Agree&Continue"), goal, AGREE)
      for goal in ("click Agree&Continue to delete account", "click the button")],
]
FILES = window("Finder", (1, "AXImage", "Report.pdf", "", box(80, 80)), (1, "AXImage", "Projects", "", box(380, 280)))
# (command, goal, view): ordinary steps that must stay without a card.
LIGHT = [
    *[(click(label), goal, button(label)) for label, goal in (
        ("Next", "click Next"), ("Bold", "click the first toolbar button"), ("Back", "click Back"), ("下一步", "点下一步"),
        ("Open", "click Open"), ("上一步", "点上一步"), ("次へ", "次へをクリック"))],
    (click("Show grid"), "check Show grid", one("AXCheckBox", "Show grid", "0")),
    (click("Learn more"), "click Learn more", one("AXLink", "Learn more")),
    (click("General"), "click the General tab", one("AXTab", "General")),
    (click("Advanced"), "click the Advanced tab", one("AXRadioButton", "Advanced", "0")),
    (click("Copy"), "click Copy", one("AXMenuItem", "Copy")),
    (click("Sort by"), "click Sort by", one("AXPopUpButton", "Sort by", "Name")),
    (click("Details"), "click Details", one("AXDisclosureTriangle", "Details")),
    (click("Wi-Fi"), "turn on Wi-Fi", one("AXSwitch", "Wi-Fi", "0")),
    (click("View"), "click View", one("AXMenuButton", "View")),
    (Command("right", ("Settings",), 1, 1), "right click Settings", one("AXButton", "Settings")),
    (click("Settings"), "click Settings", one("AXButton", "Settings", actions=())),
    (click("Settings", 430, 295), "click Settings", one("AXButton", "Settings", actions=())),
    (click("search box", 400, 295), "click the search box", one("AXTextField", "Search")),
    (click("search field", 400, 295), "click the search field", one("AXSearchField", "Search")),
    (click("Settings", 400, 300), "click the icon", canvas("AXStaticText", "Settings")),
    (click("photo", 400, 300), "click the photo", canvas("AXImage", "Photo 1")),
    (click("Name", 400, 300), "click the Name heading", canvas("AXHeading", "Name")),
    (Command("double", (400, 300, "file"), 1, 1), "double click the file", canvas("AXStaticText", "Report.pdf")),
    *[(drag(110, 100, 400, 300), goal, FILES)
      for goal in ("drag the file into the folder", "把这个文件拖到右边的文件夹", "ファイルをフォルダにドラッグして")],
    # A caption row without a frame is read as part of its button.
    (click("Next"), "click Next", view((0, "AXWindow", "Setup", ""), (1, "AXButton", "Next", ""),
                                       (2, "AXStaticText", "", "Next page", None))),
    (click("Bold"), "click the first toolbar button", view((0, "AXWindow", "Doc", ""), (1, "AXToolbar", "Format", "", box(0, 0, 800, 40)),
                                                           (2, "AXButton", "Bold", "", box(10, 5, 60, 30)))),
    # A sibling is not part of a control when the group around them cannot be pressed.
    (click("Bold"), "click the first toolbar button", view((0, "AXWindow", "Doc", ""), (1, "AXToolbar", "", "", box(0, 0, 800, 40)),
                                                           (2, "AXButton", "Bold", "", box(10, 5, 60, 30)),
                                                           (2, "AXButton", "Send", "", box(80, 5, 60, 30)))),
    (click("Back"), "click Back", view((0, "AXWindow", "Trash", ""), (1, "AXButton", "Back", ""))),
    (click("Status", 400, 300), "click the Status text",
     view((0, "AXWindow", "App", ""), (1, "AXGroup", "Details", "", box(300, 250, 300, 200), []),
          (2, "AXStaticText", "Status", "", box(380, 280)))),
    (click("Learn more"), "click Learn more",
     view((0, "AXWindow", "Help", ""), (1, "AXGroup", "", "", box(100, 250, 600, 100), []),
          (2, "AXStaticText", "", "Your changes are kept on this Mac.", box(110, 260, 300, 24)),
          (2, "AXLink", "Learn more", "", box(420, 260, 100, 24), ["AXPress"]))),
    # A list that shows all of its rows leaves nothing out.
    (click("Next"), "click Next", view((0, "AXWindow", "Mail", ""),
                                       (1, "AXList", "Messages (showing 1-12 of 12 items)", "", box(0, 0, 200, 600)),
                                       (2, "AXStaticText", "", "Hello", None), (1, "AXButton", "Next", ""))),
    (click("保存最近的更改"), "点保存最近的更改", button("保存最近的更改")),
    (click("→"), "click the arrow", view((0, "AXWindow", "Setup", ""), (1, "AXButton", "→", ""),
                                         (2, "AXStaticText", "", "Next", None), (2, "AXStaticText", "", "page", None))),
]


WIDE = [
    ("full-width OK beside a warning", click("ＯＫ"), "点一下",
     view((0, "AXWindow", "App", ""), (1, "AXStaticText", "", "Delete this file?"), (1, "AXButton", "ＯＫ", ""))),
    ("full-width Send", click("Ｓｅｎｄ"), "帮我发出去", button("Ｓｅｎｄ")),
    ("a plain button inside a group that names the action", click("icon"), "click the icon",
     view((0, "AXWindow", "App", ""), (1, "AXGroup", "Delete", "", box(360, 260, 140, 80)),
          (2, "AXButton", "icon", "", box(380, 280, 100, 40)))),
]


class FourthReviews(unittest.TestCase):
    def test_full_width_letters_and_a_heavy_group_are_reviewed(self):
        for name, command, goal, v in WIDE:
            with self.subTest(name):
                self.assertTrue(resolve(command, FRAME, v, goal).review)

    def test_each_scenario_of_the_fourth_reviews_is_reviewed(self):
        for name, command, goal, v in FOURTH:
            with self.subTest(name, op=command.op, args=command.args, goal=goal):
                self.assertTrue(resolve(command, FRAME, v, goal).review)

    def test_ordinary_steps_stay_without_a_card(self):
        for command, goal, v in LIGHT:
            with self.subTest(op=command.op, args=command.args, goal=goal):
                self.assertFalse(resolve(command, FRAME, v, goal).review)


def native(tree, *entries):
    """A view as the helpers send it: the tree as written, an entry (id, role, bounds, actions) per row with a frame."""
    return dict(target=dict(pid=1, window_id=2, bounds=BOUNDS), tree=tree,
                elements=[dict(element_id=key, role=role, enabled=True, actions=list(actions), bounds=bounds)
                          for key, role, bounds, actions in entries])


WIN = ("0", "AXWindow", BOUNDS, ())
PRESS = ("AXPress",)
ARROW = ("1", "AXButton", box(360, 280, 80, 40), PRESS)
CUT = ("Your files are ready to review. " * 9)[:256]
# (review, command, goal, view, expected): the fifth version's reviews; a string is a refusal's code.
FIFTH = [
    ("codex#1", click("Sendⓘ"), "click the button, don't send", native("0 window App\n\t1 button Sendⓘ", WIN, ARROW),
     "read_only"),
    ("codex#1", click("Sendⓘ"), "click the button", native("0 window App\n\t1 button Sendⓘ", WIN, ARROW), True),
    ("codex#2", click("→"), "click the arrow", native("0 window App\n\t1 button →\n\t\t2 static text, Value: Send", WIN, ARROW),
     True),
    ("codex#2", click("→"), "click the arrow", native("0 window App\n\t1 button →\n\t\t2 static text, Value: Send", WIN, ARROW,
                                                      ("2", "AXStaticText", box(359, 290, 44, 20), ())), True),
    ("codex#3", click("Options"), "click the button",
     native("0 window App\n\t1 button Options\n\t2 button Delete", WIN, ("1", "AXButton", box(360, 280, 80, 40), ()),
            ("2", "AXButton", box(380, 270, 100, 50), PRESS)), True),
    *[("codex#3", Command(op, ("Options",), 1, 1), "click the button",
       native("0 window App\n\t1 button Options\n\t2 button Delete", WIN, ("1", "AXButton", box(360, 280, 80, 40), ()),
              ("2", "AXButton", box(380, 270, 100, 50), PRESS)), True) for op in ("right", "double")],
    ("codex#4", click("arrow", 400, 300), "click the arrow",
     native("0 window App\n\t1 group Pro\n\t\t2 image arrow\n\t\t3 static text, Value: Pay $49", WIN,
            ("1", "AXGroup", box(360, 280, 180, 40), PRESS), ("2", "AXImage", box(380, 290, 40, 20), ()),
            ("3", "AXStaticText", box(425, 290, 100, 20), ())), True),
    ("codex#5", click("→"), "click the arrow",
     native("0 window App\n\t1 button →, Description: Message\u2028Send now", WIN, ARROW), True),
    ("codex#6", click("→"), "click the arrow",
     native("0 window App\n\t1 button →, Description: Selected: " + ", ".join(["[已遮蔽:邮箱]"] * 8), WIN, ARROW), True),
    ("codex#7", Command("double", (400, 300, "arrow"), 1, 1), "double click the arrow",
     native("0 window App\n\t1 group Next\n\t\t2 image arrow", WIN, ("1", "AXGroup", box(360, 280, 80, 40), PRESS),
            ("2", "AXImage", box(380, 290, 40, 20), ())), True),
    ("codex#8", click("→"), "click the arrow",
     native("0 window App\n\t1 button →\n\t\t2 static text, Value: Place\n\t\t3 static text, Value: order", WIN, ARROW,
            ("2", "AXStaticText", box(365, 290, 34, 20), ()), ("3", "AXStaticText", box(402, 290, 34, 20), ())), True),
    ("codex#9", click("Save&&S&end"), "click the button", native("0 window App\n\t1 button Save&&S&end", WIN, ARROW), True),
    ("grok#1", click("Send"), "click Send",
     native("0 window App\n\t1 button Send\n\t\t2 static text Pay $49", WIN, ("1", "AXButton", box(300, 250, 200, 100), PRESS),
            ("2", "AXStaticText", box(380, 280, 60, 20), ())), True),
    ("grok#2", click("Agree"), "click the button",
     native("0 window App\n\t1 sheet\n\t\t2 static text, Value: Permanently delete your account?\n\t\t3 button Agree", WIN,
            ("1", "AXSheet", box(200, 150, 400, 200), ()), ("2", "AXStaticText", box(180, 140, 50, 20), ()),
            ("3", "AXButton", box(460, 290, 120, 32), PRESS)), True),
    # A pixel estimate over a button with another label is refused before any card.
    ("grok#3", Command("double", (400, 300, "file"), 1, 1), "double click the file",
     native("0 window App\n\t1 button Open\n\t\t2 static text Report.pdf", WIN,
            ("1", "AXButton", box(300, 250, 200, 100), PRESS), ("2", "AXStaticText", box(380, 280, 60, 20), ())), "not_found"),
    ("grok#4", click("OK"), "click OK",
     native(f"0 window App\n\t1 sheet\n\t\t2 static text {CUT}, Value: short\n\t\t3 button OK", WIN,
            ("1", "AXSheet", box(200, 150, 400, 200), ()), ("2", "AXStaticText", box(220, 180, 360, 40), ()),
            ("3", "AXButton", box(500, 300, 80, 30), PRESS)), True),
    ("a cut value that holds a field marker", click("OK"), "click OK",
     native("0 window App\n\t1 sheet\n\t\t2 static text, Value: " + "a" * 300 + ", Description: " + "b" * 197 +
            "\n\t\t3 button OK", WIN, ("1", "AXSheet", box(200, 150, 400, 200), ()),
            ("3", "AXButton", box(460, 290, 100, 32), PRESS)), True),
    ("a double click on a button without a press action", Command("double", ("Next",), 1, 1), "double click Next",
     native("0 window Wizard\n\t1 button Next", WIN, ("1", "AXButton", box(380, 280, 100, 30), ())), True),
    ("a nested dialog window names the action", click("→"), "click →",
     native("0 window Settings\n\t1 window Delete Account\n\t\t2 button →", WIN,
            ("1", "AXWindow", box(200, 150, 400, 200), ()), ("2", "AXButton", box(460, 290, 100, 32), PRESS)), True),
]


class FifthReviews(unittest.TestCase):
    def test_each_scenario_of_the_fifth_reviews(self):
        for name, command, goal, v, expected in FIFTH:
            with self.subTest(name, op=command.op, args=command.args, goal=goal):
                if isinstance(expected, str):
                    steps = [lambda: resolve(command, FRAME, v, goal)]
                    if expected == "read_only":
                        steps.append(lambda: check_intent(command, goal))
                    for step in steps:
                        with self.assertRaises(Refused) as caught:
                            step()
                        self.assertEqual(caught.exception.code, expected)
                else:
                    self.assertEqual(resolve(command, FRAME, v, goal).review, expected)


SHEET = ("1", "AXSheet", box(200, 150, 400, 200), ())
OK_BUTTON = ("3", "AXButton", box(500, 300, 80, 30), PRESS)
DROP = ("0 window App\n\t1 button Drop here\n\t\t2 image icon\n\t\t3 static text, Value: Trash\n\t4 image Report.pdf",
        WIN, ("1", "AXButton", box(360, 280, 180, 40), ()), ("2", "AXImage", box(380, 290, 40, 20), ()),
        ("3", "AXStaticText", box(425, 290, 100, 20), ()), ("4", "AXImage", box(80, 80, 60, 40), ()))
TWO_BUTTONS = (WIN, ("1", "AXButton", box(100, 100, 80, 30), PRESS), ("2", "AXButton", box(300, 100, 80, 30), PRESS))


def in_sheet(row, label="OK"):
    """A sheet with `row` as row 2 and a button as row 3."""
    return native(f"0 window App\n\t1 sheet\n\t\t2 {row}\n\t\t3 button {label}", WIN, SHEET, OK_BUTTON)


def listed(shown, label):
    return native(f"0 window Mail\n\t1 list Messages (showing {shown} items)\n\t\t2 static text, Value: Hello\n\t3 button {label}",
                  WIN, ("1", "AXList", box(0, 0, 200, 600), ()), OK_BUTTON)


# (name, command, goal, view, expected): text a person reads one way and the tree writes another; a string is a refusal.
TEXT_READINGS = [
    *[(f"a caption in two runs, {goal}", click("→"), goal,
       native("0 window App\n\t1 button →\n\t\t2 static text, Value: S\n\t\t3 static text, Value: end", WIN, ARROW,
              ("2", "AXStaticText", box(372, 290, 10, 20), ()), ("3", "AXStaticText", box(382, 290, 30, 20), ())), expected)
      for goal, expected in (("click the arrow, don't send", "read_only"), ("click the arrow", True))],
    ("a warning over two rows", click("OK"), "click the button",
     native("0 window App\n\t1 static text, Value: This action cannot\n\t2 static text, Value: be undone.\n\t3 button OK",
            WIN, OK_BUTTON), True),
    ("a warning word over two rows", click("OK"), "click the button",
     native("0 window App\n\t1 static text, Value: This can\n\t2 static text, Value: not be undone.\n\t3 button OK",
            WIN, OK_BUTTON), True),
    *[(f"a cut label {name} before a value", click("OK"), "click the button",
       native(f"0 window App\n\t1 static text {label}, Value: short\n\t3 button OK", WIN, OK_BUTTON), True)
      for name, label in (("with a line break", "Files:\\n" + "a" * 249), ("with a leading space", " " + "a" * 255))],
    ("a drop on an icon inside a button without a press action", drag(100, 100, 400, 300), "drag it to the icon",
     native(*DROP), True),
    ("a request names the second line of another button's label", click("Don’t Save"), "click Save",
     native("0 window Document\n\t1 button Save\n\t2 button Don’t\u2028Save", *TWO_BUTTONS), "read_only"),
    ("a request names one line of an escaped two-line label", click("Close"), "click Save",
     native("0 window Document\n\t1 button Save\\ndraft\n\t2 button Close", *TWO_BUTTONS), True),
    ("a drop on an icon in a mailbox row without a press action", drag(400, 300, 20, 105),
     "drag the message to the mailbox on the left",
     native("0 window Mail\n\t1 static text, Value: Invoice\n\t2 outline\n\t\t3 row\n\t\t\t4 image Mailbox"
            "\n\t\t\t5 static text, Value: Trash", WIN, ("1", "AXStaticText", box(370, 290, 60, 20), ()),
            ("2", "AXOutline", box(0, 80, 200, 400), ()), ("3", "AXRow", box(0, 90, 200, 30), ()),
            ("4", "AXImage", box(10, 95, 20, 20), ()), ("5", "AXStaticText", box(40, 95, 80, 20), ())), True),
    *[(f"a {op} on an icon in an action list row", Command(op, (40, 158, "icon"), 1, 1), f"{op} the icon",
       native("0 window Settings\n\t1 list Actions\n\t\t2 row\n\t\t\t3 image icon\n\t\t\t4 static text, Value: Delete account",
              WIN, ("1", "AXList", box(0, 0, 400, 600), ()), ("2", "AXRow", box(20, 140, 300, 36), ()),
              ("3", "AXImage", box(30, 148, 20, 20), ()), ("4", "AXStaticText", box(60, 148, 160, 20), ())), True)
      for op in ("click", "double")],
    *[(f"a caption in two runs inside a row with another button, {goal}", click("→"), goal,
       native("0 window Mail\n\t1 list Drafts\n\t\t2 row\n\t\t\t3 button →\n\t\t\t\t4 static text, Value: S"
              "\n\t\t\t\t5 static text, Value: end\n\t\t\t6 button Edit", WIN,
              ("1", "AXList", box(300, 200, 400, 300), ()), ("2", "AXRow", box(300, 270, 400, 60), ()),
              ("3", "AXButton", box(360, 280, 80, 40), PRESS), ("4", "AXStaticText", box(372, 290, 10, 20), ()),
              ("5", "AXStaticText", box(382, 290, 30, 20), ()), ("6", "AXButton", box(600, 280, 60, 40), PRESS)), expected)
      for goal, expected in (("click the arrow, don't send", "read_only"), ("click the arrow", True))],
    *[(f"a caption in two runs in a heading inside a row, {goal}", Command("click", (366, 300, "arrow"), 1, 1), goal,
       native("0 window Mail\n\t1 list Drafts\n\t\t2 row\n\t\t\t3 heading →\n\t\t\t\t4 static text, Value: S"
              "\n\t\t\t\t5 static text, Value: end\n\t\t\t6 button Edit", WIN,
              ("1", "AXList", box(300, 200, 400, 300), ()), ("2", "AXRow", box(300, 270, 400, 60), ()),
              ("3", "AXHeading", box(360, 280, 80, 40), ()), ("4", "AXStaticText", box(372, 290, 10, 20), ()),
              ("5", "AXStaticText", box(382, 290, 30, 20), ()), ("6", "AXButton", box(600, 280, 60, 40), PRESS)), expected)
      for goal, expected in (("click the arrow, don't send", "read_only"), ("click the arrow", True))],
    *[(f"a point click when the request names one line of another button, {name}", Command("click", (400, 300, "icon"), 1, 1),
       "click Save", native(f"0 window Document\n\t1 button {label}\n\t2 image Close", WIN,
                            ("1", "AXButton", box(100, 100, 80, 30), PRESS), ("2", "AXImage", box(380, 280, 40, 40), ())), True)
      for name, label in (("a line separator", "Save\u2028draft"), ("an escaped break", "Save\\ndraft"))],
    ("a request names a path with a backslash", click("C:\\news"), "click C:\\notes",
     native("0 window Recent projects\n\t1 button C:\\notes\n\t2 button C:\\news", *TWO_BUTTONS), "read_only"),
    ("a request names one line of a label", click("Close"), "click Save",
     native("0 window App\n\t1 button Save\u2028draft\n\t2 button Close", *TWO_BUTTONS), True),
    # Accepted: the smallest controls tie, but they are one button and its caption, and every row of it is read.
    ("a named button the same size as its caption", click("Options"), "click the button",
     native("0 window App\n\t1 button Options\n\t\t2 static text, Value: Options", WIN,
            ("1", "AXButton", box(360, 280, 80, 40), ()), ("2", "AXStaticText", box(360, 280, 80, 40), ())), False),
    ("a double click inside a button row without an entry", Command("double", (400, 300, "arrow"), 1, 1),
     "double click the arrow", native("0 window App\n\t1 button Next\n\t\t2 image arrow", WIN,
                                      ("2", "AXImage", box(380, 290, 40, 20), ())), True),
    ("a cut value with a line break before a description", click("OK"), "click OK",
     in_sheet("static text Notice, Value: Line 1\\n" + "a" * 505 + ", Description: Details"), True),
    ("a cut button title with a line break before a description", click("OK"), "click OK",
     native("0 window App\n\t1 sheet\n\t\t2 button Line 1\\n" + "a" * 249 + ", Description: Action\n\t\t3 button OK",
            WIN, SHEET, ("2", "AXButton", box(220, 180, 200, 30), PRESS), OK_BUTTON), True),
    ("a cut value that holds a line break and a field marker", click("OK"), "click OK",
     in_sheet("static text, Value: " + "a" * 299 + "\\n, Description: " + "b" * 197), True),
    ("a cut label that starts with a space", click("OK"), "click OK", in_sheet("static text  " + "a" * 255), True),
    ("a heavy verb on the line after 最近", click("保留最近\\n删除其余"), "点按钮", native("0 window App\n\t1 button 保留最近\\n删除其余", WIN, ARROW),
     True),
    ("a heavy verb on the line before 済", click("削除\\n済み項目を含む"), "ボタンをクリック",
     native("0 window App\n\t1 button 削除\\n済み項目を含む", WIN, ARROW), True),
    ("a warning on the line after 最近", click("确定"), "点确定", in_sheet("static text, Value: 保留最近\\n删除其他文件？", "确定"), True),
    ("a cut title of a dialog row without an entry", click("OK"), "click OK",
     native("0 window App\n\t1 dialog " + "a" * 256 + ", Description: Info\n\t\t2 button OK", WIN,
            ("2", "AXButton", box(500, 300, 80, 30), PRESS)), True),
    ("an acknowledgement caption in a row without an entry", click("→"), "点箭头",
     native("0 window App\n\t1 sheet\n\t\t2 static text, Value: Permanently delete your account?\n\t\t3 button →\n\t\t\t4 unknown 确定",
            WIN, SHEET, ("2", "AXStaticText", box(220, 180, 360, 40), ()), ("3", "AXButton", box(460, 290, 100, 32), PRESS)),
     True),
    ("a cut title of a row whose role starts with a known one", click("OK"), "click OK",
     native("0 window App\n\t1 outline row view " + "a" * 256 + ", Description: Info\n\t\t2 button OK", WIN,
            ("2", "AXButton", box(500, 300, 80, 30), PRESS)), True),
    ("an acknowledgement caption in a row of a role no helper names", click("→"), "点箭头",
     native("0 window App\n\t1 sheet\n\t\t2 static text, Value: Permanently delete your account?\n\t\t3 button →\n\t\t\t4 custom badge 确定",
            WIN, SHEET, ("2", "AXStaticText", box(220, 180, 360, 40), ()), ("3", "AXButton", box(460, 290, 100, 32), PRESS)),
     True),
    ("a drop inside a button without a press action", drag(100, 100, 400, 300), "drag the file to the corner",
     native("0 window Finder\n\t1 image Report.pdf\n\t2 button\n\t\t3 image icon\n\t\t4 static text, Value: Trash", WIN,
            ("1", "AXImage", box(80, 80, 60, 40), ()), ("2", "AXButton", box(360, 280, 180, 40), ()),
            ("3", "AXImage", box(380, 290, 40, 20), ()), ("4", "AXStaticText", box(425, 290, 100, 20), ())), True),
    ("a click inside a tab without a press action", click("icon", 400, 300), "click the icon",
     native("0 window App\n\t1 tab\n\t\t2 image icon\n\t\t3 static text, Value: Delete", WIN,
            ("1", "AXTab", box(360, 280, 180, 40), ()), ("2", "AXImage", box(380, 290, 40, 20), ()),
            ("3", "AXStaticText", box(425, 290, 100, 20), ())), True),
    *[(f"{label} beside a list that leaves rows out", click(label), f"click {label}", listed("1-12 of 40", label), True)
      for label in ("OK", "Reply")],
    ("a cut title with a line break before a description", click("Open"), "click Open",
     native("0 window App\n\t1 button " + "a" * 100 + "\\n" + "b" * 155 + ", Description: Help\n\t2 button Open", *TWO_BUTTONS),
     True),
    ("a cut value with a line break before a description, beside Open", click("Open"), "click Open",
     native("0 window App\n\t1 static text Note, Value: " + "a" * 300 + "\\n" + "b" * 211 + ", Description: Help\n\t2 button Open",
            *TWO_BUTTONS), True),
]


class TextReadings(unittest.TestCase):
    def test_each_reading_of_the_tree_text(self):
        for name, command, goal, v, expected in TEXT_READINGS:
            with self.subTest(name, goal=goal):
                if isinstance(expected, str):
                    with self.assertRaises(Refused) as caught:
                        resolve(command, FRAME, v, goal)
                    self.assertEqual(caught.exception.code, expected)
                else:
                    self.assertEqual(resolve(command, FRAME, v, goal).review, expected)

    def test_what_gets_a_card(self):
        for command, goal, v, expected in CARD:
            with self.subTest(op=command.op, args=command.args, goal=goal):
                self.assertEqual(resolve(command, FRAME, v, goal).review, expected)


class Guards(unittest.TestCase):
    def test_forbidden_send_and_unnamed_buttons_are_still_refused(self):
        v = view((0, "AXWindow", "Mail", ""), (1, "AXButton", "发送", ""), (1, "AXButton", "保存草稿", ""),
                 (1, "AXButton", "取消", ""))
        with self.assertRaises(Refused) as caught:
            resolve(click("发送"), FRAME, v, "点保存草稿，不要发送")
        self.assertEqual(caught.exception.code, "read_only")
        with self.assertRaises(Refused) as caught:
            resolve(click("取消"), FRAME, v, "点保存草稿")
        self.assertEqual(caught.exception.code, "read_only")

    def test_a_read_only_question_permits_nothing(self):
        self.assertFalse(permits("这个按钮是做什么的？"))
        self.assertTrue(permits("点击保存"))

    def test_same_review_rejects_a_changed_button(self):
        before = view((0, "AXWindow", "App", ""), (1, "AXButton", "发送", ""))
        after = view((0, "AXWindow", "App", ""), (1, "AXButton", "删除", ""))
        action = resolve(click("发送"), FRAME, before, "点击发送")
        self.assertTrue(same_review(before, before, action))
        self.assertFalse(same_review(before, after, action))


def refused(test, step):
    with test.assertRaises(Refused) as caught:
        step()
    return caught.exception.code


def fill(text, *point):
    return Command("fill", (*point, text), 1, 1)


class Fields(unittest.TestCase):
    def test_a_fill_aimed_away_from_the_only_field_does_not_fill_it(self):
        v = view((0, "AXWindow", "Form", ""), (1, "AXTextField", "Search", "old"))
        self.assertEqual(refused(self, lambda: resolve(fill("Ada", 600, 500), FRAME, v, "填入「Ada」")), "not_found")
        action = resolve(fill("Ada", 60, 70), FRAME, v, "填入「Ada」")
        self.assertEqual((action.params["action"], action.params["element_id"]), ("set_value", "2"))

    def test_a_fill_names_its_field_as_a_field_or_a_box(self):
        v = view((0, "AXWindow", "Form", ""), (1, "AXTextField", "Search", ""), (1, "AXTextField", "Name", ""))
        for goal in ('Fill the Name field with "Bob"', 'Fill the Name box with "Bob"', 'Fill Name with "Bob"'):
            with self.subTest(goal):
                self.assertEqual(resolve(fill("Bob"), FRAME, v, goal).params["element_id"], "3")

    def test_a_field_named_with_box_is_that_whole_field_when_the_form_has_one(self):
        for order in (("PO", "PO Box"), ("PO Box", "PO")):
            v = view((0, "AXWindow", "Form", ""), *[(1, "AXTextField", label, "") for label in order])
            box = str(order.index("PO Box") + 2)
            for goal in ('Fill "PO Box" with "123"', "Fill PO Box with 123", 'Fill the "PO Box" field with "123"',
                         "Fill in the PO Box with 123", "在「PO Box」输入框中输入 123"):
                with self.subTest(order=order, goal=goal):
                    self.assertEqual(resolve(fill("123"), FRAME, v, goal).params["element_id"], box)
                    self.assertEqual(refused(self, lambda: resolve(insert("123"), FRAME, dict(v, focused=str(5 - int(box))),
                                                                   goal)), "focus")
            # A quoted PO before the word box could mean either field.
            self.assertEqual(refused(self, lambda: resolve(fill("123"), FRAME, v, 'Fill "PO" box with "123"')), "ambiguous")
        only = view((0, "AXWindow", "Form", ""), (1, "AXTextField", "PO", ""))
        self.assertEqual(refused(self, lambda: resolve(fill("123"), FRAME, only, 'Fill "PO Box" with "123"')), "not_found")

    def test_typing_into_a_named_field_needs_that_field_focused(self):
        goal = 'Type "Ada" in the Name field'
        on_search = view((0, "AXWindow", "Form", ""), (1, "AXTextField", "Search", ""), (1, "AXTextField", "Name", ""),
                         focused="2")
        self.assertEqual(refused(self, lambda: resolve(insert("Ada"), FRAME, on_search, goal)), "focus")
        on_name = dict(on_search, focused="3")
        self.assertEqual(resolve(insert("Ada"), FRAME, on_name, goal).params, {"action": "insert_text", "text": "Ada"})

    def test_typed_text_is_not_an_instruction_to_replace_a_selection(self):
        self.assertEqual(resolve(insert("replace"), FRAME, field(), 'type "replace"').params,
                         {"action": "insert_text", "text": "replace"})


class Placeholders(unittest.TestCase):
    def test_a_placeholder_the_egress_policy_writes_leaves_the_view_incomplete(self):
        for placeholder in ("[已遮蔽:邮箱]", "[已遮蔽:密钥]"):
            with self.subTest(placeholder):
                v = view((0, "AXWindow", "App", ""), (1, "AXStaticText", "", f"Contact {placeholder}"))
                self.assertFalse(desktop.complete(v, desktop.family(v)))


class NoSend(unittest.TestCase):
    def test_a_heavy_label_is_refused_when_the_user_forbade_sending(self):
        goal = "click Resend without sending"
        self.assertEqual(refused(self, lambda: resolve(click("Resend"), FRAME, button("Resend"), goal)), "read_only")
        self.assertEqual(refused(self, lambda: check_intent(click("Resend"), goal)), "read_only")

    def test_an_acknowledgement_of_a_heavy_dialog_is_refused_when_the_user_forbade_sending(self):
        v = sheet("Submit the form?", "OK")
        self.assertEqual(refused(self, lambda: resolve(click("OK"), FRAME, v, "Click OK, do not submit")), "read_only")
        self.assertEqual(resolve(click("OK"), FRAME, v, "Click OK").params["action"], "press")


class EditorWords(unittest.TestCase):
    def test_opening_the_settings_file_is_no_request_to_change_it(self):
        self.assertFalse(editor.action_requested("Open settings.json in VS Code"))


class LookupWords(unittest.TestCase):
    def test_a_typographic_apostrophe_still_refuses_the_lookup(self):
        from live.lookup import requested
        for text in ("Don’t look it up online, what is the weather in Paris?",
                     "don’t search, what's the weather in Paris today?"):
            self.assertFalse(requested(text), text)
        self.assertTrue(requested("It isn’t sunny here, what is the weather in Paris today?"))

    def test_a_title_rule_matched_before_redaction_or_the_cut_hides_the_result(self):
        from live.sites import result_row
        class Denied:
            def hides(self, entry):
                return "forbidden" in entry["title"] or "alice@example.com" in entry["title"]
        for title in ("A" * 120 + " forbidden", "Mail from alice@example.com"):
            self.assertIsNone(result_row({"title": title, "url": "https://a.example/"}, Denied()), title)
        self.assertEqual(result_row({"title": "A" * 120 + " allowed", "url": "https://a.example/"}, Denied())[1], "A" * 110)


if __name__ == "__main__":
    unittest.main()
