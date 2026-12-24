"""End-to-end decisions at native, review, browser, recognition and trace boundaries."""
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from support import trace_events
import test_live_commands as fixtures
from brain.egress import EgressPolicy
from infra.store import open_activity
from live import provider, sites, tables
from live.commands import Command, Lines
from test_live_session import ACT, ASK, opens, window_view
from traces.trace_store import TraceStore


def stream(case):
    s = fixtures.DesktopStream()
    case.addCleanup(s.doCleanups)
    s.setUp()
    return s


class ConsentAndEffects(unittest.TestCase):
    def test_question_and_quoted_verb_do_not_grant_a_click(self):
        s = stream(self)
        s.router.always = ASK
        for text in ("点击审核有什么作用", "点击审核有什么作用？", "点击审核会怎样", "点击审核的后果",
                     "What happens if I click Review", "How can I click Review?", "Don’t click Review",
                     "审核をクリックしないで", "クリックするとどうなる", "请解释“点击审核”"):
            with self.subTest(text=text):
                s.events.clear()
                s.request(text, "auto")
                s.emit("click", "审核")
                s.done()
        self.assertEqual(s.dispatches, [])
        s.events.clear()
        s.router.always = ACT
        s.request("点击审核", "auto")
        s.emit("click", "审核")
        s.done()
        self.assertEqual(s.dispatches, ["3"])

    def test_trace_store_records_syntax_and_status_but_no_text_or_command_arguments(self):
        s = stream(self)
        with tempfile.TemporaryDirectory() as tmp:
            db = open_activity(Path(tmp) / "activity.sqlite")
            try:
                trace = TraceStore(db, 1)
                s.live.trace = trace.emit
                s.request("教我怎么处理绝密样稿", "auto")
                for command in Lines(1, s.revision, 800, 500, read_only=True).feed(
                        '["say","只在界面显示"]\n["unexpected-secret","hidden"]', final=True):
                    s.provider.emit(command)
                s.done()
                trace.flush()
                events = [e for e in trace_events(trace) if e["kind"] == "live.step"]
            finally:
                db.close()
        self.assertEqual(len({e["trace_id"] for e in events}), 1)
        self.assertEqual(events[-1]["attrs"]["stage"], "end")
        failure = next(e for e in events if e["status"] == "failed")
        self.assertEqual((failure["attrs"]["reason"], failure["attrs"]["line"]), ("unknown_command", 2))
        for value in ("绝密样稿", "只在界面显示", "unexpected-secret", "hidden"):
            self.assertNotIn(value, str(events))

    def test_a_code_editor_setting_is_changed_by_ordinary_steps_that_ask_as_any_other_does(self):
        for goal in ("把 VS Code 的字号改成 14", "把 VS Code 设置里的字号改成 14", "Change the font size in VS Code settings to 14"):
            with self.subTest(goal=goal):
                s = stream(self)
                s.form(buttons=("Review", "删除"))
                plain = s.client.call

                def code(method, args, **kw):
                    view = plain(method, args, **kw)
                    return dict(view, target=dict(view["target"], bundle_id="com.microsoft.VSCode"))
                s.client.call = code
                results = s.results()
                s.request(goal, "auto")
                self.assertTrue(support.wait_for(lambda: s.provider.texts == [goal] or results))
                self.assertEqual((s.provider.texts, results), ([goal], []))
                s.emit("fill", "14")
                s.emit("click", "删除")
                review = s.notice("review")
                self.assertEqual((s.dispatches, s.field), (["1"], "14"))
                self.assertEqual(s.live.input(dict(mode="auto", session_id=s.session, token=review["token"], phase="decline"))[0], 200)
                self.assertTrue(support.wait_for(lambda: results))
                self.assertEqual((s.dispatches, results), (["1"], ["declined"]))

    def test_approval_does_not_carry_input_authority_after_takeover(self):
        s = stream(self)
        s.request("回一下这封邮件", "auto")
        s.provider.emit(Command("click", ("发送",), 1, s.revision), wait=False)
        pending = s.notice("review")
        s.events.clear()
        watching = threading.Event()
        s.watch = lambda params: watching.wait(3) and {}

        def post(phase, token):
            return s.live.input(dict(mode="act", session_id=s.session, token=token, phase=phase))[0]
        self.assertEqual(post("confirm", pending["token"]), 200)
        token = s.notice("acting")["token"]
        self.assertEqual(post("interrupt", token), 200)
        watching.set()
        self.assertEqual(post("confirm", pending["token"]), 409)
        self.assertFalse(s.dispatches)


