"""End-to-end decisions at native, review, browser, recognition and trace boundaries."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
import test_live_commands as fixtures
from infra.platform import SHORTCUT_MODIFIER
from infra.store import open_store
from live import editor, provider, sites, tables
from live.commands import Command, Lines
from live.desktop import Refused, check_intent, same_document_after_edit
from live.effects import Effects
from live.intent import classify, destination
from live.routes import _input
from traces.trace_store import TraceStore


class ConsentAndEffects(unittest.TestCase):
    def fixture(self):
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        return s

    def test_question_and_quoted_verb_do_not_grant_a_click(self):
        s = self.fixture()
        for text in ("点击审核有什么作用", "点击审核有什么作用？", "点击审核会怎样", "点击审核的后果",
                     "What happens if I click Review", "How can I click Review?", "Don’t click Review",
                     "审核をクリックしないで", "クリックするとどうなる", "请解释“点击审核”", "我自己来，别动"):
            with self.subTest(text=text):
                self.assertNotEqual(classify(text), "act")
                self.assertIsNone(destination(text))
                if "自己来" not in text:
                    s.events.clear()
                    s.request(text, "auto")
                    s.emit("click", "审核")
                    s.done()
        self.assertEqual(s.dispatches, [])
        s.events.clear()
        s.request("点击审核", "auto")
        s.emit("click", "审核")
        s.done()
        self.assertEqual(s.dispatches, ["3"])

    def test_delimiters_are_data_and_negation_only_grants_the_requested_edit(self):
        for text in ("请替换为「怎么做？不要发送」并保存", "Type \"Should I save?\" and save", "「どこですか」を入力して"):
            self.assertEqual(classify(text), "act", text)
        for text in ("请把选区改为「晚安」，但不保存", 'Replace the selection with "hello" without saving',
                     "输入「保存并发送」，不要点保存", "保存せずに入力して"):
            with self.subTest(text=text):
                check_intent(Command("insert", ("x",), 1, 1), text)
                with self.assertRaises(Refused):
                    check_intent(Command("key", (SHORTCUT_MODIFIER + "+s",), 1, 1), text)
                self.assertFalse(Effects(text).save)

    def test_separate_navigation_survives_a_compound_restriction_on_saving_and_sending(self):
        for text in ("点击 Next 两次。到 Step 3 of 3 后停止。禁止发送或保存。",
                     "Click Next twice, do not save or send.", "Click Next twice without sending or saving."):
            self.assertEqual(classify(text), "act", text)
            check_intent(Command("click", ("Next",), 1, 1), text)
            for op, args in (("click", ("Send",)), ("click", ("Save",)), ("click", ("Back",)),
                             ("click", (23, 32, "Next")), ("key", (SHORTCUT_MODIFIER + "+s",)),
                             ("key", ("return",))):
                with self.assertRaises(Refused):
                    check_intent(Command(op, args, 1, 1), text)
        self.assertNotEqual(classify("禁止发送或保存。"), "act")
        self.assertNotEqual(classify("不要点 Next，禁止保存或发送。"), "act")

    def test_settings_and_conditional_instructions_are_not_app_launches(self):
        for text in ("Please help me open the feature in my editor", "Please modify the settings when starting the editor",
                     "I want to make the panels appear when debugging", "Configure a setting in VS Code"):
            self.assertIsNone(destination(text))
            self.assertEqual(classify(text), "act")
        self.assertEqual(classify("When should I click Apply"), "ask")
        self.assertIsNone(destination("请打开工具会发生什么"))

    def test_styles_streaming_before_final_speech_still_follow_the_final_order(self):
        s = self.fixture()
        s.formatting_view()
        read, seen = s.client.call, []
        def observed(method, params, **kw):
            if method == "desktop_observe":
                seen.append(method)
            return read(method, params, **kw)
        s.client.call = observed
        def voice(phase, **kwargs):
            payload = dict(session_id=s.session, mode="act", phase=phase, **kwargs)
            self.assertEqual(s.live.input(payload, None)[0], 200)
        voice("begin")
        s.revision += 1
        self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor))
        voice("pcm", pcm="AAAA" * 1800)
        voice("commit")
        s.emit("format", "bold", True)
        s.emit("format", "center", True)
        self.assertTrue(support.wait_for(lambda: len(seen) >= 3))
        self.assertEqual(s.dispatches, [])
        s.provider.emit(provider.Transcript("请把选中的文字先居中，再加粗", "act", s.revision))
        s.done()
        self.assertEqual(s.dispatches, ["Align Center", "Bold"])
        self.assertTrue(all(r["verified"] for r in s.live.measurements()["receipts"]))

    def test_unordered_styles_are_applied_in_requested_order_only(self):
        s = self.fixture()
        s.formatting_view()
        s.request("请把选中标题居中，然后加粗。", "auto")
        s.emit("format", "bold", True)
        s.emit("format", "center", True)
        s.done()
        self.assertEqual(s.dispatches, ["Align Center", "Bold"])

    def test_missing_effect_cannot_be_called_complete(self):
        s = self.fixture()
        s.formatting_view()
        s.request("请把选中标题先居中，再加粗，最后保存。", "auto")
        s.emit("format", "center", True)
        s.emit("key", SHORTCUT_MODIFIER + "+s")
        s.done()
        self.assertEqual(s.dispatches, ["Align Center"])
        self.assertEqual(s.live._live.turn, None)
        self.assertFalse(s.styles["Bold"])
        self.assertNotIn("已经核对好", str(s.events))

    def test_rebinding_is_only_for_a_unique_unchanged_document(self):
        def view(i, title="Release notes", value="abc", index=3, inputs=1):
            return dict(target=fixtures.TARGET, focused=i, elements=[fixtures.control("0", "AXWindow", 4),
                        fixtures.control(i, "AXTextArea", 80)], selection_start=index, selection_length=0,
                        tree=f"0 window {title}\n{i} text area Input, Value: {value}", user_inputs=inputs)
        before = view("11")
        self.assertTrue(same_document_after_edit(before, view("12")))
        for other in [view("12", title="Other"), view("12", value="edit"), view("12", index=1),
                      view("12", inputs=2), dict(view("12"), truncated=True)]:
            self.assertFalse(same_document_after_edit(before, other))
        another = view("12")
        another["elements"].append(fixtures.control("13", "AXTextArea", 80))
        another["tree"] += "\n13 text area Input, Value: abc"
        self.assertFalse(same_document_after_edit(before, another))

    def test_required_save_after_verified_insert_is_never_replayed(self):
        s = self.fixture()
        state = ["Draft"]
        def call(method, params, **_):
            if method == "desktop_act":
                s.dispatches.append(params["action"])
                if params["action"] == "insert_text":
                    state[0] = params["text"]
            i = "1" if state[0] == "Draft" or method == "desktop_act" else "2"
            return dict(mode="full", target=fixtures.TARGET, snapshot_id="id", user_inputs=0,
                        focused=i, action_id="reply" if method == "desktop_act" else None,
                        tree=f"0 window Current\n{i} text area Input, Value: {state[0]}",
                        elements=[fixtures.control("0", "AXWindow", 0), fixtures.control(i, "AXTextArea", 50)],
                        selected_text="Draft" if state[0] == "Draft" else "",
                        selection_start=0, selection_length=5 if state[0] == "Draft" else 0)
        s.client.call = call
        s.request("请把选中内容替换为「正文」并保存文件", "auto")
        s.emit("insert", "正文")
        final = s.done()
        self.assertEqual(s.dispatches, ["insert_text", "key"])
        self.assertIn("还需确认", final)

    def test_guide_checks_do_not_hide_explanation_and_clarification_is_visible(self):
        s = self.fixture()
        s.request("请教我怎么编辑", "auto")
        s.emit("say", "打开文件菜单。")
        s.emit("check", "保存")
        reply = s.done()
        self.assertIn("打开文件菜单", reply)
        self.assertNotIn("我没动手", reply)
        s.events.clear()
        s.request("请编辑这份草稿", "auto")
        s.emit("say", "请先选择要改的段落。")
        self.assertIn("请先选择", s.done())
        self.assertFalse(s.dispatches)

    def test_trace_store_records_syntax_and_status_but_no_text_or_command_arguments(self):
        s = self.fixture()
        with tempfile.TemporaryDirectory() as tmp:
            db = open_store(Path(tmp) / "agentd.sqlite")
            try:
                s.live.trace = TraceStore(db, 1).emit
                s.request("教我怎么处理绝密样稿", "auto")
                for command in Lines(1, s.revision, 800, 500, read_only=True).feed(
                        '["say","只在界面显示"]\n["unexpected-secret","hidden"]', final=True):
                    s.provider.emit(command)
                s.done()
                rows = db.execute("SELECT event FROM trace_events WHERE kind='live.step' ORDER BY seq").fetchall()
                events = [json.loads(row[0]) for row in rows]
            finally:
                db.close()
        self.assertEqual(len({e["trace_id"] for e in events}), 1)
        self.assertEqual(events[-1]["attrs"]["stage"], "end")
        failure = next(e for e in events if e["status"] == "failed")
        self.assertEqual((failure["attrs"]["reason"], failure["attrs"]["line"]), ("unknown_command", 2))
        for value in ("绝密样稿", "只在界面显示", "unexpected-secret", "hidden"):
            self.assertNotIn(value, str(events))

    def test_review_denial_and_verified_input_have_separate_bounded_timing_summaries(self):
        s = self.fixture()
        events = []
        s.live.trace = lambda kind, tid, status, attrs: events.append((tid, status, attrs))
        def sample(*args, **kwargs):
            return {**s.call(*args, **kwargs), "ax_startup_ms": 18.45, "ax_tree_ms": 4.3, "arbitrary": "must remain private"}
        s.client.call = sample
        s.request("点击发送")
        s.emit("click", "发送")
        token = s.notice("review")["token"]
        s.live.input(dict(session_id=s.session, phase="decline", token=token, mode="act"), None)
        s.done()
        s.events.clear()
        s.after = lambda _: dict(verified=True)
        s.request("点击审核")
        s.emit("click", "审核")
        s.done()
        refused, verified = [e for e in events if e[2]["stage"] == "end"]
        self.assertNotEqual(refused[0], verified[0])
        self.assertEqual(refused[2]["dispatched"], 0)
        self.assertIn("review_wait", refused[2]["timings_ms"])
        self.assertNotIn("review_wait", verified[2]["timings_ms"])
        self.assertEqual((verified[2]["dispatched"], verified[2]["verified"]), (1, 1))
        durations = verified[2]["timings_ms"]
        self.assertEqual(durations["ax_startup"], 18.45)
        self.assertEqual(durations["ax_tree"], 4.3)
        self.assertTrue(set(("native_observe", "submit_to_point", "submit_to_first_action",
                             "action_to_readback", "submit_to_verified")) <= durations.keys())
        self.assertNotIn("must remain private", str(events))
        self.assertNotIn("点击审核", str(events))

    def test_missing_range_stops_before_a_paid_request_and_long_guidance_stays_readable(self):
        s = self.fixture()
        s.request("请把选中内容替换为「介绍」", "auto")
        s.notice("ready")
        self.assertFalse(s.provider.texts)
        self.assertFalse(s.dispatches)
        value = "长文本。" * 150 + "结束。"
        events = list(Lines(1, 1, 900, 400, read_only=True).feed(json.dumps(["say", value], ensure_ascii=False), final=True))
        self.assertTrue(all(x.op == "say" and len(x.args[0]) <= 600 for x in events))
        self.assertEqual("".join(x.args[0] for x in events), value)

    def test_bad_read_only_rectangle_can_only_use_a_unique_native_control(self):
        s = self.fixture()
        s.formatting_view()
        s.request("指给我看加粗按钮在哪里", "auto")
        wire = '["point",1580,30,120,30,"Bold"]'
        proposal = next(Lines(1, s.revision, 1600, 1040, read_only=True).feed(wire, final=True))
        self.assertEqual(next(Lines(1, 1, 1600, 1040).feed(wire, final=True)).op, "invalid")
        partial = '["point",10,30,120,"Bold"]'
        title = next(Lines(1, 1, 1600, 1040, read_only=True).feed(partial, final=True))
        self.assertEqual((title.op, title.args), ("locate", ("Bold",)))
        self.assertEqual(next(Lines(1, 1, 1600, 1040).feed(partial, final=True)).op, "invalid")
        s.provider.emit(proposal)
        s.emit("say", "这里。")
        s.provider.emit(provider.Say("", True, 1, s.revision))
        self.assertTrue(support.wait_for(lambda: "point" in s.order))
        self.assertFalse(s.dispatches)

    def test_only_read_only_wrapped_answers_are_recoverable(self):
        data = '[["say","answer"]]'
        self.assertEqual(next(Lines(1, 1, 900, 400, read_only=True).feed(data, final=True)).op, "say")
        for payload in ('[["click","Review"]]', '["settings",{"a":true,"a":false}]',
                        '["settings",{"a":NaN}]', '[["settings",{"k":1}]]'):
            self.assertEqual(next(Lines(1, 1, 900, 400).feed(payload, final=True)).op, "invalid")
        stream = Lines(1, 1, 300, 300, read_only=True)
        self.assertEqual([c.op for c in stream.feed('["box",42]\n["say","safe"]', final=True)], ["skipped", "say"])

    def test_unavailable_editor_cannot_paste_json_or_spend_a_response(self):
        s = self.fixture()
        s.request("请修改 VS Code 用户 settings.json 并保存", "auto")
        self.assertIn("我现在只能指导", s.done())
        self.assertEqual(s.provider.texts, [])
        self.assertFalse(s.dispatches)

    def test_definitions_include_linked_options_outside_the_first_few_matches(self):
        base = [[f"workspace.lens{i}", "boolean", "lens", []] for i in range(10)]
        catalog = base + [["workspace.lens", "boolean", "lens uses `panel.opacity`", []],
                          ["panel.opacity", "number", "Transparency", []]]
        self.assertIn("panel.opacity", editor.candidates(catalog, "enable lens"))

    def test_approval_does_not_carry_input_authority_to_the_editor_after_takeover(self):
        s = self.fixture()
        with patch("live.editor.supported", return_value=True), patch("live.editor.Settings") as service:
            service.return_value.context.return_value = "Use a registered field."
            service.return_value.entries = {"ui.density": "type"}
            service.return_value.plan.return_value = "ui.density  2 → 3"
            s.request("请修改 VS Code 用户设置并保存", "auto")
            s.emit("settings", {"ui.density": 3})
            s.provider.emit(provider.Say("", True, 1, s.revision))
            pending = s.notice("review")
            s.monitor = False
            s.events.clear()
            def post(phase, token):
                return s.live.input(dict(mode="act", session_id=s.session, token=token, phase=phase), None)[0]
            self.assertEqual(post("confirm", pending["token"]), 200)
            token = s.notice("acting")["token"]
            self.assertEqual(post("interrupt", token), 200)
            self.assertEqual(post("armed", token), 409)
            self.assertEqual(post("confirm", pending["token"]), 409)
            self.assertFalse(s.dispatches)
            service.return_value.apply.assert_not_called()

    def test_unregistered_setting_or_decline_is_never_applied(self):
        s = self.fixture()
        with patch("live.editor.supported", return_value=True), patch("live.editor.Settings") as service:
            service.return_value.context.return_value = "Use a registered field."
            service.return_value.entries = {"ui.density": "type"}
            service.return_value.plan.return_value = "ui.density  2 → 3"
            s.request("请修改 VS Code 用户设置并保存", "auto")
            s.emit("settings", {"ui.density": 3})
            s.provider.emit(provider.Say("", True, 1, s.revision))
            pending = s.notice("review")
            self.assertEqual(s.live.input(dict(mode="auto", session_id=s.session, token=pending["token"], phase="decline"), None)[0], 200)
            s.notice("ready")
            service.return_value.apply.assert_not_called()
        with patch("live.editor.request", return_value={"entries": [["ui.density", "number", "Density", []]],
                                                        "id": "local", "all": True}) as send:
            link = editor.Settings({"target": {"pid": 10}}, "density", lambda: True)
            with self.assertRaisesRegex(Refused, "editor_invalid"):
                link.plan({"unsupported": True}, "en")
            self.assertEqual(send.call_count, 1)

    def test_an_editor_that_does_not_answer_in_time_is_told_apart_from_a_missing_one(self):
        from live.turn import message

        async def silent(pid, payload, current):
            raise TimeoutError

        with patch("live.editor._rpc", silent), self.assertRaisesRegex(Refused, "editor_timeout"):
            editor.request(10, {"method": "describe"}, lambda: True)
        for language in ("zh-Hans", "en", "ja"):
            self.assertNotIn(message("editor_timeout", language),
                             (message("editor_required", language), message("unavailable", language)))


class ReadTable(unittest.TestCase):
    def rows(self):
        grid = [["Group", "Cost", "Done"], ["a", "90", "12"], ["b", "90", "96"], ["c", "15", "21"]]
        items = [{"text": cell, "bounds": {"x": .15 + x * .19, "y": .4 + y * .031, "height": .021, "width": .05}}
                 for y, row in enumerate(grid) for x, cell in enumerate(row)]
        return grid, list(reversed(items))

    def test_display_order_duplicates_ties_and_arithmetic(self):
        data, items = self.rows()
        self.assertEqual(tables.grid(items, {"width": 1280, "height": 720}), data)
        matching, column = tables.focus_rows(data, "List the Group values where Cost is 90")
        self.assertEqual(column, "Cost")
        self.assertIsNone(tables.focus_rows(data, "Cost greater than 90"))
        self.assertIsNone(tables.focus_rows(data, "Cost 90 or 15"))
        self.assertEqual(tables.compute(matching, ("select", "Group"), "en"),
                         "a, b (2 rows)")
        self.assertEqual(tables.compute(data, ("sum", "Done"), "en"), "12 + 96 + 21 = 129")
        maximum = tables.compute(data, ("max", "Done", "Cost"), "en")
        self.assertIn("b  96 − 90 = 6", maximum)
        self.assertIn("c  21 − 15 = 6", maximum)
        self.assertNotIn("a  12", maximum)
        self.assertIsNone(tables.compute(data, ("sum", "Done", "1", "2"), "en"))
        self.assertIsNone(tables.compute(data, ("sum", "Unknown"), "en"))

    def test_chart_and_sidebar_between_rows_do_not_split_a_grid_but_a_lost_cell_or_row_does(self):
        data, _ = self.rows()
        frame = dict(width=1200, height=800)
        # Real control panels frequently leave two text heights of padding around rows.
        data.append(["d", "20", "36"])
        cells = [dict(text=cell, bounds=dict(x=.06+j*.12, y=.2+i*.05, width=.06, height=.016))
                 for i, row in enumerate(data) for j, cell in enumerate(row)]
        aside = [dict(text=text, bounds=dict(x=.65, y=y, width=.12, height=.012))
                 for text, y in [("Forecast", .22), ("12 16 30", .32), ("Save", .36)]]
        self.assertEqual(tables.grid(cells + aside, frame), data)
        self.assertIsNone(tables.grid(cells[:10] + cells[11:] + aside, frame))
        self.assertIsNone(tables.grid(cells[:9] + cells[12:] + aside, frame))
        self.assertIsNone(tables.grid(cells[:-1] + aside, frame))

    def test_visible_cells_correct_misread_digits_only_with_unique_spatial_and_header_agreement(self):
        from types import SimpleNamespace
        data, items = self.rows()
        frame = dict(width=1000, height=800, bounds=dict(x=-600, y=60, width=500, height=400))
        positions, view = [], []
        grid = tables.grid(items, frame, anchors=positions)
        for row in positions:
            for word in row:
                box = dict(x=word.x / 2, y=(word.y - word.h / 2) / 2, width=word.w / 2, height=word.h / 2)
                view.append(SimpleNamespace(rect=box, role="AXCell"))
                view.append(SimpleNamespace(rect=box, role="AXStaticText", value=word.text, label=""))
        view[-1].value = "27"
        fixed = tables.corroborate(grid, positions, view, frame)
        self.assertEqual(fixed[-1], ["c", "15", "27"])
        self.assertEqual(grid, data)
        self.assertIsNone(tables.corroborate(grid, positions, view + [view[-2]], frame))
        self.assertIsNone(tables.corroborate(grid, positions, view[:-1], frame))
        view[-1].role = "AXTextField"
        self.assertIsNone(tables.corroborate(grid, positions, view, frame))
        view[-1].role = "AXStaticText"
        view[-1].value = "1200"
        self.assertIsNone(tables.corroborate(grid, positions, view, frame))
        view[-1].value = "21"
        view[1].value = "Owner"
        self.assertIsNone(tables.corroborate(grid, positions, view, frame))

    def test_exact_unfiltered_aggregate_does_not_send_text_or_ask_the_model_to_select_a_column(self):
        data, items = self.rows()
        for goal in ("Done 列的总和是多少？", "Sum of Done", "Done列の合計は？"):
            self.assertEqual(tables.literal_aggregate(data, goal), ("sum", "Done"))
        self.assertIsNone(tables.literal_aggregate(data, "Sum of Done where Cost is 90"))
        self.assertIsNone(tables.literal_aggregate(data, "Do not calculate the sum of Done"))
        self.assertIsNone(tables.literal_aggregate(data, "Done and Cost average"))
        self.assertIsNone(tables.resolve(data, ("sum", "Cost"), "Sum of Done"))
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        s.live.allow_text = lambda: True
        s.request("Done 列的总和是多少？", "auto")
        self.assertTrue(support.wait_for(lambda: any(k == "live.read" for k, _ in s.events)))
        read = next(v for k, v in s.events if k == "live.read")
        self.assertEqual(s.live.input(dict(read, phase="evidence", mode="auto", lines=items), None)[0], 200)
        s.notice("ready")
        self.assertIn("12 + 96 + 21 = 129", "".join(d["text_delta"] for e, d in s.events if e == "line"))
        self.assertFalse(s.provider.texts)
        self.assertFalse(s.dispatches)

    def test_match_headers_without_case_ambiguity_and_honor_requested_operation(self):
        data, _ = self.rows()
        self.assertEqual(tables.resolve(data, ("max", "done", "COST"), "largest difference"), ("max", "Done", "Cost"))
        self.assertEqual(tables.resolve(data, ("select", "Done"), "这些数字的总和"), ("sum", "Done"))
        self.assertIsNone(tables.resolve(data, ("select", "Cost", "Done"), "平均数"))
        self.assertEqual(tables.resolve(data, ("select", "Done", "Cost"), "Show COST then Done"),
                         ("select", "Cost", "Done"))
        self.assertEqual(tables.resolve(data, ("min", "Done", "Cost"), "Cost is the baseline. Minimum increase in Done"),
                         ("min", "Done", "Cost"))
        self.assertIsNone(tables.resolve(data, ("max", "Done"), "最小值"))
        self.assertIsNone(tables.resolve([["Width", "width"]], ("sum", "width"), "sum"))
        self.assertIsNone(tables.focus_rows(data, "Cost 等于 123 的行有几个"))

    def test_accessibility_can_correct_a_cell_but_never_append_or_choose_between_two_passages(self):
        data, _ = self.rows()
        block = "\n".join("  ".join(row) for row in data)
        altered = block.replace("Group", "Gr0up").replace("96", "98")
        corrected = tables.reconcile(data, "confidential\n" + altered + "\ninvisible")
        self.assertEqual(corrected[0][0], "Gr0up")
        self.assertEqual(corrected[2][-1], "98")
        self.assertEqual(len(corrected), len(data))
        self.assertEqual(tables.reconcile(data, altered + "\n" + block), data)
        self.assertEqual(tables.reconcile(data, altered.replace("12", "secret")), data)

    def test_no_cross_window_or_stale_replies(self):
        _, items = self.rows()
        screen = {"x": 0, "y": 0, "width": 1280, "height": 720}
        frame = {**screen, "screens": [screen], "views": [screen], "focus": dict(screen, width=130)}
        self.assertIsNone(tables.grid(items, frame))
        self.assertIsNone(_input({"session_id": "a", "phase": "evidence", "mode": "auto", "seq": 1,
                                  "token": "b", "lines": [{"text": "x", "bounds": {}}]}))
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        s.live.allow_text = lambda: True
        s.request("What is the total of this column?", "auto")
        self.assertTrue(support.wait_for(lambda: any(k == "live.read" for k, _ in s.events)))
        read = next(v for k, v in s.events if k == "live.read")
        data = {**read, "phase": "evidence", "mode": "auto", "lines": items}
        self.assertEqual(s.live.input(dict(data, seq=99), None)[0], 409)
        self.assertEqual(s.live.input(data, None)[0], 200)
        self.assertEqual(s.live.input(data, None)[0], 409)
        s.emit("table", "sum", "Cost")
        self.assertIn("90 + 90 + 15 = 195", s.done())

    def test_rows_are_not_sent_once_screen_reading_is_turned_off_after_the_grid(self):
        from infra import plugins
        _, items = self.rows()
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        s.live.allow_text = lambda: True
        instructions = tables.instructions

        def switched_off(*args):
            plugins.resolved["screen_reading"] = False
            return instructions(*args)
        with patch("live.tables.instructions", side_effect=switched_off):
            s.request("What is the total of this column?", "auto")
            self.assertTrue(support.wait_for(lambda: any(k == "live.read" for k, _ in s.events)))
            read = next(v for k, v in s.events if k == "live.read")
            self.assertEqual(s.live.input({**read, "phase": "evidence", "mode": "auto", "lines": items}, None)[0], 200)
            s.notice("ready")
        self.assertFalse(s.provider.texts)

    def test_an_equality_binds_to_the_column_named_before_it_and_to_the_whole_number(self):
        data = [["ID", "Group", "Sales"], ["10", "1", "4"], ["11", "2", "10"], ["12", "3", "7"]]
        rows, column = tables.focus_rows(data, "total Sales where ID=10")
        self.assertEqual((rows, column), ([data[0], data[1]], "ID"))
        other = [["ID", "Group", "Sales"], ["21", "1", "4"], ["22", "2", "10"], ["23", "3", "7"]]
        for goal in ("total Sales where Sales=-10", "total Sales where Sales=10.5"):
            self.assertIsNone(tables.focus_rows(other, goal), goal)
        self.assertIsNone(tables.focus_rows(data, "first 2 rows of Group"))

    def test_a_named_filter_that_matches_nothing_or_a_single_character_name_scopes_the_rows(self):
        data = [["Region", "Sales"], ["South", "4"], ["East", "10"]]
        self.assertIsNone(tables.focus_rows(data, "total Sales for North"))
        names = [["名称", "数量"], ["甲", "3"], ["乙", "4"]]
        self.assertEqual(tables.focus_rows(names, "甲的数量合计"), ([names[0], names[1]], "名称"))

    def test_a_header_named_like_an_operation_is_not_the_operation_and_total_is_a_sum(self):
        data = [["Name", "Average", "Sales"], ["a", "3", "4"], ["b", "5", "6"]]
        self.assertEqual(tables.resolve(data, ("select", "Average"), "show the Average column"), ("select", "Average"))
        self.assertEqual(tables.resolve(data, ("select", "Sales"), "total Sales of the visible rows"), ("sum", "Sales"))

    def test_the_one_column_the_user_names_is_the_one_summed(self):
        data = [["Item", "Sales", "Total"], ["a", "3", "4"], ["b", "5", "6"]]
        self.assertIn(tables.resolve(data, ("sum", "Total"), "sum Sales in this table"), (None, ("sum", "Sales")))

    def test_a_summary_row_is_not_summed_with_the_data(self):
        data = [["Item", "Amount"], ["A", "10"], ["B", "20"], ["Total", "30"]]
        self.assertIsNone(tables.compute(data, ("sum", "Amount"), "en"))
        self.assertIsNone(tables.compute(data, ("average", "Amount"), "en"))

    def test_a_detached_minus_sign_never_reads_as_a_positive_number(self):
        _, items = self.rows()
        items.append({"text": "-", "bounds": {"x": .15 + 2 * .19 - .03, "y": .4 + .031, "height": .021, "width": .008}})
        grid = tables.grid(items, {"width": 1280, "height": 720})
        self.assertFalse(grid and any(row[2] == "12" for row in grid[1:]))

    def test_two_tables_side_by_side_are_not_one_grid(self):
        left = [["Region", "Sales"], ["North", "4"], ["South", "10"], ["East", "7"]]
        right = [["Team", "Score"], ["Red", "1"], ["Blue", "2"], ["Green", "3"]]
        items = [{"text": cell, "bounds": {"x": x, "y": .4 + y * .031, "height": .021, "width": .05}}
                 for table, xs in ((left, (.1, .25)), (right, (.7, .85)))
                 for y, row in enumerate(table) for x, cell in zip(xs, row)]
        self.assertIsNone(tables.grid(items, {"width": 1280, "height": 720}))

    def test_a_table_request_names_an_operation_or_a_table_not_a_bare_difference(self):
        self.assertTrue(tables.requested("What is the maximum visible Sales?"))
        self.assertTrue(tables.requested("what is the mean of Sales"))
        self.assertFalse(tables.requested("difference between these buttons"))

    def test_arithmetic_keeps_every_digit_and_marks_a_rounded_average(self):
        data = [["Item", "Amount"], ["a", "999999999999999999"], ["b", "0.0000000000000001"], ["c", "-99999999999999999"]]
        self.assertTrue(tables.compute(data, ("sum", "Amount"), "en").endswith("= 900000000000000000.0000000000000001"))
        big = [["Item", "Amount"], ["a", "120000000"], ["b", "130000000"]]
        self.assertTrue(tables.compute(big, ("average", "Amount"), "en").endswith("= 125000000"))
        thirds = [["Item", "Amount"], ["a", "1"], ["b", "1"], ["c", "2"]]
        self.assertTrue(tables.compute(thirds, ("average", "Amount"), "en").endswith("≈ 1.33333333"))

    def test_listed_values_are_separated_in_the_answer_language(self):
        data, _ = self.rows()
        self.assertEqual(tables.compute(data, ("select", "Group"), "en"), "a, b, c (3 rows)")
        self.assertEqual(tables.compute(data, ("select", "Group"), "zh"), "a，b，c（共 3 行）")
        self.assertEqual(tables.compute(data, ("select", "Group"), "ja"), "a、b、c（3 行）")


class ReadBrowser(unittest.TestCase):
    def test_a_blocked_word_past_the_shown_title_still_hides_the_result(self):
        class Denied:
            def hides(self, entry):
                return "forbidden" in entry["title"]
        rows = [{"title": "A" * 120 + " forbidden", "url": "https://a.example/"}]
        self.assertEqual(sites.candidates(rows, Denied()), {})

    def test_a_secret_across_the_title_cut_is_redacted_whole(self):
        self.assertNotIn("sk-", sites.clean_title("x" * 100 + " sk-ABCDEFGHIJKLMNOPQRSTUV"))
        self.assertNotIn("alice@", sites.clean_title("x" * 100 + " alice@example.com"))

    def test_an_unavailable_secret_store_is_an_unavailable_search(self):
        from types import SimpleNamespace
        from infra.secrets import ModelError
        def backend():
            raise ModelError("secret_store_unavailable")
        controller = SimpleNamespace(settings=SimpleNamespace(snapshot=lambda: {"web_access": "search"}),
                                     web_search=SimpleNamespace(backend=backend))
        with self.assertRaisesRegex(Refused, "search_unavailable"):
            sites.lookup(controller, "example", None)

    def test_wrong_document_blocked_host_and_non_https_never_become_candidates(self):
        links = [{"title": "A", "url": "http://other.example/"}, {"title": "B", "url": "https://a.example/private?q=x"},
                 {"title": "C", "url": "https://blocked.example/"}, {"title": "D", "url": "https://me@d.example/"}]
        class Denied:
            def hides(self, entry):
                return entry["url_host"] == "blocked.example"
        self.assertEqual(sites.candidates(links, Denied()), {"a.example": "B"})
        page = ("browser", 3, "old", 1, "a.example")
        check = sites.Landing("https://a.example/", (page, 0))
        check.dispatched = True
        for ident in (page, ("browser", 3, "other", 1, "b.example")):
            check.observe(ident, "title", True, True, None, None, lambda: True)
            self.assertFalse(check.loaded)
        check.observe(("browser", 3, "current", 1, "a.example"), "loaded", True, True, None, None, lambda: True)
        self.assertTrue(check.loaded)

    def fixture(self):
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        return s

    def test_a_title_rule_added_while_the_site_review_is_open_stops_the_launch(self):
        s = self.fixture()

        class Rules:
            title = None

            def hides(self, window):
                return bool(self.title) and self.title in (window.get("title") or "")
        s.live.blacklist = Rules()
        results = s.results()
        with patch("live.sites.lookup", return_value={"tool.example.org": "Sample tools"}), \
                patch("live.turn.launch") as launch:
            s.request("帮我打开示例工具官网", "auto")
            s.emit("site", "tool.example.org")
            s.provider.emit(provider.Say("", True, 1, s.revision))
            review = s.notice("review")
            s.live.blacklist.title = "Sample"
            s.live.input(dict(session_id=s.session, phase="confirm", mode="auto", token=review["token"]), None)
            self.assertTrue(support.wait_for(lambda: results))
        launch.assert_not_called()
        self.assertEqual(results, ["blocked"])

    def test_a_same_host_tab_seen_before_the_launch_returns_is_not_the_page_it_opened(self):
        from live.turn import message
        s = self.fixture()
        s.live.allow_browser = lambda: True
        old = ("browser", 3, "old", 1, "example.org")
        results = s.results()
        for n, (root, expected) in enumerate(((False, "website"), (True, "page_loaded"))):
            with self.subTest(root=root):
                s.events.clear()

                def launched(target, website):
                    s.live.browser_step(old, None, None, title="Example", loaded=True, root=True)
                with patch("live.turn.launch", side_effect=launched):
                    s.request("打开 example.org", "auto")
                    self.assertTrue(support.wait_for(lambda: any(
                        e == "live.notice" and d.get("hint") == message("website", "zh-Hans") for e, d in s.events)))
                    s.live.browser_step(("browser", 3, f"new{n}", 1, "example.org"), None, None, title="Example",
                                        loaded=True, root=root)
                    self.assertTrue(support.wait_for(lambda: len(results) == n + 1))
                self.assertEqual(results[-1], expected)
