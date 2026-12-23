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
from infra.store import open_store
from live import provider, sites, tables
from live.commands import Lines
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

    def test_trace_store_records_syntax_and_status_but_no_text_or_command_arguments(self):
        s = self.fixture()
        with tempfile.TemporaryDirectory() as tmp:
            db = open_store(Path(tmp) / "agentd.sqlite")
            try:
                trace = TraceStore(db, 1)
                s.live.trace = trace.emit
                s.request("教我怎么处理绝密样稿", "auto")
                for command in Lines(1, s.revision, 800, 500, read_only=True).feed(
                        '["say","只在界面显示"]\n["unexpected-secret","hidden"]', final=True):
                    s.provider.emit(command)
                s.done()
                trace.flush()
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

    def test_a_declined_setting_is_never_applied(self):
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


class ReadTable(unittest.TestCase):
    def rows(self):
        grid = [["Group", "Cost", "Done"], ["a", "90", "12"], ["b", "90", "96"], ["c", "15", "21"]]
        items = [{"text": cell, "bounds": {"x": .15 + x * .19, "y": .4 + y * .031, "height": .021, "width": .05}}
                 for y, row in enumerate(grid) for x, cell in enumerate(row)]
        return grid, list(reversed(items))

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

    def test_a_blocked_host_and_a_non_https_link_never_become_candidates(self):
        links = [{"title": "A", "url": "http://other.example/"}, {"title": "B", "url": "https://a.example/private?q=x"},
                 {"title": "C", "url": "https://blocked.example/"}, {"title": "D", "url": "https://me@d.example/"}]
        class Denied:
            def hides(self, entry):
                return entry["url_host"] == "blocked.example"
        self.assertEqual(sites.candidates(links, Denied()), {"a.example": "B"})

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