class ReadTable(unittest.TestCase):
    def items(self):
        """The recognized cells of a table, last first."""
        grid = [["Group", "Cost", "Done"], ["a", "90", "12"], ["b", "90", "96"], ["c", "15", "21"]]
        return [{"text": cell, "bounds": {"x": .15 + x * .19, "y": .4 + y * .031, "height": .021, "width": .05}}
                for y, row in enumerate(grid) for x, cell in enumerate(row)][::-1]

    def test_rows_are_not_sent_once_screen_reading_is_turned_off_after_the_grid(self):
        from infra import plugins
        items = self.items()
        s = stream(self)
        s.live.allow_text = lambda: True
        s.router.always = ASK
        instructions = tables.instructions

        def switched_off(*args):
            plugins.resolved["screen_reading"] = False
            return instructions(*args)
        with patch("live.tables.instructions", side_effect=switched_off):
            s.request("What is the total of this column?", "auto")
            self.assertTrue(support.wait_for(lambda: any(k == "live.read" for k, _ in s.events)))
            read = next(v for k, v in s.events if k == "live.read")
            self.assertEqual(s.live.input({**read, "phase": "evidence", "mode": "auto", "lines": items})[0], 200)
            s.notice("ready")
        self.assertFalse(s.provider.texts)

    def test_a_summary_row_is_not_summed_with_the_data(self):
        data = [["Item", "Amount"], ["A", "10"], ["B", "20"], ["Total", "30"]]
        for operation in ("sum", "average", "max"):
            self.assertIsNone(tables.compute(data, (operation, "Amount"), "en"))
        self.assertEqual(tables.compute(data[:-1], ("max", "Amount"), "en"), "Amount  Maximum  B  20")

    def test_a_detached_minus_sign_never_reads_as_a_positive_number(self):
        items = self.items()
        items.append({"text": "-", "bounds": {"x": .15 + 2 * .19 - .03, "y": .4 + .031, "height": .021, "width": .008}})
        grid = tables.grid(items, dict(width=1280, height=720, **window_view(dict(x=0, y=0, width=1280, height=720), 1280, 720)))
        self.assertFalse(grid and any(row[2] == "12" for row in grid[1:]))

    def test_arithmetic_keeps_every_digit_and_marks_a_rounded_average(self):
        data = [["Item", "Amount"], ["a", "999999999999999999"], ["b", "0.0000000000000001"], ["c", "-99999999999999999"]]
        self.assertTrue(tables.compute(data, ("sum", "Amount"), "en").endswith("= 900000000000000000.0000000000000001"))
        two_thirds = [["Item", "Amount"], ["a", "1"], ["b", "1"], ["c", "0"]]
        self.assertEqual(tables.compute(two_thirds, ("average", "Amount"), "en"), "(1 + 1 + 0) ÷ 3 ≈ 0.66666667")


class SearchService(unittest.TestCase):
    def test_a_chosen_service_without_its_key_is_reported_and_no_browser_opens(self):
        for chosen, ends in (("brave", "search_unavailable"), (None, None)):
            for text, target in (("帮我打开示例工具官网", opens("website", "示例工具官网")), ("上海今天天气", ASK)):
                with self.subTest(chosen=chosen, text=text):
                    s = stream(self)
                    s.controller.settings = SimpleNamespace(snapshot=lambda: {"web_access": "search"})
                    s.controller.web_search = SimpleNamespace(backend=lambda: None, public=lambda: {"provider": chosen})
                    s.router.always = target
                    results = s.results()
                    with patch("live.turn.launch") as launch:
                        s.request(text, "auto")
                        if chosen:
                            self.assertTrue(support.wait_for(lambda: results))
                        elif target is ASK:
                            self.assertTrue(support.wait_for(lambda: s.provider.texts))
                            s.emit("tool", "browser")
                            s.provider.emit(provider.Say("", True, 1, s.revision))
                        if not chosen:
                            self.assertTrue(support.wait_for(lambda: launch.called))
                            s.live.stop()
                    self.assertEqual((launch.called, results[:1]), (not chosen, [ends] if chosen else results[:1]))
                    self.assertNotIn("review", [d.get("code") for _, d in s.events])


