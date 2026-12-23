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
from live.intent import classify, destination, stops
from live.language import forbids_action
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

    def test_pressing_enter_grants_the_key_and_no_write(self):
        for goal in ("Press Enter", "Hit the Enter key", "Tap Enter in the dialog"):
            check_intent(Command("key", ("return",), 1, 1), goal)
            for op in ("fill", "insert"):
                with self.subTest(goal=goal, op=op):
                    with self.assertRaises(Refused) as refused:
                        check_intent(Command(op, ("Bob",), 1, 1), goal)
                    self.assertEqual(refused.exception.code, "read_only")
        for goal in ("Type Bob and press Enter", "Enter Bob in the Name field", "Press Enter, then type Bob"):
            check_intent(Command("fill", ("Bob",), 1, 1), goal)

    def test_a_stop_or_cancel_button_named_by_voice_is_a_click_and_the_bare_word_still_stops(self):
        for text, button in (("Click Cancel", "Cancel"), ("Click the Stop button", "Stop"),
                             ("Press Cancel in the dialog", "Cancel"), ("Press the Stop button", "Stop"),
                             ("Click cancel, then stop", "cancel"), ("点击取消", "取消"), ("按停止", "停止"),
                             ("キャンセルをクリックして", "キャンセル")):
            with self.subTest(text=text):
                self.assertEqual(classify(text), "act")
                self.assertFalse(forbids_action(text))
                check_intent(Command("click", (button,), 1, 1), text)
        for text in ("Stop", "stop", "Cancel that", "停", "停下", "やめて", "ストップ"):
            with self.subTest(text=text):
                self.assertTrue(stops(text))
                self.assertNotEqual(classify(text), "act")
        # A Cancel or Stop that names what it ends is not a button name alone: it stays as it was, no action.
        for text in ("Stop", "Cancel", "Cancel that", "停下", "やめて", "don't click anything", "Don't click Cancel",
                     "Stop, click Cancel", "Click Cancel and stop", "Click Cancel Subscription", "Press Cancel Order",
                     "Click the Cancel Membership button", "Click Cancel my plan", "Click Stop Sharing"):
            with self.subTest(text=text):
                self.assertTrue(forbids_action(text))
                self.assertNotEqual(classify(text), "act")
        for text in ("取消", "キャンセル"):
            self.assertNotEqual(classify(text), "act", text)

    def test_another_switchs_clause_and_an_unread_condition_never_flip_this_switch(self):
        from live import desktop
        both = {"Wi-Fi", "Bluetooth"}
        # "it" beside Bluetooth is Bluetooth: Wi-Fi, already on, is asked to stay on, and Bluetooth to go off.
        goal = "Turn on Wi-Fi and turn Bluetooth off if it is enabled"
        self.assertIs(desktop.switch_wanted("Wi-Fi", True, goal, "AXSwitch", both), True)
        self.assertIs(desktop.switch_wanted("Bluetooth", True, goal, "AXSwitch", both), False)
        # "it" right after Wi-Fi, with no other switch in its clause, is still Wi-Fi.
        self.assertIs(desktop.switch_wanted("Wi-Fi", True, "Check Wi-Fi and turn it off", "AXSwitch", both), False)
        # A state after if that is not read as a condition is no direction: nothing is asked, whichever way it stands.
        for goal in ("Turn on Wi-Fi if off", "Turn Wi-Fi on when not already on", "Enable Wi-Fi if disabled"):
            for state in (True, False):
                with self.subTest(goal=goal, state=state), self.assertRaises(desktop.Refused) as refused:
                    desktop.switch_wanted("Wi-Fi", state, goal, "AXSwitch", {"Wi-Fi"})
                self.assertEqual(refused.exception.code, "read_only")
        # One that is read still decides, and a condition on something else changes nothing.
        self.assertIs(desktop.switch_wanted("Wi-Fi", False, "Turn on Wi-Fi if it is off", "AXSwitch", {"Wi-Fi"}), True)
        self.assertIs(desktop.switch_wanted("Wi-Fi", True, "If you can, turn Wi-Fi off", "AXSwitch", {"Wi-Fi"}), False)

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

    def test_a_setting_or_a_folder_named_after_a_style_is_not_an_edit_or_a_style(self):
        # Spoken requests carry no quotes: they are still edits.
        for spoken in ("Change the title to Quarterly Report", "Change the selected text to Foo",
                       "Update the heading to Summary", "Type hello and press Enter"):
            self.assertTrue(Effects(spoken).edit, spoken)
        on = Effects("Set Dark Mode on")
        self.assertEqual((on.edit, on.edits, on.styles), (False, 0, ()))
        on.applied(Command("click", ("Dark Mode",), 1, 1), {"sent": True, "verified": True})
        self.assertFalse(on.missing())
        for goal in ("Click Bold Fonts folder", "Open the Help Center", "Press Enter"):
            with self.subTest(goal=goal):
                effects = Effects(goal)
                self.assertEqual((effects.edit, effects.styles), (False, ()))
                self.assertFalse(effects.missing())
        # An edit beside a pressed Enter is still an edit, and a style button named before a phrase is still a style.
        for goal in ("Change the title to Hello and press Enter, then save", "Type hello and press Enter, then save"):
            with self.subTest(goal=goal):
                effects = Effects(goal)
                self.assertTrue(effects.edit and effects.save)
                with self.assertRaises(Refused):
                    list(effects.before(Command("key", (SHORTCUT_MODIFIER + "+s",), 1, 1)))
        for goal, styles in (("Make the title bold", ("bold",)), ("Click the Bold button", ("bold",)),
                             ("Click Bold for the selection and save", ("bold",)), ("Click Italic for the title", ("italic",)),
                             ("Click Align Center, then Italic", ("center", "italic"))):
            with self.subTest(goal=goal):
                self.assertEqual(Effects(goal).styles, styles)
        # A clicked name that only goes on with for, with or at past a word that is no style asks no style of its own.
        for goal in ("Click Bold Fonts folder with the mouse", "Open the Italic Sans font for the title"):
            with self.subTest(goal=goal):
                self.assertEqual(Effects(goal).styles, ())
        for goal, kind in (("Make it bold and italic, then click Share with Center team", "center"),
                           ("Make it bold and italic, then click Share with Left team", "left"),
                           ("Make it bold and italic, then click Email at Right time", "right")):
            with self.subTest(goal=goal):
                effects = Effects(goal)
                self.assertEqual(effects.styles, ("bold", "italic"))
                with self.assertRaises(Refused):
                    list(effects.before(Command("format", (kind, True), 1, 1)))
                self.assertEqual(list(effects.before(Command("format", ("bold", True), 1, 1))),
                                 [Command("format", ("bold", True), 1, 1)])
        for goal in ('Set Name to "Ada"', 'Change the selected text to “Foo”', 'Enter "42" in Age',
                     "Replace the selection with hello", "修改选中的标题"):
            with self.subTest(goal=goal):
                self.assertTrue(Effects(goal).edit)
                self.assertTrue(Effects(goal).missing())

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

    def test_unavailable_editor_cannot_paste_json_or_spend_a_response(self):
        s = self.fixture()
        s.request("请修改 VS Code 用户 settings.json 并保存", "auto")
        self.assertIn("我现在只能指导", s.done())
        self.assertEqual(s.provider.texts, [])
        self.assertFalse(s.dispatches)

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

    def test_a_summary_row_is_not_summed_with_the_data(self):
        data = [["Item", "Amount"], ["A", "10"], ["B", "20"], ["Total", "30"]]
        self.assertIsNone(tables.compute(data, ("sum", "Amount"), "en"))
        self.assertIsNone(tables.compute(data, ("average", "Amount"), "en"))
        self.assertIsNone(tables.compute(data, ("max", "Amount"), "en"))
        self.assertIsNone(tables.compute(data, ("min", "Amount"), "en"))
        self.assertEqual(tables.compute(data[:-1], ("max", "Amount"), "en"), "Amount  Maximum  B  20")

    def test_a_bound_column_value_does_not_drop_another_filter(self):
        data = [["Region", "Year", "Sales"], ["North", "2023", "10"], ["North", "2024", "20"], ["South", "2023", "5"]]
        self.assertIsNone(tables.focus_rows(data, "sum Sales where Region = North in 2023"))
        self.assertIsNone(tables.focus_rows(data, "sum Sales where Region = North for Q3"))
        self.assertEqual(tables.focus_rows(data, "sum Sales where Region = North"),
                         ([data[0], data[1], data[2]], "Region"))
        # The bound value standing in another column is the same words, not a second filter; said again, it is one.
        trips = [["Origin", "Destination", "Sales"], ["Paris", "Rome", "10"], ["Rome", "Paris", "20"]]
        self.assertEqual(tables.focus_rows(trips, "sum Sales where Origin = Paris"), ([trips[0], trips[1]], "Origin"))
        self.assertIsNone(tables.focus_rows(trips, "sum Sales where Origin = Paris and Destination Paris"))
        self.assertIsNone(tables.focus_rows(trips, "sum Sales where Origin = Paris to Rome"))
        trips = [["出发", "到达", "销量"], ["巴黎", "罗马", "10"], ["罗马", "巴黎", "20"]]
        self.assertEqual(tables.focus_rows(trips, "出发为巴黎的销量总和"), ([trips[0], trips[1]], "出发"))
        self.assertIsNone(tables.focus_rows(trips, "出发为巴黎、到达巴黎的销量总和"))

    def test_a_detached_minus_sign_never_reads_as_a_positive_number(self):
        _, items = self.rows()
        items.append({"text": "-", "bounds": {"x": .15 + 2 * .19 - .03, "y": .4 + .031, "height": .021, "width": .008}})
        grid = tables.grid(items, {"width": 1280, "height": 720})
        self.assertFalse(grid and any(row[2] == "12" for row in grid[1:]))

    def test_arithmetic_keeps_every_digit_and_marks_a_rounded_average(self):
        data = [["Item", "Amount"], ["a", "999999999999999999"], ["b", "0.0000000000000001"], ["c", "-99999999999999999"]]
        self.assertTrue(tables.compute(data, ("sum", "Amount"), "en").endswith("= 900000000000000000.0000000000000001"))
        big = [["Item", "Amount"], ["a", "120000000"], ["b", "130000000"]]
        self.assertTrue(tables.compute(big, ("average", "Amount"), "en").endswith("= 125000000"))
        thirds = [["Item", "Amount"], ["a", "1"], ["b", "1"], ["c", "2"]]
        self.assertTrue(tables.compute(thirds, ("average", "Amount"), "en").endswith("≈ 1.33333333"))
        two_thirds = [["Item", "Amount"], ["a", "1"], ["b", "1"], ["c", "0"]]
        self.assertEqual(tables.compute(two_thirds, ("average", "Amount"), "en"), "(1 + 1 + 0) ÷ 3 ≈ 0.66666667")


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
