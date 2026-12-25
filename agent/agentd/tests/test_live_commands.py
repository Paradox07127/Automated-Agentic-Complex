"""Fault injection at the native boundary, with a real lease and a streaming provider."""
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from types import MethodType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from character.guide import MARKS, Guide
from character_agent.integration import CharacterAgentController
from infra import plugins
from infra.platform import SHORTCUT_MODIFIER
from live import provider
from live.commands import Command, Lines
from live.desktop import Refused, View, resolve
from live.journal import Journal
from live.session import LiveSessions
from live import turn as turns
from live.turn import message
from test_live_session import ACT, ASK, FakeRouter, ScriptedSession, opens, window_view
from tool_gateway.computer_use import ComputerUseError
from tool_gateway.gateway import ToolGateway

BOUNDS = dict(x=-800, y=45, width=800, height=520)
TARGET = dict(pid=88, window_id=123, bounds=BOUNDS)


def control(identifier, role, y):
    return dict(element_id=identifier, role=role, enabled=True, actions=["AXPress"],
                bounds=dict(x=480, y=y, width=120, height=36))


class StreamParsing(unittest.TestCase):
    def test_never_dispatch_a_prefix_incomplete_or_unsupported_line(self):
        stream = Lines(41, 3, 900, 400)
        self.assertEqual(list(stream.feed('["insert","a\\n中')), [])
        self.assertEqual(list(stream.feed('文"]\n["click","Draft","send"]\n["unknown"]\n["key","return","none"]')),
                         [Command("insert", ("a\n中文",), 41, 3), Command("click", ("Draft",), 41, 3, "send"),
                          Command("invalid", (), 41, 3)])
        self.assertEqual(list(stream.feed("", final=True)), [])
        for invalid in ('I suggest ["click","Post","send"]', '["move",NaN,30]', '["key","cmd+cmd+s","none"]', '["click","Post"]', '["key","return"]',
                        '["ink","a",40,[[false,2],[10,30]]]', '["fill","x"]["click","Submit","send"]',
                        '["click",', '["scroll",10,300,900]', '["insert","\\udfff"]', "0" * 9000):
            self.assertEqual([c.op for c in Lines(1, 1, 100, 400).feed(invalid, final=True)], ["invalid"], invalid)

    def test_offset_and_scale_follow_the_large_view_and_never_click_a_thumbnail(self):
        main = dict(x=-1920, y=260, width=1920, height=1080)
        frame = dict(width=2400, height=1080, screens=[main, BOUNDS], pid=88, window_id=123,
                     views=[dict(x=0, y=0, width=1920, height=1080), dict(x=1920, y=390, width=480, height=300)],
                     focus=dict(x=-1820, y=300, width=1720, height=900))
        def action(x, y):
            return resolve(Command("scroll", (x, y, 4), 1, 1), frame, View())
        self.assertEqual(action(550, 450).params["x"], 450)
        self.assertEqual(action(550, 450).params["y"], 410)
        frame["focus"] = BOUNDS
        with self.assertRaises(Refused):
            action(2010, 512)

    def test_every_reading_of_a_request_or_a_window_stays_linear_on_a_long_text(self):
        code = """import time
from live import desktop, form, intent
n = 50000
for text in ("Click Cancel " * (n // 13), "点" * n, "a" * n, "x" + " " * n + "x", "，" * n, "显示「" + "x" * n, '"' + "x " * (n // 2),
             "先点A，" * (n // 5), "fill in the " * (n // 12), "在" * n, "cancel the " * (n // 11), "不" * n):
    for name, read in (("form", lambda: form.parse(text)), ("takes_over", lambda: intent.takes_over(text)),
                       ("no_view", lambda: intent.no_view(text)),
                       ("act", lambda: desktop.described(desktop.View(tree="0 window App\\n\\t1 button " + text, elements=[
                           dict(element_id=str(i), role=role) for i, role in enumerate(("AXWindow", "AXButton"))]), dict(action="press", element_id="1")))):
        start = time.process_time()
        read()
        assert time.process_time() - start < 1, (name, text[:30], time.process_time() - start)
print('linear')
"""
        result = subprocess.run([sys.executable, "-c", code], cwd=Path(__file__).resolve().parents[1],
                                text=True, capture_output=True, timeout=60, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)

