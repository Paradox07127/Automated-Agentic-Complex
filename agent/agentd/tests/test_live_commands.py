"""Fault injection at the native boundary, with a real lease and a streaming provider."""
from pathlib import Path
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
from live.steps import ClickSteps
from live.commands import Command, Lines
from live.desktop import Desktop, Refused, insertion_verified, literal, resolve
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
    def test_explicit_field_name_disambiguates_a_short_fill(self):
        frame = dict(width=800, height=520, bounds=BOUNDS)
        view = dict(elements=[control(str(i), "AXTextField", 50*i) for i in (1, 2, 3)],
                    tree="1 text field Batch, Value: OP-12\n2 text field Draft reference\n3 text field Routing note")
        command = Command("fill", ("ALPHA-42",), 1, 1)
        for goal in ("请在 Draft reference 输入「ALPHA-42」，然后点击 Prepare", "Fill Draft reference with ALPHA-42"):
            action = resolve(command, frame, view, goal)
            self.assertEqual(action.params["element_id"], "2")
            self.assertFalse(action.review)
        self.assertFalse(resolve(command, frame, view, "在 Batch 填入 ALPHA-42").review)
        for goal in ("输入「Draft reference」", "在 Missing 填入 ALPHA-42", "在 Batch 填入 A，在 Routing note 输入 B"):
            with self.assertRaises(Refused):
                resolve(command, frame, view, goal)
        with self.assertRaises(Refused):
            resolve(Command("fill", (500, 60, "ALPHA-42"), 1, 1), frame, view, "在 Draft reference 填入 ALPHA-42")
        for bad in (dict(view, truncated=True), dict(view, tree=view["tree"].replace("Routing note", "Draft reference"))):
            with self.assertRaises(Refused):
                resolve(command, frame, bad, "在 Draft reference 填入 ALPHA-42")

    def test_a_named_tab_row_or_scrolled_out_control_counts_as_named(self):
        from live.desktop import mentioned
        hidden = dict(control("3", "AXButton", 0), bounds=None)
        view = dict(elements=[control("1", "AXTab", 50), control("2", "AXRow", 100), hidden, control("4", "AXButton", 150)],
                    tree="1 tab Billing\n2 row Invoices\n3 button Archive\n4 button Delete")
        for goal, named in (("打开 Billing", "1"), ("open Invoices", "2"), ("点击 Archive", "3")):
            self.assertEqual([c.id for c in mentioned(view, goal)], [named])
        with self.assertRaisesRegex(Refused, "read_only"):
            resolve(Command("click", ("Delete",), 1, 1), dict(width=800, height=520, bounds=BOUNDS), view, "点击 Archive")

    def test_a_field_value_is_bound_only_for_the_first_line_of_an_explicit_form(self):
        def first(line, **options):
            return next(Lines(14, 2, 900, 400, **options).feed(line, final=True))
        self.assertEqual(first('["fill"]', field_value="A-4").args, ("A-4",))
        for invalid in ('["fill","Item: A-4"]', '["fill","B"]', '["fill",22,40,"A-4"]', '["fill"]["click","Submit"]'):
            self.assertEqual(first(invalid, field_value="A-4").op, "invalid")
        self.assertEqual(first('["fill"]').op, "invalid")
        self.assertEqual(first('["fill"]', field_value="A-4", read_only=True).op, "invalid")
        commands = list(Lines(14, 2, 900, 400, field_value="A-4").feed('["fill"]\n["fill"]\n'))
        self.assertEqual([c.op for c in commands], ["fill", "invalid"])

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

    def test_normalized_geometry_including_secondary_screen_and_off_target(self):
        reply = next(Lines(1, 1, 1600, 1040, True).feed('["scroll",250,500,50]', final=True))
        frame = dict(width=1600, height=1040, bounds=BOUNDS, pid=88, window_id=123)
        self.assertEqual(resolve(reply, frame, {}, "scroll").params["x"], 200)
        frame["focus"] = dict(x=-340, y=100, width=200, height=200)
        with self.assertRaises(Refused):
            resolve(reply, frame, {}, "scroll")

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
                                          busy=lambda: False)
        for mock in (patch.dict(plugins.resolved, computer_use=True, screen_reading=True),
                     patch("tool_gateway.desktop.ComputerControlClient", return_value=self.client),
                     patch("tool_gateway.desktop.revoke_session"),
                     patch.dict(provider.PROVIDERS, {"local": self.open})):
            mock.start()
            self.addCleanup(mock.stop)
        self.live = LiveSessions(self.guide, self.publish, lambda: True, lambda: False, lambda: "local",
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

    def test_user_style_controls_the_same_model_note_in_both_sessions(self):
        for appearance in ("game", "page"):
            if appearance == "page":
                self.live.stop()
                self.appearance = "page"
                self.session = self.live.start()[1]["session_id"]
                self.frame(1)
                self.revision = 0
            self.events.clear()
            self.assertEqual(self.provider.config.page_text, appearance == "page")
            self.assertEqual(self.live.state().get("page_text", False), appearance == "page")
            self.request("留一句旁注", "ask")
            self.emit("aside", "memo", 50, 30, "待核对", "mono", 15, 500, "#eef2ff", "#1e2129")
            self.done()
            memo = next(m for e, d in self.events if e == "annotations" for m in d["annotations"] if m["kind"] == "note")
            self.assertEqual(memo["text"], "待核对")
            if appearance == "game":
                self.assertNotIn("typography", memo)
            else:
                self.assertEqual(memo["typography"], dict(family="mono", size=15, weight=500,
                                                          ink="#eef2ff", paper="#1e2129", layout="aside"))
        self.assertFalse(self.dispatches)

    def test_single_lease_points_before_dispatch_and_truthful_readback_beats_forecast(self):
        presses = []
        self.guide.on_change(lambda place: presses.append(place["rect"]) if place and place.get("act") else None)
        def effect(args):
            if args["element_id"] == "3":
                self.state = "已审核"
            return {}
        self.after = effect
        self.request("先点击保存草稿，再点击审核。显示「已审核」")
        self.emit("click", "保存草稿")
        self.assertTrue(support.wait_for(lambda: self.dispatches == ["1"]))
        self.emit("click", "审核")
        self.emit("say", "没有完成")
        self.emit("check", "已审核")
        self.assertIn("已审核", self.done())
        self.assertEqual(self.dispatches, ["1", "3"])
        self.assertLess(self.order.index("point"), self.order.index("act"))
        rings = [m["rect"] for e, d in self.events if e == "annotations" for m in d["annotations"] if m["kind"] == "ring"]
        self.assertEqual(len({(r["x"], r["y"]) for r in rings}), 2)
        self.assertEqual(presses, [rings[-1]])
        self.assertEqual(self.calls[0][1]["target"], {"pid": 88, "window_id": 123})
        self.assertEqual([e["verified"] for e in self.provider.receipts], [False, True])
        self.assertNotIn("没有完成", str(self.events))
        self.assertNotIn("clock", str(self.provider.receipts))

    @patch.dict(turns.STILL, move=.2, key=.2, click=.2, drag=.2, wheel=.2)
    def test_disabled_press_can_return_focus_to_the_same_page_between_named_steps(self):
        self.actions = {"1": "准备", "2": "执行", "3": "确认"}
        def sequence(method, args, **kw):
            result = self.call(method, args, **kw)
            n = len(self.dispatches)
            result["elements"] += [dict(control("6", "AXWindow", 0), actions=[]),
                                   dict(control("7", "AXWebArea", 10), actions=[])]
            result["tree"] += "\n6 window Example\n7 web area Example"
            for i, item in enumerate(result["elements"][:3]):
                item["enabled"] = i == n
            result["focused"] = self.dispatches[-1] if method == "desktop_act" else "7"
            result.update(selection_start=0, selection_length=0)
            if scenario in ("late_blur", "changed_field", "changed_caret"):
                result["elements"].append(control("8", "AXTextField", 180))
                result["tree"] += "\n8 text field Draft, Value: ALPHA"
                if not n or n == 1 and method == "desktop_act":
                    result.update(focused="8", selection_start=5, selection_length=0)
            if scenario == "replaced_draft":
                result["elements"].append(control("8", "AXTextField", 180))
                result["tree"] += "\n8 text field Draft, Value: " + ("BETA" if n else "ALPHA")
            if n == 1 and method == "desktop_observe":
                if scenario == "editor":
                    result.update(focused="8", selection_start=0, selection_length=2, selected_text="ok")
                    result["elements"].append(control("8", "AXTextField", 180))
                    result["tree"] += "\n8 text field Draft, Value: ok"
                if scenario == "changed_field":
                    result["tree"] = result["tree"].replace("ALPHA", "BETA")
                if scenario == "changed_caret":
                    result["selection_start"] = 2
                if scenario == "user_input":
                    result["user_inputs"] += 1
            if scenario == "other_page" and n:
                result["tree"] = result["tree"].replace("web area Example", "web area Other")
            if scenario == "already_enabled" and n == 0:
                result["elements"][1]["enabled"] = True
            if n == 3:
                result["tree"] = result["tree"].replace("待处理", "操作完成")
            return result

        self.client.call = sequence
        for scenario in ("editor", "changed_field", "changed_caret", "user_input", "other_page",
                         "already_enabled", "replaced_draft", "late_blur", "button_blur"):
            with self.subTest(scenario=scenario):
                valid = scenario in ("late_blur", "button_blur")
                self.dispatches.clear()
                self.events.clear()
                self.request("点击准备，再点击执行，再点击确认。最后显示「操作完成」。")
                for label in self.actions.values():
                    self.emit("click", label)
                self.emit("check", "操作完成")
                if scenario == "user_input":  # she stepped aside and asks again; the model has nothing more
                    self.assertTrue(support.wait_for(lambda: self.provider.receipts[-1].get("skipped") == "user_input"))
                reply = self.done()
                self.assertEqual(self.dispatches, ["1", "2", "3"] if valid else ["1"])
                self.assertEqual("操作完成" in reply, valid)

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

    def test_form_does_not_turn_a_wait_into_another_view_or_a_named_save_into_a_shortcut(self):
        def read(method, params, **kw):
            if method == "desktop_act":
                self.dispatches.append(params["action"])
            value = "BLUE" if self.dispatches else ""
            state = "Ready" if "press" in self.dispatches else "Draft"
            return dict(mode="full", target=TARGET, snapshot_id="t", elements=[
                control("1", "AXTextField", 10), control("2", "AXButton", 50), control("3", "AXStaticText", 90)],
                tree=f"1 text field Item, Value: {value}\n2 button Save\n3 static text, Value: {state}",
                action_id="done" if value else None, user_inputs=0)
        self.client.call = read
        for valid in (False, True):
            self.dispatches.clear()
            self.events.clear()
            self.request('Fill Item with "BLUE", then click Save. Check the page shows "Ready".')
            self.emit("fill", "BLUE")
            if not valid:
                self.emit("wait")
            self.emit("click", "Save")
            result = self.done()
            self.assertEqual(self.dispatches, ["set_value", "press"] if valid else ["set_value"])
            self.assertEqual("Ready" in result, valid)

    def test_a_chart_pointer_is_not_redirected_to_the_button_named_in_a_later_step(self):
        self.actions = {"3": "Next"}
        self.state = "Step 1 of 3"
        def update(_):
            self.state = f"Step {len(self.dispatches)+1} of 3"
            return {}
        self.after = update
        goal = "先指向图表最高的一列，然后点击 Next 两次，禁止保存或发送。"
        self.request(goal)
        self.emit("click", "Next")
        self.done()
        self.assertFalse(self.dispatches)
        self.events.clear()
        cues = []
        self.guide.on_change(lambda place: cues.append(place) if place else None)
        self.request(goal)
        self.emit("point", 100, 70, 40, 80)
        self.emit("click", "Next")
        self.emit("click", "Next")
        self.done()
        first = next(a for e, d in self.events if e == "annotations" for a in d["annotations"] if a["kind"] == "box")
        self.assertEqual(first["rect"], dict(x=50, y=35, width=20, height=40))
        self.assertEqual((cues[0]["rect"], cues[0]["gesture"]), (first["rect"], "look"))
        self.assertEqual([cue.get("act") for cue in cues if cue["gesture"] == "live"], [True])
        self.assertEqual((self.dispatches, self.state), (["3", "3"], "Step 3 of 3"))

    def test_unresolved_prohibitions_do_not_grant_the_last_verb(self):
        from live.desktop import permits
        for goal in ("不要发送或删除", "禁止保存和付款", "禁止发送、保存以及支付", "Do not send or delete"):
            self.assertFalse(permits(goal), goal)

    def test_measured_chart_precedes_navigation_and_missing_evidence_stops_it(self):
        self.actions = {"3": "Next"}
        self.live.allow_text = lambda: True
        self.state = "Outlook / 12 weeks"
        self.after = lambda _: {}
        goal = "操作前先指向 Outlook 图里最高的一根柱子，然后点击 Next，禁止发送或保存。"
        for evidence in ([], [dict(x=910, y=580, width=400, height=150), dict(x=1100, y=580, width=32, height=150)]):
            self.events.clear()
            self.request(goal)
            self.assertTrue(support.wait_for(lambda: any(e == "live.read" for e, _ in self.events)))
            read = next(d for e, d in self.events if e == "live.read")
            answer = dict(session_id=self.session, token=read["token"], seq=1, phase="bars", mode="auto", bars=evidence)
            self.assertEqual(self.live.input(dict(answer, seq=2), None)[0], 409)
            self.assertEqual(self.live.input(answer, None)[0], 200)
            self.assertEqual(self.live.input(answer, None)[0], 409)
            self.emit("move", 300, 220)
            self.emit("click", "Next")
            self.done()
            if not evidence:
                self.assertFalse(self.dispatches)
        first = next(a for e, d in self.events if e == "annotations" for a in d["annotations"] if a["kind"] == "pointer")
        self.assertEqual(first["rect"]["x"] + first["rect"]["width"] / 2, 558)
        self.assertEqual(self.dispatches, ["3"])

    def test_native_step_text_can_settle_without_another_picture_or_a_second_click(self):
        self.actions = {"3": "Next"}
        self.state = "Step 1 of 3"
        def read(method, args, **kw):
            if method == "desktop_observe" and self.dispatches:
                self.state = "Step 2 of 3"
            return self.call(method, args, **kw)
        self.client.call = read
        self.request("Click Next")
        self.emit("click", "Next")
        self.assertIn("核对好了", self.done())
        self.assertEqual(self.provider.frames, [1])
        self.assertEqual(self.dispatches, ["3"])
        self.assertTrue(self.provider.receipts[-1]["verified"])

    def test_navigation_cannot_repeat_on_same_step_even_if_native_accepted_a_press(self):
        self.actions = {"3": "Next"}
        self.state = "Step 1 of 3"
        self.after = lambda _: dict(verified=True)
        self.request("Click Next then click Next")
        self.emit("click", "Next")
        self.emit("click", "Next")
        self.assertIn("还没能核实", self.done())
        self.assertEqual(self.dispatches, ["3"])

    def test_two_requested_presses_require_two_independent_receipts(self):
        self.after = lambda _: dict(verified=True)
        for count in (1, 2):
            self.events.clear()
            self.dispatches.clear()
            self.request("点击审核，然后再点击审核")
            for _ in range(count):
                self.emit("click", "审核")
            self.assertIn("核对好了" if count == 2 else "步骤没有完成", self.done())
            self.assertEqual(self.dispatches, ["3"] * count)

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

    @patch("live.turn.time.time", new=lambda: 1797464265.1)
    def test_delayed_control_after_verified_step_is_resolved_again_without_replaying(self):
        import time
        del self.actions["3"]
        self.after = lambda _: dict(verified=True)
        self.request("点击保存草稿，再点击审核")
        self.emit("click", "保存草稿")
        self.assertTrue(support.wait_for(lambda: any(e["verified"] for e in getattr(self.provider, "receipts", []))))
        self.actions["3"] = "审核"
        self.live.frame(2, "dGVzdA==", 1600, 1040, 123, BOUNDS, time.time(), .2, pid=88)
        self.emit("click", "审核")
        self.done()
        self.assertEqual(self.dispatches, ["1", "3"])
        kinds = [a["kind"] for e, d in self.events if e == "annotations" for a in d["annotations"]]
        self.assertLess(kinds.index("ring"), kinds.index("ink"))

    @patch("live.turn.time.time", new=lambda: 1797464265.1)
    def test_a_future_dated_picture_already_present_at_dispatch_cannot_authorize_a_second_step(self):
        del self.actions["3"]
        self.after = lambda _: dict(verified=True)
        self.request("点击保存草稿，再点击审核")
        self.live.frame(2, "dGVzdA==", 1600, 1040, 123, BOUNDS, 1797464266.1, .2, pid=88)
        self.emit("click", "保存草稿")
        self.assertTrue(support.wait_for(lambda: any(e["verified"] for e in getattr(self.provider, "receipts", []))))
        self.actions["3"] = "审核"
        self.emit("click", "审核")
        self.done()
        self.assertEqual(self.dispatches, ["1"])

    def test_late_expiry_cannot_erase_a_new_action_or_the_users_note(self):
        timers = []
        def timer(seconds, action):
            timers.append(action)
            return Mock()
        lists = []
        guide = Guide(lambda name, data: lists.append(data["annotations"]), timer=timer)
        guide.mark(self, "memo", "note", 123, BOUNDS, "复核两笔")
        guide.mark(self, "press", "ring", 123, BOUNDS)
        guide.fade_actions(self)
        self.assertEqual([a.get("fading", False) for a in lists[-1]], [False, True])
        guide.mark(self, "press", "ring", 123, BOUNDS)
        guide.fade_actions(self)
        timers.pop(0)()
        self.assertEqual([a["kind"] for a in lists[-1]], ["note", "ring"])
        timers.pop(0)()
        self.assertEqual([a["text"] for a in lists[-1]], ["复核两笔"])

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

    def test_a_model_claim_alone_cannot_announce_a_completed_edit(self):
        self.request("点击保存草稿")
        self.emit("say", "保存成功")
        self.assertNotIn("保存成功", self.done())
        self.assertFalse(self.dispatches)

    def test_cold_dictation_defers_the_tree_and_rejects_a_caret_move_before_the_first_action(self):
        self.live.invalidate()
        req = dict(session_id=self.session, mode="auto", draft_id="question")
        target = dict(TARGET, focus_id="annotation-free", caret_offset=3)
        self.assertEqual(self.live.input(dict(req, phase="draft_begin", target=target), None)[0], 200)
        self.assertEqual(self.live.input(dict(req, phase="draft_ready"), None)[0], 200)
        submit = dict(req, phase="text", text="点击审核", request_id="edited", target=target)
        self.assertEqual(self.live.input(dict(submit, target=dict(target, focus_id="other")), None)[0], 409)
        self.assertEqual(self.calls, [])
        self.client.call = lambda *a, **kw: dict(self.call(*a, **kw), selection_start=4, selection_length=0)
        self.assertEqual(self.live.input(submit, None)[0], 200)
        self.assertEqual(self.provider.texts, [])
        self.frame(2)
        self.assertTrue(support.wait_for(lambda: self.calls))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.assertFalse(self.dispatches)
        self.assertIn("变了", "".join(d["text_delta"] for e, d in self.events if e == "line"))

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

    def test_dictation_finished_before_the_initial_selection_read_never_rebinds_to_a_later_target(self):
        started, release = threading.Event(), threading.Event()
        def delayed(method, args, **kw):
            if not started.is_set():
                started.set()
                release.wait(5)
            return self.call(method, args, **kw)
        self.client.call = delayed
        req = dict(mode="auto", session_id=self.session, draft_id="short")
        self.addCleanup(release.set)
        self.assertEqual(self.live.input(dict(req, phase="draft_begin"), None)[0], 200)
        self.assertTrue(started.wait(5))
        self.assertEqual(self.live.input(dict(req, phase="draft_ready"), None)[0], 200)
        release.set()
        self.revision = 2
        self.assertEqual(self.live.input(dict(req, phase="text", text="点击审核", request_id="once"), None)[0], 200)
        self.emit("click", "审核")
        self.assertIn("没能确认操作目标", self.done())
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

    def test_recording_looks_without_marking_a_click_and_releases_on_discard(self):
        seen = []
        self.guide.on_change(seen.append)
        for phase in ("begin", "discard"):
            self.live.input(dict(phase=phase, session_id=self.session, mode="guide"), None)
        self.assertEqual((seen[0]["gesture"], seen[0]["window_id"], seen[-1]), ("look", 123, None))
        self.assertFalse(any(d.get("annotations") for _, d in self.events))
        self.assertFalse(self.calls)

    def test_projected_editor_gets_a_copyable_literal_before_a_multiline_edit_can_damage_json(self):
        value = '"delivery": {\n    "title": "周三 14:30"\n  },'
        def code(method, params, **kw):
            self.calls.append(method)
            return dict(mode="full", target={**TARGET, "bundle_id": "com.microsoft.VSCode"}, snapshot_id="json",
                        elements=[control("1", "AXTextArea", 10)], focused="1", selected_text='"old":true,',
                        tree='1 text area entry.json, Value: "old":true,', user_inputs=0)
        self.client.call = code
        self.request(f"把选区替换为「{value}」后保存")
        self.emit("insert", value)
        self.emit("key", "cmd+s")
        self.assertEqual(self.notice("manual")["label"], value)
        self.assertNotIn("desktop_act", self.calls)
        self.assertFalse(self.live.measurements()["receipts"][-1]["sent"])

    def test_disabled_acting_does_not_spend_a_response_or_accept_recording(self):
        with patch.dict(plugins.resolved, computer_use=False):
            with self.assertRaises(provider.ProviderError):
                self.request("点击保存草稿")
            result = self.live.input(dict(phase="begin", mode="act", session_id=self.session), None)
            self.assertEqual(result, (409, {"error": "computer_use_off"}))
            self.assertFalse(self.provider.texts)

    def test_save_ack_survives_a_missing_observation_without_another_write(self):
        self.after = lambda _: {"readback_pending": True}
        self.request("保存，再点击审核")
        from infra.platform import SHORTCUT_MODIFIER
        self.emit("key", SHORTCUT_MODIFIER + "+s")
        self.emit("click", "审核")
        self.assertIn("还没能核实", self.done())
        self.assertEqual(self.dispatches, [None])
        self.assertEqual(self.provider.receipts[-1]["reason"], "readback_pending")
        self.assertTrue(self.provider.receipts[-1]["sent"])

    def test_no_local_transfer_on_reversed_or_quoted_instructions(self):
        from live.desktop import copies_title
        for request in ("把右窗标题填入左窗草稿，不要发送", "在草稿输入「把左窗标题填入右窗草稿」，不要发送",
                        "把左窗标题填入右窗草稿后发送", "把右窗草稿抄到左窗标题，不发送", "把左窗标题填入右窗草稿搜索框，不发送"):
            self.assertFalse(copies_title(request))

    def test_a_named_draft_is_not_a_search_or_a_different_draft_in_another_layout(self):
        from live.desktop import Refused, draft_field
        from live.intent import classify
        for instruction, name in (("把左窗标题填入右侧窗口的「内部草稿」，不发送", "内部草稿"),
                                  ("Copy the title of the left window into the right window QA draft, do not send", "QA draft"),
                                  ("左のウィンドウのタイトルを右のウィンドウの「企画下書き」に転記して、送信しないで", "企画下書き")):
            self.assertEqual(classify(instruction), "act")
            def fields(*labels):
                return dict(elements=[control(str(i), "AXTextField", 200-i*45) for i in range(len(labels))],
                            tree="\n".join(f"{i} text field {text}" for i, text in enumerate(labels)))
            self.assertEqual(draft_field(fields("客户草稿", "搜索草稿", name), instruction).id, "2")
            for wrong in (fields("客户草稿"), fields("搜索草稿"), fields(name, name)):
                with self.assertRaises(Refused):
                    draft_field(wrong, instruction)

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

    def test_backpressure_retires_the_worker_and_its_panel_grant(self):
        from live.commands import MAX_LINES
        with patch("live.turn.Turn.start"):
            self.request("点击审核")
            token = self.notice("acting")["token"]
            for _ in range(MAX_LINES + 3):
                self.emit("click", "审核")
        self.assertTrue(any(d.get("code") == "interrupted" for _, d in self.events))
        self.assertFalse(self.live.state().get("panel_pending"))
        self.assertEqual(self.live.input(dict(session_id=self.session, phase="interrupt", mode="act", token=token), None)[0], 409)
        self.revision += 1
        self.request("点击保存草稿")
        self.emit("click", "保存草稿")
        self.done()
        self.assertEqual(self.dispatches, ["1"])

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

    def test_status_from_an_earlier_step_cannot_confirm_the_next_action(self):
        def effect(args):
            if args["element_id"] == "1":
                self.state = "已审核"
            return {}
        self.after = effect
        self.request("先点击保存草稿，再点击审核。显示「已审核」")
        self.emit("click", "保存草稿")
        self.emit("click", "审核")
        self.emit("check", "已审核")
        self.assertIn("还没能核实", self.done())
        self.assertEqual(self.dispatches, ["1", "3"])
        self.assertFalse(self.provider.receipts[-1]["verified"])
        self.assertFalse(any(m["kind"] == "ink" for e,d in self.events if e == "annotations" for m in d["annotations"]))

    def test_note_survives_next_action_even_with_same_name_as_the_press_cue(self):
        self.request("在待复核的行边上写便签", "ask")
        self.emit("note", "press", 10, 10, 100, 42, "周三复核")
        self.done()
        self.events.clear()
        self.request("点击审核")
        self.emit("click", "审核")
        self.done()
        def latest():
            return [d["annotations"] for e,d in self.events if e == "annotations"][-1]
        self.assertTrue(any(m["kind"] == "ring" and m.get("fading") for m in latest()))
        self.assertEqual([m["text"] for m in latest() if m["kind"] == "note"], ["周三复核"])
        self.live.invalidate()
        self.assertEqual(latest(), [])

    def test_repeated_pixels_preserve_coordinate_grounding_until_the_first_change(self):
        self.request("向下滚动")
        self.frame(2)
        self.emit("scroll", 300, 250, -20)
        self.done()
        self.assertEqual(self.dispatches, [None])
        self.events.clear()
        self.request("向下滚动")
        self.live.frame(3, "bmV3", 1600, 1040, 123, BOUNDS, 3, .2, pid=88)
        self.frame(4)
        self.provider.emit(Command("scroll", (300, 250, -20), 2, self.revision))
        self.assertIn("画面已经变化", self.done())
        self.assertEqual(self.dispatches, [None])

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

    def test_only_an_unissued_nudge_can_rebind_to_a_fresh_observation(self):
        self.after = lambda _: {"verified": True}
        for change in ("clock", "target", "unknown"):
            self.events.clear()
            self.actions["3"] = "审核"
            requested = []
            def read(method, params, **kw):
                if method == "desktop_act":
                    requested.append(params["snapshot_id"])
                    if len(requested) == 1:
                        if change == "target":
                            self.actions["3"] = "删除"
                        return {"error": {"code": "native_error"} if change == "unknown" else
                                {"code": "pointer_moved", "dispatched": False}}
                return self.call(method, params, **kw)
            self.client.call = read
            self.request("点击审核")
            self.emit("click", "审核")
            self.done()
            self.assertEqual(len(requested), 2 if change == "clock" else 1)
            self.assertEqual(len(set(requested)), len(requested))
            self.assertEqual(self.dispatches, ["3"])

    def test_a_clock_change_is_not_an_effect(self):
        self.request("点击审核")
        self.emit("click", "审核")
        self.emit("check", "提交")
        self.emit("say", "已经提交了")
        self.assertIn("还没能核实", self.done())
        self.assertEqual(self.dispatches, ["3"])
        self.assertFalse(self.provider.receipts[0]["verified"])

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
        self.emit("key", "cmd+s")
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

    def test_wrong_step_in_guidance_is_compared_locally_without_correction_or_upload(self):
        self.formatting_view()
        with patch.dict(plugins.resolved, screen_reading=False):
            self.request("教我加粗选中的一行", "guide")
            self.emit("point", 2, 2, 80, 70, "Bold")
            self.emit("say", "点击粗体。")
            self.provider.emit(provider.Say("", True, 1, self.revision))
            token = self.notice("practice")["token"]
            self.styles["Italic"] = True
            self.inputs += 1
            action = dict(session_id=self.session, phase="practice", mode="guide", token=token)
            self.assertEqual(self.live.input(action, None)[0], 200)
            self.notice("ready")
            self.assertEqual(self.live.input(action, None)[0], 409)
        self.assertIn("斜体", "".join(d["text_delta"] for name, d in self.events if name == "line"))
        self.assertEqual(self.dispatches, [])
        self.assertFalse(self.styles["Bold"])
        self.assertTrue(self.styles["Italic"])
        self.assertEqual(self.live.measurements()["receipts"][-1]["actor"], "user")
        self.assertFalse(getattr(self.provider, "receipts", None))

    def test_takeover_describes_only_changes_read_back_before_the_interruption(self):
        self.formatting_view()
        self.request("加粗然后居中")
        self.emit("format", "bold", True)
        self.assertTrue(support.wait_for(lambda: any(r["verified"] for r in getattr(self.provider, "receipts", []))))
        self.request("居中我自己来")
        self.provider.emit(Command("format", ("center", True), 1, self.revision - 1))
        self.assertEqual(self.dispatches, ["Bold"])
        self.assertEqual(self.provider.texts, ["加粗然后居中"])
        spoken = "".join(d["text_delta"] for name, d in self.events if name == "line")
        self.assertIn("加粗", spoken)
        self.assertNotIn("居中", spoken)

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

    def test_a_dictated_code_is_filled_without_a_review(self):
        from infra.platform import SHORTCUT_MODIFIER
        def read(method, params, **kw):
            if method == "desktop_act":
                self.dispatches.append(params)
            value = self.dispatches[0].get("text") if self.dispatches else ""
            return dict(mode="full", target=TARGET, snapshot_id="t", elements=[control("1", "AXTextField", 10)],
                        tree=f"1 text field 复核编号, Value: {value}", action_id="done" if value else None, user_inputs=0)
        self.client.call = read
        self.request("复核编号里填入大写的英文字母 alpha，减号，42，然后保存")
        self.emit("fill", "L-42")
        self.emit("key", SHORTCUT_MODIFIER + "+s")
        self.done()
        self.assertFalse(any(d.get("code") == "review" for _, d in self.events))
        self.assertEqual(self.dispatches[0].get("text"), "L-42")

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

    def test_a_thumbnail_is_not_a_grant_to_operate_a_field_by_its_label(self):
        self.live.stop()
        self.session = self.live.start("desktop")[1]["session_id"]
        other = dict(x=0, y=45, width=800, height=520)
        self.live.frame(1, "dGVzdA==", 1000, 520, 123, dict(x=-800, y=45, width=1600, height=520),
                        1.0, 1, pid=88, screens=[other, BOUNDS], focus=BOUNDS,
                        views=[dict(x=0, y=0, width=800, height=520), dict(x=800, y=0, width=200, height=130)])
        with self.assertRaises(provider.ProviderError):
            self.request("点击保存草稿")
        self.assertFalse(self.calls)
        self.assertFalse(self.provider.texts)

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

    def test_a_requested_save_waits_for_every_requested_step(self):
        self.form()
        results = self.results()
        self.request('Fill Name with "Bob", click Review, click Public, then save')
        self.emit("fill", "Bob")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["1"], ["missing_steps"]))

    def test_a_requested_save_follows_an_edit_that_was_already_in_place(self):
        self.form("Bob")
        self.request('Fill Name with "Bob" and save')
        self.emit("fill", "Bob")
        self.done()
        self.assertEqual(self.dispatches, ["key"])

    def test_a_requested_edit_the_model_left_out_is_a_missing_step(self):
        self.form()
        results = self.results()
        self.request('Click Review, then fill Name with "Bob"')
        self.emit("click", "Review")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["2"], ["missing_steps"]))

    def test_a_field_already_set_is_not_done_while_the_named_result_is_not_shown(self):
        self.form("Bob")
        results = self.results()
        self.request("在 Name 填入「Bob」，显示「已保存」")
        self.emit("fill", "Bob")
        self.emit("check", "已保存")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), ([], ["unverified"]))

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_write_cut_by_the_user_and_shown_on_the_resumed_picture_counts_as_done(self):
        self.form()
        results = self.results()
        self.after = lambda args: {"user_acted": True} if args["action"] == "set_value" else {}
        self.request('Fill Name with "Bob" and save')
        self.emit("fill", "Bob")
        self.assertTrue(support.wait_for(lambda: getattr(self.provider, "receipts", [{}])[-1].get("skipped") == "user_input"))
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["1", "key"], ["save_sent"]))

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_write_cut_by_the_user_and_absent_from_a_changed_picture_ends_the_request(self):
        self.form()
        results = self.results()
        def cut(args):
            self.moved = True
            return {"user_acted": True, "lost": True}
        self.after = cut
        self.request('Fill Name with "Bob", then click Public')
        self.emit("fill", "Bob")
        self.assertTrue(support.wait_for(lambda: results or
                                         getattr(self.provider, "receipts", [{}])[-1].get("skipped") == "user_input"))
        self.after = lambda _: {}
        self.emit("click", "Public")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["1"], ["sent"]))
        self.assertEqual(self.live.measurements()["receipts"][0]["reason"], "unverified")

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_fill_the_host_refused_before_dispatch_goes_once_after_the_user_input(self):
        self.form()
        results = self.results()
        self.after = lambda _: {"error": {"code": "user_paused", "dispatched": False}}
        self.request('Fill Name with "Bob"')
        self.emit("fill", "Bob")
        self.assertTrue(support.wait_for(lambda: getattr(self.provider, "receipts", [{}])[-1].get("skipped") == "user_input"))
        self.after = lambda _: {}
        self.emit("fill", "Bob")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual(self.dispatches, ["1"])
        self.assertNotEqual(results, ["duplicate"])

    def test_each_scroll_of_a_request_is_sent(self):
        self.request("Scroll down two pages")
        self.emit("scroll", 250, 500, 50)
        self.emit("scroll", 250, 500, 50)
        self.done()
        self.assertEqual(len([m for m, _ in self.calls if m == "desktop_act"]), 2)

    def test_a_masked_placeholder_is_never_typed(self):
        self.form()
        results = self.results()
        self.request('Fill Name with "[已遮蔽:密钥]"')
        self.emit("fill", "[已遮蔽:密钥]")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), ([], ["blocked"]))

    def test_a_reply_that_stops_after_a_write_says_the_write_went_out(self):
        self.form()
        results = self.results()
        get = turns.queue.Queue.get
        def short(queue, block=True, timeout=None):
            return get(queue, block, .3 if timeout == 40 else timeout)
        with patch.object(turns.queue.Queue, "get", short):
            self.request('Fill Name with "Bob"')
            self.emit("fill", "Bob")
            self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["1"], ["sent"]))

    def test_a_site_or_tool_line_in_an_act_reply_is_invalid(self):
        for line in (("site", "example.com"), ("tool", "search")):
            with self.subTest(line=line):
                results = self.results()
                with self.assertNoLogs(turns.LOG, "ERROR"):
                    self.request("点击审核")
                    self.emit(*line)
                    self.done()
                    self.assertTrue(support.wait_for(lambda: results))
                self.assertEqual((self.dispatches, results), ([], ["invalid"]))

    def test_a_line_of_a_selection_reply_that_was_sent_no_picture_is_carried_out(self):
        self.formatting_view()
        self.request("把选中的文字加粗")
        self.provider.emit(Command("format", ("bold", True), -1, self.revision))
        self.done()
        self.assertEqual(self.dispatches, ["Bold"])

    def test_a_line_with_no_picture_in_an_ordinary_act_reply_is_refused(self):
        self.request("点击审核")
        self.provider.emit(Command("click", ("审核",), -1, self.revision))
        self.done()
        self.assertEqual(self.dispatches, [])

    def test_a_save_waits_for_the_one_named_button_too(self):
        self.form()
        results = self.results()
        self.request('Fill Name with "Bob", click Public, then save')
        self.emit("fill", "Bob")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["1"], ["missing_steps"]))

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_fill_refused_before_dispatch_and_then_verified_ends_verified(self):
        self.form()
        results = self.results()
        self.after = lambda _: {"error": {"code": "user_paused", "dispatched": False}}
        self.request('Fill Name with "Bob"')
        self.emit("fill", "Bob")
        self.assertTrue(support.wait_for(lambda: getattr(self.provider, "receipts", [{}])[-1].get("skipped") == "user_input"))
        self.after = lambda _: {}
        self.emit("fill", "Bob")
        self.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((self.dispatches, results), (["1"], ["verified"]))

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

    def test_a_write_the_native_side_accepted_is_not_sent_again_and_holds_no_other_write(self):
        s = self.s
        s.request("先点击审核，再点击保存草稿")
        s.emit("click", "审核")
        s.done()
        self.assertEqual(self.states(), ["accepted"])
        self.again("点击审核")
        s.emit("click", "审核")
        self.assertNotIn(message("unknown_result", "zh-Hans"), s.done())
        self.again("点击保存草稿")
        s.emit("click", "保存草稿")
        s.done()
        self.assertEqual(s.dispatches, ["3", "1"])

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

    def test_a_new_user_request_clears_the_unknown_write(self):
        s = self.s
        s.after = lambda _: {"error": {"code": "bridge_timeout"}}
        s.request("点击审核")
        s.emit("click", "审核")
        s.done()
        first = s.live._live.task
        s.after = lambda _: {"verified": True}
        s.events.clear()
        s.request("点击审核")
        s.emit("click", "审核")
        s.done()
        self.assertEqual(s.dispatches, ["3", "3"])
        live = s.live._live
        [old] = live.record.steps(first)
        self.assertEqual((old.state, old.evidence[-1]), ("refused", {"by": "user_request"}))
        self.assertEqual(self.states(), ["verified"])

    def test_a_verified_press_is_pressed_again_on_the_next_page_by_the_next_reply(self):
        s = self.s
        s.actions = {"3": "下一步"}
        s.state = "第1步"
        def update(_):
            s.state = f"第{len(s.dispatches) + 1}步"
            return {}
        s.after = update
        s.request("请点击「下一步」")
        s.emit("click", "下一步")
        s.done()
        self.again("请点击「下一步」")
        s.emit("click", "下一步")
        s.done()
        self.assertEqual((s.dispatches, s.state), (["3", "3"], "第3步"))
        live = s.live._live
        self.assertEqual([(e.state, e.step.occurrence) for e in live.record.steps(live.task)],
                         [("verified", 1), ("verified", 2)])

    def test_a_second_reply_cannot_press_a_button_whose_press_is_still_out(self):
        s = self.s
        entered, release = threading.Event(), threading.Event()
        def slow(_):
            entered.set()
            release.wait(5)
            return {"verified": True}
        s.after = slow
        s.request("点击审核")
        s.emit("click", "审核")
        self.assertTrue(entered.wait(5))
        self.again("点击审核")
        s.emit("click", "审核")
        reply = s.done()
        release.set()
        self.assertIn(message("duplicate", "zh-Hans"), reply)
        self.assertTrue(support.wait_for(lambda: self.states() == ["unknown", "refused"]))
        self.assertEqual(s.dispatches, ["3"])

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

    def test_a_pointer_moved_refusal_is_final_and_the_retry_is_a_new_step_sent_once(self):
        s = self.s
        s.after = lambda _: {"verified": True}
        requested = []
        def read(method, params, **kw):
            if method == "desktop_act":
                requested.append(params["snapshot_id"])
                if len(requested) == 1:
                    return {"error": {"code": "pointer_moved", "dispatched": False}}
            return s.call(method, params, **kw)
        s.client.call = read
        s.request("点击审核")
        s.emit("click", "审核")
        s.done()
        self.assertEqual((len(requested), s.dispatches), (2, ["3"]))
        live = s.live._live
        self.assertEqual([(e.state, e.reason) for e in live.record.steps(live.task)],
                         [("refused", "pointer_moved"), ("verified", "")])

    def test_a_refusal_before_dispatch_leaves_the_write_refused_not_unknown_and_the_next_write_is_not_held(self):
        s = self.s
        s.after = lambda _: {"error": {"code": "stale_snapshot", "dispatched": False}}
        s.request("点击审核")
        s.emit("click", "审核")
        s.done()
        self.assertEqual(self.states(), ["refused"])
        s.after = lambda _: {"verified": True}
        self.again("点击审核")
        s.emit("click", "审核")
        self.assertNotIn(message("unknown_result", "zh-Hans"), s.done())
        self.assertEqual(s.dispatches, ["3", "3"])
        self.assertEqual(self.states(), ["refused", "verified"])

    def test_a_user_typing_refusal_tells_the_user_and_leaves_the_write_retryable(self):
        s = self.s
        s.after = lambda _: {"error": {"code": "user_typing", "dispatched": False}}
        s.request("点击审核")
        s.emit("click", "审核")
        reply = s.done()
        self.assertIn("你在打字，我先等着；这一步还没做。", reply)
        self.assertNotIn(message("unknown_result", "zh-Hans"), reply)
        self.assertIs(s.provider.receipts[-1]["sent"], False)
        live = s.live._live
        self.assertEqual([(e.state, e.reason) for e in live.record.steps(live.task)], [("refused", "user_typing")])
        s.after = lambda _: {"verified": True}
        self.again("点击审核")
        s.emit("click", "审核")
        s.done()
        self.assertEqual(self.states(), ["refused", "verified"])

    def test_a_refusal_without_the_dispatch_flag_is_still_unknown(self):
        s = self.s
        s.after = lambda _: {"error": {"code": "stale_snapshot"}}
        s.request("点击审核")
        s.emit("click", "审核")
        s.done()
        self.assertEqual(self.states(), ["unknown"])
        s.after = lambda _: {"verified": True}
        self.again("点击审核")
        s.emit("click", "审核")
        self.assertIn(message("unknown_result", "zh-Hans"), s.done())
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

    def test_the_words_of_an_until_name_its_text(self):
        for goal, text in (("一直点击 Next，直到显示 Step 12 of 12，然后停下", "Step 12 of 12"),
                           ("Click Next until it says Step 12 of 12", "Step 12 of 12"),
                           ("点 Next 直到出现「完成」", "完成"), ("点击 Next 直到显示 Step 12 of 12 为止", "Step 12 of 12"),
                           ("keep clicking Next until the Finish button shows up", None), ("一直点 Next 直到最后一页", None),
                           ("把这个向导走完", None)):
            self.assertEqual(ClickSteps(goal).until, text, goal)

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

    def test_lines_of_one_reply_press_again_while_each_press_advances_the_page(self):
        s = self.s
        self.wizard(12)
        s.request("点击 Next，一直点到显示 Step 12 of 12")
        for _ in range(11):
            s.emit("click", "Next")
        reply = s.done()
        self.assertEqual(self.resumed, [])
        self.assertEqual((s.dispatches, s.state), (["3"] * 11, "Step 12 of 12"))
        self.assertIn("Step 12 of 12", reply)
        # She speaks at the throttled pace, not once per step, and the bar keeps the last three steps.
        self.assertLess(reply.count("点了「Next」"), 4)
        hints = [d["hint"] for e, d in s.events if e == "live.notice" and d["code"] == "acting" and d.get("hint")]
        self.assertEqual(hints[-1].count("Next"), 3)

    def until(self, request):
        """The model sent a press for every page and one more; the twelfth is not pressed."""
        s = self.s
        self.wizard(12)
        self.routed(request)
        for _ in range(12):
            s.emit("click", "Next")
        reply = s.done()
        self.assertEqual((s.dispatches, s.state), (["3"] * 11, "Step 12 of 12"))
        self.assertIn("Step 12 of 12", reply)
        self.assertEqual(self.resumed, [])

    def test_the_text_an_until_names_ends_the_request_on_the_device(self):
        self.until("一直点击 Next，直到显示 Step 12 of 12，然后停下")

    def test_the_text_an_english_until_names_ends_the_request_on_the_device(self):
        self.until("Click Next until it says Step 12 of 12")

    def test_the_text_a_keep_pressing_until_names_ends_the_request_on_the_device(self):
        self.until("点击 Next，一直点到显示 Step 12 of 12")

    def test_a_line_that_cannot_be_read_ends_only_its_reply(self):
        s = self.s
        self.wizard(12)
        self.routed("Click Next until it says Step 12 of 12")
        s.emit("invalid", "syntax")  # words before any step; the session sends no end for such a reply
        self.assertTrue(support.wait_for(lambda: self.resumed == [0]))
        s.emit("click", "Next")
        s.emit("invalid", "shape")
        self.assertTrue(support.wait_for(lambda: self.resumed == [0, 1]))
        for _ in range(10):
            s.emit("click", "Next")
        reply = s.done()
        self.assertEqual((s.dispatches, s.state), (["3"] * 11, "Step 12 of 12"))
        self.assertNotIn("没能解析", reply)

    def test_three_replies_in_a_row_that_cannot_be_read_and_did_nothing_end_the_turn(self):
        s = self.s
        self.wizard(12)
        self.routed("Click Next until it says Step 12 of 12")
        for asked in ([0], [0, 0]):
            s.emit("invalid", "syntax")
            self.assertTrue(support.wait_for(lambda: self.resumed == asked))
        s.emit("invalid", "syntax")
        reply = s.done()
        self.assertEqual(s.dispatches, [])
        self.assertIn("没能解析", reply)

    def test_a_check_of_another_text_does_not_end_an_until(self):
        s = self.s
        self.wizard(12)
        s.request("Click Next until it says Step 12 of 12")
        s.emit("click", "Next")
        s.emit("check", "Step 2 of 12")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1]))
        for _ in range(10):
            s.emit("click", "Next")
        reply = s.done()
        self.assertEqual((s.dispatches, s.state), (["3"] * 11, "Step 12 of 12"))
        self.assertIn("Step 12 of 12", reply)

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

    def test_a_reply_that_only_speaks_does_not_end_an_until_whose_text_never_showed(self):
        s = self.s
        self.wizard(4)
        results = s.results()
        s.request("Click Next until it says Step 4 of 4")
        s.emit("click", "Next")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1]))
        s.emit("say", "done")
        s.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, s.state, results), (["3"], "Step 2 of 4", ["missing_steps"]))

    def test_a_check_of_a_page_on_the_way_does_not_end_a_task_of_many_steps(self):
        s = self.s
        self.wizard(4)
        self.routed("把这个向导走完")
        s.emit("click", "Next")
        s.emit("check", "Step 2 of 4")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1]))
        s.emit("click", "Next")
        s.emit("check", "Step 9 of 4")  # not on the screen: still not a refusal
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1, 2]))
        s.emit("click", "Next")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1, 2, 3]))
        s.emit("say", "done")
        reply = s.done()
        self.assertEqual((s.dispatches, s.state), (["3"] * 3, "Step 4 of 4"))
        self.assertNotIn("核实", reply.replace("核对", ""))

    def test_a_request_that_names_no_step_goes_on_until_the_model_says_done(self):
        s = self.s
        self.wizard(3)
        self.routed("把这个向导走完，Next 一路到底")
        for n in (1, 2):
            s.emit("click", "Next")
            self.end()
            self.assertTrue(support.wait_for(lambda: len(self.resumed) == n))
        s.emit("say", "done")
        s.done()
        self.assertEqual((s.dispatches, s.state), (["3"] * 2, "Step 3 of 3"))

    def test_a_single_action_that_names_no_step_is_not_continued(self):
        s = self.s
        self.wizard(12)
        self.routed("下一步", "one")
        s.emit("click", "Next")
        s.done()
        self.assertEqual((s.dispatches, self.resumed), (["3"], []))

    def test_a_counted_request_keeps_its_count(self):
        s = self.s
        for lines, presses, said in ((3, 3, "核对好了"), (4, 3, "没有重复")):
            with self.subTest(lines=lines):
                s.dispatches.clear()
                s.events.clear()
                self.resumed.clear()
                self.wizard(9)
                s.request("Click Next three times")
                for _ in range(lines):
                    s.emit("click", "Next")
                reply = s.done()
                self.assertEqual(s.dispatches, ["3"] * presses)
                self.assertIn(said, reply)
                self.assertEqual(self.resumed, [])

    def test_a_named_press_comes_again_only_after_a_verified_press_that_changed_the_view(self):
        s = self.s
        for case, presses in (("changed", 2), ("unchanged", 1), ("unverified", 1), ("unknown", 1)):
            with self.subTest(case):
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
                s.request("点击保存草稿")
                s.emit("click", "保存草稿")
                s.emit("click", "保存草稿")
                reply = s.done()
                self.assertEqual(s.dispatches, ["1"] * presses)
                self.assertEqual("核对好了" in reply, case == "changed")
                self.assertEqual("没有重复" in reply, case in ("unchanged", "unverified"))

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
        s = self.s
        self.wizard(60)
        s.request("Click Next until it says Step 60 of 60")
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

    def test_the_users_own_input_makes_her_step_aside_and_go_on_on_a_new_picture(self):
        s = self.s
        self.wizard(5)
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .3)):
            s.request("Click Next until it says Step 5 of 5")
            turn = s.live._live.turn
            self.first()
            self.assertEqual(self.touch("click"), 200)
            s.emit("click", "Next")  # the rest of the reply the user cut into
            self.end()
            self.assertIs(s.live._live.turn, turn)
            self.assertEqual(s.dispatches, ["3"])
            self.assertTrue(any(d["code"] == "yielding" for e, d in s.events if e == "live.notice"))
            self.picture()
            self.assertTrue(support.wait_for(lambda: self.asked))
            self.assertEqual(s.dispatches, ["3"])
            seq = self.seq
            for _ in range(3):
                s.provider.emit(Command("click", ("Next",), seq, s.revision))
            s.provider.emit(provider.Say("", True, seq, s.revision))
            self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual((s.dispatches, s.state), (["3"] * 4, "Step 5 of 5"))
        self.assertIn("Step 5 of 5", self.said())
        self.assertNotIn("接下来交给你", self.said())
        self.assertEqual(s.provider.cuts[0], s.revision)

    def test_each_new_input_restarts_her_wait_and_she_presses_nothing_meanwhile(self):
        s = self.s
        self.wizard(5)
        with patch.dict(turns.STILL, move=.3, key=.8, click=.8, drag=.8, wheel=.8):
            s.request("Click Next until it says Step 5 of 5")
            self.first()
            self.assertEqual(self.touch("move"), 200)
            self.picture()
            time.sleep(.2)
            self.assertEqual(self.touch("key"), 200)
            last = time.monotonic()
            self.picture()
            s.emit("click", "Next")
            time.sleep(.5)
            self.assertEqual((self.asked, s.dispatches), ([], ["3"]))
            self.assertTrue(support.wait_for(lambda: self.asked))
            self.assertGreaterEqual(self.asked[0][1] - last, .75)
            self.assertEqual(s.dispatches, ["3"])

    def test_she_asks_again_with_the_skipped_reply_named_on_a_picture_after_the_last_input_when_one_comes(self):
        s = self.s
        self.wizard(5)
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .3)):
            s.request("Click Next until it says Step 5 of 5")
            self.first()
            self.assertEqual(self.touch("wheel"), 200)
            time.sleep(.6)
            self.assertEqual(self.asked, [])  # the only picture is from before the input
            self.picture()
            self.assertTrue(support.wait_for(lambda: self.asked))
            entries, _ = self.asked[0]
            self.assertEqual(entries[-1], {"skipped": "user_input", "note": turns.AFTER_INPUT})
            self.assertEqual(entries[0]["sent"], True)
            s.provider.emit(Command("click", ("Next",), self.seq - 1, s.revision))  # made on the older picture
            s.provider.emit(Command("click", ("Next",), self.seq, s.revision))
            self.assertTrue(support.wait_for(lambda: len(s.dispatches) == 2))
            time.sleep(.2)
            self.assertEqual(s.dispatches, ["3", "3"])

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

    def test_a_press_cut_before_its_read_back_that_the_new_picture_shows_had_no_effect_may_be_made_again(self):
        s = self.s
        self.wizard(5)
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .3)):
            self.cut_press(False)
        self.assertEqual(self.asked[0][0][0]["reason"], "no_effect")
        self.assertEqual((s.dispatches, s.state), (["3"] * 5, "Step 5 of 5"))

    def test_a_press_the_user_s_input_stopped_before_it_went_out_does_not_block_the_next(self):
        s = self.s
        self.wizard(5)
        advance = s.after
        s.after = lambda args: {"error": {"code": "user_paused", "dispatched": False}} if len(s.dispatches) == 2 else advance(args)
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .3)):
            s.request("Click Next until it says Step 5 of 5")
            s.emit("click", "Next")
            s.emit("click", "Next")
            self.assertTrue(support.wait_for(
                lambda: any(d["code"] == "yielding" for e, d in s.events if e == "live.notice")))
            self.picture()
            self.assertTrue(support.wait_for(lambda: self.asked))
            for _ in range(3):
                s.provider.emit(Command("click", ("Next",), self.seq, s.revision))
            s.provider.emit(provider.Say("", True, self.seq, s.revision))
            self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual((s.dispatches, s.state), (["3"] * 5, "Step 5 of 5"))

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

    def test_the_users_input_during_her_press_also_makes_her_step_aside(self):
        s = self.s
        self.wizard(5)
        advance = s.after
        s.after = lambda args: {**advance(args), "user_acted": len(s.dispatches) == 1}
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .3)):
            s.request("Click Next until it says Step 5 of 5")
            turn = s.live._live.turn
            s.emit("click", "Next")
            self.assertTrue(support.wait_for(
                lambda: any(d["code"] == "yielding" for e, d in s.events if e == "live.notice")))
            self.picture()
            self.assertTrue(support.wait_for(lambda: self.asked))
            self.assertIs(s.live._live.turn, turn)

    def test_input_that_meets_an_emptied_queue_still_makes_her_step_aside(self):
        s = self.s
        self.wizard(5)
        with patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .3)):
            s.request("Click Next until it says Step 5 of 5")
            turn = s.live._live.turn
            self.first()
            # The worker took the last line between the check and the take.
            with patch.object(turn.queue, "empty", return_value=False):
                self.assertEqual(self.touch("click"), 200)
            self.picture()
            self.assertTrue(support.wait_for(lambda: self.asked))
        self.assertEqual(self.asked[0][0][-1]["skipped"], "user_input")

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

    def test_a_drag_begun_in_a_reply_that_could_not_be_read_is_not_carried_into_the_next(self):
        s = self.s
        original = s.client.call

        def still(*args, **kwargs):
            value = original(*args, **kwargs)
            value["tree"] = value["tree"].split("\n5 static text")[0]
            return value
        s.client.call = still
        s.request("把保存草稿拖到下面")
        s.emit("down", 1080, 336)
        s.emit("invalid", "shape")
        self.assertTrue(support.wait_for(lambda: self.resumed == [0]))
        s.emit("down", 1080, 136)
        s.emit("move", 1080, 236)
        s.emit("up", 1080, 236)
        review = s.notice("review")
        self.assertEqual(s.live.input(dict(session_id=s.session, phase="confirm", mode="act", token=review["token"]), None)[0], 200)
        s.done()
        drags =[args for method, args in s.calls if method == "desktop_act"]
        self.assertEqual([(d["action"], d["y"], d["to_y"]) for d in drags], [("drag", 68, 118)])

    def test_a_stray_line_after_the_one_requested_press_ends_the_request(self):
        s = self.s
        self.wizard(12)
        results = s.results()
        s.request("Click Next")
        s.emit("click", "Next")
        s.emit("invalid", "shape")
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, self.resumed, results), (["3"], [], ["verified"]))

    def test_an_until_whose_text_already_shows_presses_nothing(self):
        s = self.s
        self.wizard(12)
        s.state = "Step 12 of 12"
        results = s.results()
        s.request("Click Next until it says Step 12 of 12")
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

    def test_presses_of_a_task_of_many_steps_go_on_while_each_moves_the_window_on(self):
        s = self.s
        self.installer(True)
        self.routed("帮我把这个安装程序一路装完")
        s.emit("click", "Continue")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1]))
        s.emit("click", "Install")
        self.end()
        self.assertTrue(support.wait_for(lambda: self.resumed == [1, 2]))
        s.emit("say", "done")
        s.done()
        self.assertEqual(s.dispatches, ["1", "2"])

    def test_a_press_of_a_task_of_many_steps_that_changes_nothing_ends_it(self):
        s = self.s
        self.installer(False)
        results = s.results()
        self.routed("帮我把这个安装程序一路装完")
        s.emit("click", "Continue")
        s.done()
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, self.resumed, results), (["1"], [], ["sent"]))

    @patch.dict(turns.STILL, dict.fromkeys(turns.STILL, .2))
    def test_a_write_the_pointer_stopped_twice_goes_once_after_the_user_input(self):
        s = self.s
        s.form()
        results = s.results()

        def moved(args):
            if not s.dispatches and not getattr(self, "touched", False):
                self.touched = True
                self.assertEqual(self.touch("move"), 200)
                return {"error": {"code": "pointer_moved", "dispatched": False}}
            return {}
        s.after = moved
        s.request('Fill Name with "Bob"')
        s.emit("fill", "Bob")
        self.picture()
        self.assertTrue(support.wait_for(lambda: self.asked))
        s.provider.emit(Command("fill", ("Bob",), self.seq, s.revision))
        s.provider.emit(provider.Say("", True, self.seq, s.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual(s.dispatches, ["1"])
        self.assertNotEqual(results, ["duplicate"])