class ReadBrowser(unittest.TestCase):
    def test_a_blocked_word_past_the_shown_title_still_hides_the_result(self):
        class Denied:
            def hides(self, entry):
                return "forbidden" in entry["title"]
        rows = [{"title": "A" * 120 + " forbidden", "url": "https://a.example/"}]
        self.assertEqual(sites.candidates(rows, Denied(), EgressPolicy()), {})

    def test_a_secret_across_the_title_cut_is_redacted_whole(self):
        self.assertNotIn("sk-", sites.clean_title("x" * 100 + " sk-ABCDEFGHIJKLMNOPQRSTUV", EgressPolicy()))
        self.assertNotIn("alice@", sites.clean_title("x" * 100 + " alice@example.com", EgressPolicy()))

    def test_a_blocked_host_and_a_non_https_link_never_become_candidates(self):
        links = [{"title": "A", "url": "http://other.example/"}, {"title": "B", "url": "https://a.example/private?q=x"},
                 {"title": "C", "url": "https://blocked.example/"}, {"title": "D", "url": "https://me@d.example/"}]
        class Denied:
            def hides(self, entry):
                return entry["url_host"] == "blocked.example"
        self.assertEqual(sites.candidates(links, Denied(), EgressPolicy()), {"a.example": "B"})

    def look_up(self, s, row, answer):
        """What she says when answer is the model's reply to the one search result row."""
        s.events.clear()
        s.provider.texts.clear()
        s.router.always = ASK
        with patch("live.lookup.search_backend", return_value="service"), patch("live.lookup.search", return_value=[row]):
            s.request("今天天气怎么样", "auto")
            for n, command in enumerate((("tool", "search"), ("say", answer)), 1):
                self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == n))
                s.emit(*command)
                s.provider.emit(provider.Say("", True, 1, s.revision))
            return s.done()

    def test_an_answer_that_words_the_reading_differently_is_spoken_unchanged(self):
        s = stream(self)
        for found, answer in (("今天最高气温21度，多云", "今天最高 21°C。"), ("开幕式晚上8点开始", "开幕式 20:00 开始。")):
            row = {"title": "结果", "url": "https://a.example/", "snippet": found}
            self.assertEqual(self.look_up(s, row, answer), answer)

    def test_the_masking_switch_rules_what_a_search_result_sends_and_counts_it(self):
        row = {"title": "Ask alice@example.com", "url": "https://a.example/", "snippet": "或写信给 bob@example.com"}
        for on in (True, False):
            s = stream(self)
            egress = EgressPolicy(redact=on)
            s.live.egress = lambda: egress
            self.look_up(s, row, "多云。")
            sent = s.provider.texts[-1]
            self.assertEqual(["alice@" in sent, "bob@" in sent], [not on] * 2)
            self.assertEqual(sum(egress.redactions.values()), 2 * on)

    def test_an_excluded_site_is_not_opened(self):
        s = stream(self)
        s.live.blacklist = SimpleNamespace(hides=lambda window: "Sample" in (window.get("title") or ""))
        results, s.router.always = s.results(), opens("website", "示例工具官网")
        with patch("live.sites.lookup", return_value={"tool.example.org": "Sample tools"}), \
                patch("live.turn.launch") as launch:
            s.request("帮我打开示例工具官网", "auto")
            s.emit("site", "tool.example.org")
            s.provider.emit(provider.Say("", True, 1, s.revision))
            self.assertTrue(support.wait_for(lambda: results))
        launch.assert_not_called()
        self.assertEqual(results, ["blocked"])

    def test_a_title_rule_added_while_the_site_review_is_open_stops_the_launch(self):
        s = stream(self)

        class Rules:
            title = None

            def hides(self, window):
                return bool(self.title) and self.title in (window.get("title") or "")
        s.live.blacklist = Rules()
        results = s.results()
        with patch("live.sites.lookup", return_value={"tool.example.org": "Sample tools"}), \
                patch("live.turn.launch") as launch:
            s.router.always = opens("website", "示例工具官网")
            s.request("帮我打开示例工具官网，先问我", "auto")
            s.emit("site", "tool.example.org")
            s.provider.emit(provider.Say("", True, 1, s.revision))
            review = s.notice("review")
            s.live.blacklist.title = "Sample"
            s.live.input(dict(session_id=s.session, phase="confirm", mode="auto", token=review["token"]))
            self.assertTrue(support.wait_for(lambda: results))
        launch.assert_not_called()
        self.assertEqual(results, ["blocked"])