class DesktopStream(unittest.TestCase):
    def setUp(self):
        self.events, self.dispatches, self.calls = [], [], []
        self.router, self.watch = FakeRouter(always=ACT), lambda params: {}
        self.state = "待处理"
        self.actions = {"1": "保存草稿", "2": "发送", "3": "审核"}
        self.guide = Guide(self.publish)
        self.client = SimpleNamespace(call=self.call, config=SimpleNamespace(socket_path="/nowhere"), session_id="isolated", timeout=3)
        self.aside = False

        def answer(method, args, **kw):
            if method == "desktop_watch":
                result = self.watch(args)
                self.aside = False
                return result
            if self.aside:
                raise ComputerUseError("user_paused", "synthetic", dispatched=False if method == "desktop_act" else None)
            result = self.client.call(method, args, **kw)
            self.aside = self.aside or result.get("user_acted") is True or result.get("error", {}).get("code") == "user_typing"
            return result
        shell = SimpleNamespace(config=self.client.config, session_id="isolated", timeout=3, call=answer)
        self.asked_for, self.times, self.judged = set(), 9, []

        def judge(purpose, instructions, evidence, **more):
            """The model that judges an act: the words ask for the effects asked_for, times times."""
            self.judged.append(evidence)
            read = evidence["screen"].get("control", "") + evidence["screen"].get("beside", "")
            effect = next((kind for word, kind in (("发送", "send"), ("付款", "pay"), ("永久删除", "delete"), ("删除", "delete"), ("Delete", "delete")) if word in read),
                          "save" if "保存" in read and "save" in evidence.get("told_not_to", ()) else evidence["she_says"])
            agreed = evidence["user_words"][-1].startswith("agreed: ")
            return {"value": {"effect": effect, "stated": agreed or effect in self.asked_for and sum(one["became"] == "done" for one in evidence["before"]) < self.times}}
        self.controller = SimpleNamespace(tools=ToolGateway(Mock(), computer_control=lambda: self.client.config), semantic=SimpleNamespace(run=judge),
                                          busy=lambda: False, server=SimpleNamespace(usage=None, _decision=Mock()))
        for method in ("judge_act", "_look_at_words"):
            setattr(self.controller, method, MethodType(getattr(CharacterAgentController, method), self.controller))
        for mock in (patch.dict(plugins.resolved, computer_use=True, screen_reading=True),
                     patch("tool_gateway.desktop.ComputerControlClient", return_value=shell),
                     patch("tool_gateway.desktop.revoke_session"),
                     patch.dict(provider.PROVIDERS, {"local": self.open})):
            mock.start()
            self.addCleanup(mock.stop)
        self.live = LiveSessions(self.guide, self.publish, lambda: False, lambda: "local",
                                 lambda: "zh-Hans", lambda: None, controller=lambda: self.controller,
                                 router=lambda key: self.router)
        self.session = self.live.start()[1]["session_id"]
        self.addCleanup(self.live.stop)
        self.frame(1)
        self.revision = 0
        self.after = lambda _: {}

    def frame(self, n, bounds=BOUNDS):
        self.live.frame(n, "dGVzdA==", 1600, 1040, 123, n, pid=88, **window_view(bounds, 1600, 1040))

    def open(self, config):
        self.provider = ScriptedSession(config)
        return self.provider

    def publish(self, name, data):
        self.events.append((name, data))

    def call(self, method, args, **kwargs):
        self.calls.append((method, args))
        result = {}
        if method == "desktop_act":
            self.dispatches.append(args.get("element_id"))
            result = dict(action_id="local", verified=False)
            result.update(self.after(args))
        rows = [f"{i} button {title}" for i, title in self.actions.items()]
        rows += [f"4 static text, Value: {self.state}", f"5 static text, Value: 12:01:07"]
        elements = [control(i, "AXButton", int(i)*50) for i in self.actions] + [control("4","AXStaticText",240),
            {**control("5", "AXStaticText", 10), "actions": []}]
        return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), elements=elements, tree="\n".join(rows),
                    user_inputs=0, **result)

    def request(self, text, mode="act", **extra):
        self.revision += 1
        result = self.live.input(dict(phase="text", session_id=self.session, mode=mode, text=text, **extra))
        if self.router.go.is_set():
            self.assertTrue(support.wait_for(lambda: (live := self.live._live) is None or not (live.waiting or live.routing)))
        return result

    def emit(self, op, *args):
        self.provider.emit(Command(op, args, 1, self.revision))

    def done(self):
        self.provider.emit(provider.Say("", True, 1, self.revision))
        self.assertTrue(support.wait_for(lambda: any(e == "live.notice" and d["code"] == "ready" for e,d in self.events)))
        return "".join(d["text_delta"] for e,d in self.events if e == "line")

    def form(self, value="", buttons=("Review", "Public")):
        """A Name field holding value, and two buttons. A dispatched fill writes its text."""
        self.field = value
        def read(method, args, **kw):
            self.calls.append((method, args))
            result = {}
            if method == "desktop_act":
                result = dict(action_id="local", verified=False, **self.after(args))
                if not result.get("error"):
                    self.dispatches.append(args.get("element_id") or args["action"])
                    if "text" in args:
                        self.field = args["text"]
            elements = [control("1", "AXTextField", 10), control("2", "AXButton", 60), control("3", "AXButton", 110)]
            rows = [f"1 text field Name, Value: {self.field}", *(f"{n} button {title}" for n, title in enumerate(buttons, 2))]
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

    def test_wizard_rebinds_next_after_real_progress(self):
        self.actions = {"3": "下一步"}
        def update(_):
            self.state = f"第{len(self.dispatches) + 1}步"
            return {}
        self.state = "第1步"
        self.after = update
        self.request("请点击「下一步」两次", request_id="wizard")
        self.emit("click", "下一步")
        self.emit("click", "下一步")
        self.assertIn("核对好了", self.done())
        self.request("请点击「下一步」两次", request_id="wizard")
        self.assertEqual((self.dispatches, self.state), (["3", "3"], "第3步"))
        self.assertEqual([r["verified"] for r in self.provider.receipts], [True, True])

    def test_a_dictated_form_is_carried_out_here_and_no_model_or_router_gets_its_value(self):
        for goal, buttons, dispatches in (
                ('Fill Name with "BLUE", then click Review. Check the page shows "Ready".', ("Review", "Public"), ["1", "2"]),
                ("在Name填入「BLUE」，点击发送，最后显示「Ready」。", ("发送", "Public"), ["1", "2"]),
                ('Fill Item with "BLUE", then click Review. Check the page shows "Ready".', ("Review", "Public"), [])):
            with self.subTest(goal=goal):
                self.events.clear()
                self.dispatches.clear()
                self.form(buttons=buttons)
                plain = self.client.call

                def ready(method, args, **kw):
                    view = plain(method, args, **kw)
                    if len(self.dispatches) == 2:
                        view["elements"].append(dict(control("4", "AXStaticText", 200), actions=[]))
                        view["tree"] += "\n4 static text, Value: Ready"
                    return view
                self.client.call = ready
                results = self.results()
                self.request(goal, "auto")
                self.assertTrue(support.wait_for(lambda: results))
                self.assertEqual((self.dispatches, results), (dispatches, ["verified" if dispatches else "not_found"]))
                self.assertFalse(any(d.get("code") == "review" for _, d in self.events))
        self.assertEqual((self.provider.texts, self.router.calls), ([], []))

    def page(self, role, value="", takes=("set_value", "insert_text"), label="Name"):
        """A page with one field that takes text only by the actions in takes; what was done, in order."""
        done, field = [], dict(value=value, selected=False)

        def read(method, args, **kw):
            self.calls.append((method, args))
            result = {}
            if method == "desktop_act":
                done.append(args["action"])
                result = dict(action_id="local", verified=False)
                if args["action"] == "key":
                    field["selected"] = args["key"] == "a"
                elif args["action"] in takes:
                    field["value"] = args["text"].replace("\n", "\\n") if args["action"] == "set_value" or field["selected"] else \
                        field["value"] + args["text"].replace("\n", "\\n") + "\\n"
                elif args["action"] in self.refused:
                    return dict(error=dict(code="action_refused"))
            # A page may number its controls anew once it changed.
            n = str(10 + len(done))
            tree = f"1 window Form\n\t2 web area Form\n\t\t{n} {role[2:].replace('Text', 'text ').lower()} {label}, Value: {field['value']}"
            return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), elements=[control(n, role, 10)], tree=tree, user_inputs=0, **result)
        self.client.call = read
        return done

    def test_a_field_of_a_page_that_leaves_or_refuses_a_set_text_is_typed_into(self):
        for role, value, takes, refused, expected in (
                ("AXTextField", "", ("set_value",), (), ["set_value"]),
                ("AXTextField", "", ("insert_text",), (), ["set_value", "key", "insert_text"]),
                ("AXTextField", "", ("insert_text",), ("set_value",), ["set_value", "key", "insert_text"]),
                ("AXTextField", "Ada", ("insert_text",), (), ["set_value", "key", "insert_text"]),
                ("AXTextArea", "", ("insert_text",), (), ["insert_text"]),
                ("AXTextArea", "", ("set_value",), ("insert_text",), ["insert_text", "set_value"])):
            with self.subTest(role=role, value=value, takes=takes, refused=refused):
                self.events.clear()
                self.refused = refused
                done, text = self.page(role, value, takes), "Bob\nExample" if role == "AXTextArea" else "Bob"
                self.request("把名字填成 Bob", "auto")
                self.emit("fill", text)
                self.done()
                self.assertEqual((done, self.provider.receipts[-1]["verified"]), (expected, True))

    def test_a_field_that_took_other_text_is_not_written_again(self):
        self.refused = ()
        done = self.page("AXTextField")
        plain = self.client.call

        def masked(method, args, **kw):
            view = plain(method, args, **kw)
            view["tree"] = view["tree"].replace("Value: Bob", "Value: B-ob")
            return view
        self.client.call = masked
        self.request("把名字填成 Bob", "auto")
        self.emit("fill", "Bob")
        self.done()
        self.assertEqual((done, self.provider.receipts[-1]["verified"]), (["set_value"], False))

    def test_a_dictated_form_still_asks_before_what_only_its_dialog_warns_of(self):
        self.form(buttons=("确定", "Public"))
        plain = self.client.call

        def warned(method, args, **kw):
            view = plain(method, args, **kw)
            view["elements"].append(dict(control("4", "AXStaticText", 200), actions=[]))
            view["tree"] = "9 sheet\n" + "\n".join("\t" + row for row in view["tree"].split("\n")) + \
                "\n\t4 static text, Value: 将永久删除 312 个文件，无法恢复"
            return view
        self.client.call = warned
        self.request("在Name输入「abc」，点确定，显示「完成」", "auto")
        self.assertIn("确定", self.notice("review")["label"])
        self.assertEqual(self.dispatches, ["1"])

    def test_the_model_decides_the_steps_of_an_ordinary_request(self):
        for goal, steps in (("点右上角的齿轮", ("设置",)), ("click the gear icon", ("Settings",)), ("点取消", ("Cancel",)),
                            ("点击保存，如果弹出确认框就点确定", ("保存", "确定")), ("下一步", ("关闭提示", "下一步")),
                            ("Turn off Wi-Fi", ("Bluetooth", "Wi-Fi"))):
            with self.subTest(goal=goal):
                self.events.clear()
                self.dispatches.clear()
                self.actions = {str(i): title for i, title in enumerate(steps, 1)}
                self.after = lambda _: dict(verified=True)
                self.request(goal, "auto")
                self.assertTrue(support.wait_for(lambda: self.provider.texts[-1:] == [goal]))
                for title in steps:
                    self.emit("click", title)
                self.assertIn(message("verified", "zh-Hans"), self.done())
                self.assertEqual(self.dispatches, list(self.actions))
                self.assertFalse(any(d.get("code") == "review" for _, d in self.events))

    def test_a_step_in_a_web_page_and_a_setting_of_an_editor_are_ordinary_requests(self):
        for goal, route in (("刷新网页", ACT), ("网页往下滚", ACT), ("go back", ACT), ("帮我把 VS Code 的字体设置改大一点", ACT),
                            ("VS Code 设置在哪改字体", ASK)):
            with self.subTest(goal=goal):
                self.events.clear()
                self.dispatches.clear()
                self.router.always = route
                self.request(goal, "auto")
                self.assertTrue(support.wait_for(lambda: self.provider.texts[-1:] == [goal]))
                self.assertEqual(self.provider.mode, route["route"])
                self.emit("click", "审核")
                self.done()
                self.assertEqual(self.dispatches, ["3"] if route is ACT else [])

    def test_only_what_cannot_be_taken_back_and_the_user_did_not_say_gets_a_card(self):
        self.after = lambda _: dict(verified=True)
        for goal, asked, title, effect, card in (
                ("回一下这封邮件", "", "发送", "send", True), ("把这封邮件发出去", "send", "发送", "none", False),
                ("把这页弄完", "", "确认付款", "none", True), ("付款吧", "pay", "确认付款", "pay", False),
                ("整理一下这个文件夹", "", "删除", "delete", True), ("把这个文件删掉", "delete", "删除", "delete", False),
                ("把这个文件删掉", "delete", "发送", "none", True), ("把这页弄完", "", "→", "send", True),
                ("把这页弄完", "", "保存", "none", False)):
            with self.subTest(goal=goal, title=title):
                self.events.clear()
                self.dispatches.clear()
                self.actions, self.asked_for = {"1": title}, {asked}
                results = self.results()
                self.request(goal, "auto")
                self.provider.emit(Command("click", (title,), 1, self.revision, effect))
                if card:
                    self.confirm()
                self.provider.emit(provider.Say("", True, 1, self.revision))
                self.assertTrue(support.wait_for(lambda: results))
                self.assertEqual((self.dispatches, results), (["1"], ["verified"]))
                self.assertFalse(any(d.get("code") == "review" for _, d in self.events))

    def test_what_the_user_said_not_to_do_is_not_done(self):
        for ban, title in (("send", "发送"), ("save", "保存"), ("delete", "删除"), ("save", None)):
            with self.subTest(ban=ban):
                self.events.clear()
                self.actions, self.router.always = {"1": title or "x"}, dict(ACT, bans=[ban])
                self.asked_for = {ban}
                results = self.results()
                self.request("把这页弄好，那一步别做", "auto")
                self.emit(*(("click", title) if title else ("key", SHORTCUT_MODIFIER + "+s")))
                self.assertTrue(support.wait_for(lambda: results))
                self.assertEqual((self.dispatches, results), ([], ["forbidden"]))
                self.assertFalse(any(d.get("code") == "review" for _, d in self.events))

    def test_a_countdown_and_the_lines_around_do_not_stop_a_payment_the_user_asked_for_or_allowed(self):
        def pay(method, args, **kw):
            self.calls.append((method, args))
            acted = dict(action_id="local", verified=True) if method == "desktop_act" else {}
            self.dispatches += [args["action"]] if acted else []
            left = "14:%02d" % (59 - len(self.calls))
            return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), user_inputs=0, elements=[
                {**control("0", "AXWindow", 0), "actions": []}, {**control("1", "AXStaticText", 50), "actions": []}, control("2", "AXButton", 200)],
                tree=f"0 window 收银台\n\t1 static text, Value: 请在 {left} 内完成支付\n\t2 button 确认付款 ({left})", **acted)
        self.client.call = pay
        for self.asked_for in ({"pay"}, set()):
            with self.subTest(asked=self.asked_for):
                self.dispatches.clear()
                results = self.results()
                self.request("把这单付了", "auto")
                self.provider.emit(Command("click", (900, 220, "确认付款"), 1, self.revision, "pay"))
                if not self.asked_for:
                    self.confirm()
                self.assertTrue(support.wait_for(lambda: self.dispatches or results), self.events)
                self.assertEqual(self.dispatches, ["click"])
                self.done()
                self.events.clear()

    def test_a_send_whose_answer_was_lost_asks_in_the_next_request_whatever_the_words_say(self):
        def lost(_):
            raise ComputerUseError("bridge_timeout", "synthetic")
        self.after, self.asked_for = lost, {"send"}
        self.request("把这封邮件发出去", "auto")
        self.emit("click", "发送")
        self.done()
        self.assertEqual(self.dispatches, ["2"])
        self.events.clear()
        self.after = lambda _: dict(verified=True)
        self.request("继续", "auto")
        self.emit("click", "发送")
        self.assertIn("可能已经做过了", self.notice("review")["label"])
        self.assertEqual(self.dispatches, ["2"])

    def test_a_second_send_is_judged_with_the_one_already_done_for_the_same_words(self):
        self.after = lambda _: dict(verified=True)
        for goal, kind, title, times, card in (("把这封邮件发出去", "send", "发送", 1, True), ("给这三个人各发一句", "send", "发送", 3, False),
                                               ("把这一单付了，再把设置改好", "pay", "付款", 1, True)):
            with self.subTest(goal=goal):
                # Windows' clock stands for 16 ms: the acts of the request before must be older than this one.
                now = time.time()
                support.wait_for(lambda: time.time() > now)
                self.events.clear()
                self.dispatches.clear()
                self.actions, self.asked_for, self.times = {"1": title}, {kind}, times
                self.router.always = dict(ACT, when="instead")
                self.request(goal, "auto")
                self.emit("click", title)
                self.emit("click", title)
                if card:
                    self.assertIn(title, self.notice("review")["label"])
                else:
                    self.assertTrue(support.wait_for(lambda: len(self.dispatches) == 2))
                self.assertEqual(self.dispatches, ["1"] if card else ["1", "1"])
                self.assertEqual([(done["act"], done["effect"], done["became"]) for done in self.judged[-1]["before"]], [("press", kind, "done")])

    def test_what_is_pointed_out_before_a_click_shows_before_the_click(self):
        shown = []

        def pressed(_):
            shown.extend(a for a in [d for e, d in self.events if e == "annotations"][-1]["annotations"])
            return dict(verified=True)
        for op, args in (("move", (300, 900)), ("point", (260, 880, 80, 40, "最高的柱子"))):
            with self.subTest(op=op):
                self.events.clear()
                shown.clear()
                self.after = pressed
                self.request("指出最高的柱子，再点审核", "auto")
                self.emit(op, *args)
                self.emit("click", "审核")
                self.done()
                self.assertTrue([a for a in shown if a["rect"]["y"] > 400], shown)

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

    @patch.object(turns, "FRESH_WAIT", .05)
    def test_user_intervenes_between_steps_no_second_input(self):
        self.after = lambda _: {"user_acted": True}
        still = threading.Event()
        self.watch = lambda params: {} if not params or still.wait(3) else None
        self.request("点击保存草稿，然后点击审核")
        self.emit("click", "保存草稿")
        self.notice("yielding")
        self.emit("click", "审核")
        still.set()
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
        self.assertEqual(self.live.input(interrupt)[0], 200)
        self.emit("click", "审核")
        self.assertEqual(self.provider.receipts[-1], {"skipped": "user_takeover"})
        self.revision += 1
        self.request("点击审核")
        self.assertEqual(self.live.input(interrupt)[0], 409)
        self.emit("click", "审核")
        self.done()
        self.assertEqual(self.dispatches, ["1", "3"])

    def test_disabled_acting_does_not_spend_a_response(self):
        with patch.dict(plugins.resolved, computer_use=False):
            with self.assertRaises(provider.ProviderError):
                self.request("点击保存草稿")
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

    def speak(self, text):
        draft = dict(session_id=self.session, mode="auto", draft_id=f"draft-{self.revision}")
        for phase in ("draft_begin", "draft_ready"):
            self.assertEqual(self.live.input(dict(draft, phase=phase))[0], 200)
        self.assertEqual(self.live.input(dict(draft, phase="text", text=text, request_id=draft["draft_id"]))[0], 200)
        self.revision = self.provider.revision

    def test_a_spoken_stop_phrase_stops_her_work_and_keeps_the_session(self):
        with patch("live.turn.Turn.start"):
            self.request("点击审核")
            self.speak("等等")
            self.assertIn("interrupted", [d["code"] for name, d in self.events if name == "live.notice"])
            self.request("点击审核")
            self.speak("停")
            self.assertTrue(self.live.state()["on"])
            self.speak("算了")
            self.assertTrue(self.live.state()["on"])
            self.assertIsNone(self.live._live.turn)
            self.speak("停")
            self.assertFalse(self.live.state()["on"])

    def notice(self, code):
        def find():
            return next((d for name, d in self.events if name == "live.notice" and d["code"] == code), None)
        self.assertTrue(support.wait_for(find), self.events)
        if code not in ("manual", "review"):
            return find()
        self.assertNotIn("label", find())
        self.assertNotIn("token", find())
        self.assertTrue(self.live.state()["panel_pending"])
        result = self.live.input(dict(session_id=self.session, phase="panel", mode="ask"))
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
        self.assertEqual(self.dispatches, [])
        self.assertEqual(self.live.input({**grant, "token": "old"})[0], 409)
        self.assertEqual(self.live.input({**grant, "text": "not a text field"})[0], 409)
        self.assertEqual(self.live.input(grant)[0], 200)
        self.assertEqual(self.live.input(grant)[0], 409)
        self.emit("click", "发送")
        self.done()
        self.assertEqual(self.dispatches, ["2"])

    def test_what_cannot_be_taken_back_on_the_screen_asks_whatever_her_engines_may_do_without_asking(self):
        self.after = lambda _: dict(verified=True)
        for approval_mode in ("ask", "auto", "all"):
            self.controller.settings = SimpleNamespace(snapshot=lambda: {"web_access": "off", "approval_mode": approval_mode})
            for title in ("发送", "付款", "删除"):
                with self.subTest(approval_mode, title=title):
                    self.events.clear()
                    self.actions = {"1": title}
                    self.request("把这一页弄好")
                    self.emit("click", title)
                    self.assertIn(title, self.notice("review")["label"])
                    self.assertEqual(self.dispatches, [])

    def test_a_request_to_be_asked_at_each_step_cards_an_ordinary_press_and_a_fill(self):
        def answered(phase, sent):
            review = self.notice("review")
            self.assertEqual(self.dispatches, [])
            self.assertEqual(self.live.input(dict(session_id=self.session, phase=phase, mode="act", token=review["token"]))[0], 200)
            self.done()
            self.assertEqual(self.dispatches, sent)

        self.actions, self.router.always = {"1": "保存"}, dict(ACT, each_step=True)
        self.request("先问我，再点保存", "auto")
        self.emit("click", "保存")
        answered("decline", [])
        for phase, sent in (("decline", []), ("confirm", ["1"])):
            with self.subTest(phase=phase):
                self.events.clear()
                self.form()
                self.request('Fill Name with "Ada", but ask me first', "auto")
                self.emit("fill", "Ada")
                answered(phase, sent)
        # The wish holds for the next requests of the session, until the user takes it back.
        for route, sent in ((ACT, []), (dict(ACT, each_step=False), ["1"]), (ACT, ["1", "1"])):
            self.events.clear()
            self.actions, self.client.call, self.router.always = {"1": "保存"}, self.call, route
            self.request("打开那张表，点保存", "auto")
            self.emit("click", "保存")
            if not sent:
                review = self.notice("review")
                self.live.input(dict(session_id=self.session, phase="decline", mode="act", token=review["token"]))
                self.dispatches.clear()
            self.done()
            self.assertEqual(self.dispatches, sent)

    def test_delegation_uses_only_the_users_request_and_no_screen_or_chat_history(self):
        goal, named = ("请在后台整理以下会议要点，整理前先问我，周五复盘，密码：" + word for word in ("hunter22secret", "[已遮蔽:密钥]"))
        self.controller.jobs = Mock()
        self.controller.jobs.store.get.return_value = {"state": "queued"}
        self.controller.submit_job = Mock(return_value={"job_id": "task", "title": named})
        self.router.always = {"route": "handoff", "view": False, "each_step": True}
        with patch.dict(plugins.resolved, personal_agent=True):
            self.request(goal, "auto")
            review = self.notice("review")
            self.assertIn(goal, review["label"])
            self.controller.submit_job.assert_not_called()
            confirm = dict(session_id=self.session, phase="confirm", mode="act", token=review["token"])
            self.live.input(confirm)
            self.notice("ready")
            self.assertEqual(self.live.input(confirm)[0], 409)
        self.assertEqual(self.controller.submit_job.call_args.args, (goal, goal, goal))
        asked = self.controller.submit_job.call_args.kwargs
        self.assertEqual(("conversation_id" in asked, asked["words_only"]), (False, True))  # told in the open conversation, reading none of it
        self.assertEqual(self.provider.texts, [])
        self.assertFalse(self.calls)
        self.live.job_updated("unrelated", "failed")
        self.live.job_updated("task", "succeeded")
        self.live.job_updated("task", "succeeded")
        lines = "".join(d["text_delta"] for name, d in self.events if name == "line")
        self.assertIn("「" + named + "」已交给后台", lines)
        self.assertEqual(lines.count("有结果了"), 1)
        self.assertNotIn("没完成", lines)

    def test_a_background_job_cannot_be_added_by_a_model(self):
        self.controller.submit_job = Mock()
        self.request("点击审核")
        self.emit("handoff")
        self.done()
        self.controller.submit_job.assert_not_called()

    def test_a_confirmed_review_rechecks_the_target(self):
        self.request("点击发送")
        self.emit("click", "发送")
        confirm = dict(phase="confirm", session_id=self.session, mode="act", token=self.notice("review")["token"])
        self.actions["2"] = "删除"
        self.assertEqual(self.live.input(confirm)[0], 200)
        self.done()
        self.assertFalse(self.dispatches)

    def test_the_card_of_a_point_click_names_the_control_under_the_point_not_the_models_words(self):
        def read(method, args, **kw):
            self.calls.append((method, args))
            return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), user_inputs=0,
                        elements=[control("1", "AXGroup", 50)], tree="1 group Delete")
        self.client.call = read
        self.request("打开这个菜单")
        self.provider.emit(Command("click", (1080, 136, "Continue"), 1, self.revision, "delete"))
        label = self.notice("review")["label"]
        self.assertIn("Delete", label)
        self.assertNotIn("Continue", label)

    def test_a_title_named_in_a_request_is_filled_in_the_front_window_and_never_sent(self):
        for goal in ("把左边的标题复制到右边", "Copy the title from the left window into the right one", "把左侧标题填入右侧草稿，不要发送"):
            with self.subTest(goal=goal):
                self.events.clear()
                self.dispatches.clear()
                self.provider.texts.clear()
                self.form(buttons=("Review", "发送"))
                self.router.always = dict(ACT, bans=["send"] if "不要发送" in goal else [])
                self.request(goal, "auto")
                self.assertTrue(support.wait_for(lambda: self.provider.texts))
                self.emit("fill", "季度回顾")
                if "不要发送" in goal:
                    self.emit("click", "发送")
                self.done()
                self.assertEqual((self.dispatches, self.field), (["1"], "季度回顾"))

    def confirm(self):
        """Approves the card that shows."""
        token = self.notice("review")["token"]
        self.events.clear()
        self.assertEqual(self.live.input(dict(session_id=self.session, phase="confirm", mode="act", token=token))[0], 200)

    def test_a_moving_key_repeats_and_return_does_not(self):
        self.form()
        read = self.client.call
        self.client.call = lambda *args, **kw: {**read(*args, **kw), "focused": self.focused}
        self.focused = "1"
        self.request("往下按三次")
        for _ in range(3):
            self.emit("key", "down")
        self.done()
        self.assertEqual(self.dispatches, ["key"] * 3)
        self.events.clear()
        self.dispatches.clear()
        results = self.results()
        self.request("按回车")
        self.emit("key", "return")
        self.emit("key", "return")
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["key"], ["duplicate"]))
        self.focused = None
        self.dispatches.clear()
        self.request("按回车")
        self.emit("key", "return")
        self.assertTrue(support.wait_for(lambda: len(results) == 2))
        self.assertEqual((self.dispatches, results[-1]), ([], "focus_unknown"))

    def test_the_same_text_goes_into_two_fields_but_not_twice_into_one(self):
        def read(method, args, **kw):
            self.calls.append((method, args))
            if method == "desktop_act":
                self.dispatches.append(args["element_id"])
            return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), user_inputs=0,
                        elements=[control("1", "AXTextField", 10), control("2", "AXTextField", 60)],
                        tree="1 text field Name\n2 text field Note",
                        **(dict(action_id="local", verified=True) if method == "desktop_act" else {}))
        self.client.call = read
        results = self.results()
        self.request('Type "Bob" in both fields')
        for y in (56, 156, 56):
            self.emit("fill", 1080, y, "Bob")
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["1", "2"], ["duplicate"]))

    def test_a_reply_keeps_its_first_marks_when_it_draws_more_than_stay_up(self):
        steps = []
        self.live.trace = lambda kind, trace, status, attrs: steps.append(attrs)
        def shown():
            return [a["text"] for a in [d for e, d in self.events if e == "annotations"][-1]["annotations"]]
        self.request("标注这些按钮", "ask")
        for n in range(MARKS + 2):
            self.emit("label", f"m{n}", 100, 60 * n + 10, 80, 30, f"第{n}")
        self.emit("label", "m0", 100, 10, 80, 30, "改过")
        self.emit("say", "看这里。")
        self.done()
        self.assertEqual(sorted(shown()), sorted(["改过", *(f"第{n}" for n in range(1, MARKS))]))
        self.assertEqual([s["reason"] for s in steps if s["stage"] == "ignored"], ["mark_limit"] * 2)
        self.request("再标一个", "ask")
        self.emit("label", "new", 100, 10, 80, 30, "新的")
        self.assertTrue(support.wait_for(lambda: "新的" in shown()))

    def test_a_masked_placeholder_is_never_typed(self):
        self.form()
        results = self.results()
        self.request('Fill Name with "[已遮蔽:密钥]"')
        self.emit("fill", "[已遮蔽:密钥]")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), ([], ["blocked"]))

    def test_an_app_excluded_by_one_of_its_names_is_not_opened_by_another(self):
        import tempfile
        from observation.blacklist import Blacklist
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        apps = [("Calculator", "/Applications/Calculator.app", "com.apple.calculator"),
                ("计算器", "/Applications/Calculator.app", "com.apple.calculator"),
                ("計算機", "/Applications/Calculator.app", "com.apple.calculator"),
                ("Notes", "/Applications/Notes.app", "com.apple.notes")]
        self.router.always = None
        for excluded in ("Calculator", "计算器", "計算機"):
            self.live.blacklist = Blacklist(Path(folder.name) / f"{excluded}.json")
            self.live.blacklist.add("app_names", excluded)
            for said, name in (("打开计算器", "计算器"), ("open Calculator", "Calculator"), ("計算機を開いて", "計算機")):
                with self.subTest(excluded=excluded, said=said):
                    results, self.router.always = self.results(), opens("app", name)
                    with patch("live.intent.applications", return_value=apps), patch("live.turn.launch") as launch:
                        self.request(said, "auto")
                        self.assertTrue(support.wait_for(lambda: results))
                    launch.assert_not_called()
                    self.assertEqual(results, ["blocked"])
            # Another app still opens.
            results, self.router.always = self.results(), opens("app", "Notes")
            with patch("live.intent.applications", return_value=apps), patch("live.turn.launch") as launch:
                self.request("open Notes", "auto")
                self.assertTrue(support.wait_for(lambda: results))
            launch.assert_called_once_with("/Applications/Notes.app", website=False)

    def test_a_question_after_a_step_is_asked_and_a_claimed_success_is_not_spoken(self):
        self.after = lambda _: dict(verified=True)
        for said, spoken in (("要哪个套餐？", True), ("保存成功了", False), ("done", False)):
            with self.subTest(said=said):
                self.events.clear()
                self.request("点击审核")
                self.emit("click", "审核")
                self.emit("say", said)
                self.assertEqual(said in self.done(), spoken)

    def test_what_she_says_without_acting_never_stands_as_done(self):
        for goal, said, asks in (("点击审核", "这个按钮是灰色的，点不了", False), ("点击审核", "要哪个套餐？", True),
                                 ("点击审核", "已完成。", False), ("帮我弄好这个窗口", "已打开设置。", False),
                                 ("帮我弄好这个窗口", "I clicked Review.", False)):
            with self.subTest(said=said):
                self.events.clear()
                self.request(goal, "auto")
                self.emit("say", said)
                spoken = self.done()
                self.assertTrue(spoken.startswith(said))
                self.assertEqual(spoken.endswith(message("no_action", "zh-Hans")), not asks)
        self.assertEqual(self.dispatches, [])

    def test_an_app_opens_only_for_a_request_that_names_it_and_asks_nothing_more(self):
        apps = [("System Settings", "/S.app", "s"), ("Notes", "/N.app", "n")]
        with patch("live.intent.applications", return_value=apps), patch("live.turn.launch") as launch:
            self.request("打开设置把深色模式关掉", "auto")
            self.assertTrue(support.wait_for(lambda: self.provider.texts))
            self.router.always = opens("app", "Notes")
            self.request("等等", "auto")
            self.request("把这个文件打开", "auto")
            self.assertTrue(support.wait_for(lambda: len(self.provider.texts) == 2))
        launch.assert_not_called()

    def test_every_code_the_shell_refuses_an_act_with_has_its_own_words(self):
        # No user can act on these: they mean a broken bridge or a bad command.
        internal = {"native_error", "unsupported", "invalid_text", "invalid_point", "invalid_scroll", "invalid_key",
                    "invalid_range", "image_too_large", "unknown_method"}
        source = "".join((Path(__file__).resolve().parents[3] / "app/electron/src" / name).read_text(encoding="utf-8")
                         for name in ("common/computer-control.ts", "main/control/host.ts"))
        codes = set(re.findall(r"new ControlError\('(\w+)'", source))
        codes |= set(re.findall(r"^  \w+: \['(\w+)', '\w+'\]", source, re.M))
        self.assertIn("elevated_window", codes)
        vague = {code for code in codes if message(code, "en") == message("unavailable", "en")}
        self.assertEqual(vague - internal, set())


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
            s.live.frame(self.seq, "dGVzdA==", 1600, 1040, 123, time.time(), pid=88, **window_view(BOUNDS, 1600, 1040))
            return {}
        s.after = advance

    def end(self):
        self.s.provider.emit(provider.Say("", True, 1, self.s.revision))

    def typing_refusals(self, count):
        """The Name form whose first count fills are refused because the user types in the bar."""
        s = self.s
        s.form()
        plain, refusals = s.client.call, [None] * count

        def call(method, args, **kw):
            if method == "desktop_act" and refusals:
                refusals.pop()
                return {"error": {"code": "user_typing", "dispatched": False}}
            return plain(method, args, **kw)
        s.client.call = call
        results = s.results()
        s.request('Fill Name with "Bob"')
        return results

    @patch.object(turns, "FRESH_WAIT", .05)
    def test_a_step_refused_while_the_user_types_goes_out_once_after_the_pause(self):
        s = self.s
        results = self.typing_refusals(2)
        for asked in range(3):
            self.picture()
            s.provider.emit(Command("fill", ("Bob",), self.seq, s.revision))
            if asked < 2:
                self.assertTrue(support.wait_for(lambda: len(self.asked) == asked + 1, timeout=5))
        s.provider.emit(provider.Say("", True, self.seq, s.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, results), (["1"], ["verified"]))

    def test_work_the_shell_says_is_the_users_now_ends_with_what_was_done(self):
        s = self.s
        self.typing_refusals(1)

        def watch(params):
            if params:
                raise ComputerUseError("user_paused", "synthetic")
            return {}
        s.watch = watch
        s.emit("fill", "Bob")
        self.assertTrue(support.wait_for(lambda: {"skipped": "user_takeover"} in getattr(s.provider, "receipts", [])[-1:]))
        self.assertEqual((s.dispatches, s.live._live.turn), ([], None))
        self.assertTrue(s.live.state()["on"])

    def test_more_steps_than_one_reply_holds_go_on(self):
        s = self.s
        s.form()
        plain = s.client.call

        def call(method, args, **kw):
            if method == "desktop_act":
                self.picture()
            return plain(method, args, **kw)
        s.client.call = call
        s.router.always = dict(ACT, steps="many")
        results = s.results()
        s.request("帮我把这些名字逐个填完", "auto")
        for n in range(1, 71):
            s.provider.emit(Command("fill", (str(n),), self.seq, s.revision))
            if n % 7 == 0:
                s.provider.emit(provider.Say("", True, self.seq, s.revision))
                self.assertTrue(support.wait_for(lambda: len(self.resumed) == n // 7 or results), results)
            else:
                self.assertTrue(support.wait_for(lambda: len(s.dispatches) == n or results), results)
        self.assertEqual((len(s.dispatches), results), (70, []))

    def test_only_a_question_or_a_reply_without_a_step_ends_a_task_of_many_steps(self):
        s = self.s
        self.wizard(9)
        s.router.always = dict(ACT, steps="many")
        for said in ("Clicked Next, which opens the license page.", "正在加载，需要等几秒。"):
            with self.subTest(said=said):
                self.resumed.clear()
                s.events.clear()
                s.request("Finish this setup", "auto")
                s.provider.emit(Command("click", ("Next",), self.seq, s.revision))
                s.provider.emit(Command("say", (said,), self.seq, s.revision))
                self.end()
                self.assertTrue(support.wait_for(lambda: self.resumed or not s.live._live.turn))
                self.assertTrue(self.resumed)
                s.provider.emit(Command("say", ("需要你先登录。",), self.seq, s.revision))
                self.assertTrue(s.done().endswith("需要你先登录。\n" + message("checked", "zh-Hans").format(n=1)))

    def test_a_task_of_many_steps_ends_with_how_many_were_checked(self):
        s = self.s
        s.router.always = dict(ACT, steps="many")
        for said, verified, spoken in (("done", True, "{checked}"), ("九步全部完成了", True, "九步全部完成了\n{checked}"),
                                       ("done", False, "{sent}\n{checked}"), ("九步全部完成了", False, "九步全部完成了\n{sent}\n{checked}")):
            with self.subTest(said=said, verified=verified):
                self.wizard(9)
                if not verified:
                    s.after = lambda _: self.picture() or {}
                self.resumed.clear()
                s.events.clear()
                s.request("把九步都做完", "auto")
                s.provider.emit(Command("click", ("Next",), self.seq, s.revision))
                self.end()
                self.assertTrue(support.wait_for(lambda: self.resumed))
                s.provider.emit(Command("say", (said,), self.seq, s.revision))
                self.assertTrue(s.done().endswith(spoken.format(
                    sent=message("sent", "zh-Hans"), checked=message("checked", "zh-Hans").format(n=int(verified)))), s.events)

    def test_a_step_that_only_cleared_the_way_is_followed_by_another_look(self):
        s = self.s
        self.wizard(9)
        for more in (False, True):
            with self.subTest(more=more):
                self.resumed.clear()
                results = s.results()
                s.request("下一步", "auto")
                s.provider.emit(Command("click", ("Next",), self.seq, s.revision))
                if more:
                    s.provider.emit(Command("more", (), self.seq, s.revision))
                self.end()
                self.assertTrue(support.wait_for(lambda: results or self.resumed))
                self.assertEqual((results, len(self.resumed)), ([], 1) if more else (["verified"], 0))

    def test_the_loop_has_no_cap_and_the_end_the_model_names_is_checked(self):
        s = self.s
        self.wizard(60)
        s.router.always = dict(ACT, steps="many")
        results = s.results()
        s.request("Click Next until it says Step 60 of 60", "auto")
        for n in range(1, 60):
            s.provider.emit(Command("click", ("Next",), self.seq, s.revision))
            self.end()
            self.assertTrue(support.wait_for(lambda: len(self.resumed) == n), results)
        s.provider.emit(Command("check", ("Step 60 of 60",), self.seq, s.revision))
        s.provider.emit(Command("click", ("Next",), self.seq, s.revision))  # one too many: the end shows
        self.end()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((len(s.dispatches), results), (59, ["verified"]))

    def test_steps_that_change_nothing_end_the_loop(self):
        s = self.s
        s.router.always = dict(ACT, steps="many")
        plain = s.client.call

        def switch(method, args, **kw):
            view = plain(method, args, **kw)
            view["elements"].append(control("9", "AXSwitch", 260))
            view["tree"] += "\n9 switch Wi-Fi, Value: 1"
            return view
        s.client.call = switch
        results = s.results()
        s.request("把设置都调好", "auto")
        for n in range(1, 4):
            if results:
                break
            s.provider.emit(Command("click", ("Wi-Fi", True), self.seq, s.revision))
            self.end()
            self.assertTrue(support.wait_for(lambda: len(self.resumed) == n or results))
        self.assertEqual((s.dispatches, len(self.resumed), results), ([], 1, ["already"]))

    def test_a_stop_phrase_during_the_loop_ends_it(self):
        s = self.s
        self.wizard(12)
        s.router.always = dict(ACT, steps="many")
        s.request("Click Next until it says Step 12 of 12", "auto")
        s.emit("click", "Next")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1]))
        s.speak("等等")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        s.provider.emit(Command("click", ("Next",), 1, s.revision - 1))
        self.assertEqual(s.dispatches, ["3"])
        self.assertTrue(s.live.state()["on"])

    def touch(self):
        """The user's own input while she acts, as the shell reports it."""
        s = self.s
        s.notice("acting")
        s.aside = True
        return s.live.input(dict(session_id=s.session, phase="aside", mode="act",
                                 token="character:" + s.live._live.turn.run_id))[0]

    def picture(self):
        """A new picture of the window, taken now."""
        self.seq += 1
        self.s.live.frame(self.seq, "dGVzdA==", 1600, 1040, 123, time.time(), pid=88, **window_view(BOUNDS, 1600, 1040))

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
        self.assertEqual(s.live.input(dict(req, phase="draft_begin", target=TARGET))[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor is not None))
        self.assertEqual(s.live.input(dict(req, phase="draft_ready"))[0], 200)
        self.assertEqual(s.live.input(dict(req, phase="text", text="输入「周三」", request_id="dictated", target=TARGET))[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.turn))
        turn = s.live._live.turn
        self.assertTrue(support.wait_for(lambda: turn.yields))
        focus[0] = "2"
        self.assertEqual(self.touch(), 200)
        self.picture()
        self.assertTrue(support.wait_for(lambda: results or self.asked))
        if self.asked:
            s.provider.emit(Command("insert", ("周三",), self.seq, turn.revision))
            s.provider.emit(provider.Say("", True, self.seq, turn.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, results), ([], ["target_changed"]))

    def test_a_step_on_another_display_goes_to_the_window_there(self):
        s = self.s
        far = dict(x=1000, y=0, width=1600, height=1040)
        window = dict(BOUNDS, x=1100)
        views = [dict(x=0, y=0, width=1600, height=1040), dict(x=1600, y=0, width=400, height=260)]
        plain = s.client.call

        def call(method, args, **kw):
            view = plain(method, args, **kw)
            pid = args.get("target", {}).get("pid")
            return dict(view, target=dict(pid=99, window_id=456, bounds=window)) if pid == 99 else view
        s.client.call = call
        s.live.frame(2, "dGVzdA==", 2000, 1040, 123, time.time(), pid=88, screens=[BOUNDS, far], views=views, focus=BOUNDS)
        results = s.results()
        s.request("click Review on the other display")
        s.provider.emit(Command("display", (2,), 2, s.revision))
        s.provider.emit(provider.Say("", True, 2, s.revision))
        self.assertTrue(support.wait_for(lambda: s.live.state().get("display") == far))
        s.live.frame(3, "dGVzdA==", 2000, 1040, 456, time.time(), pid=99, screens=[far, BOUNDS], views=views, focus=window,
                     chosen=True)
        self.assertTrue(support.wait_for(lambda: self.asked))
        s.provider.emit(Command("click", ("审核",), 3, s.revision))
        s.provider.emit(provider.Say("", True, 3, s.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        acted = next(args for method, args in s.calls if method == "desktop_act")
        self.assertEqual(acted["element_id"], "3")
        self.assertEqual([args["target"]["pid"] for method, args in s.calls if method == "desktop_observe" and "target" in args][-1], 99)
        s.live.stop()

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
        self.assertEqual(self.touch(), 200)
        self.picture()
        self.assertTrue(support.wait_for(lambda: self.asked))
        s.provider.emit(Command("key", (SHORTCUT_MODIFIER + "+s",), self.seq, s.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, results), (["1"], ["target_changed"]))
