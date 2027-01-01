"""Work-memory L1: closed segments get one model call each, and none for what is paused, hidden or already read."""
import datetime
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from observation.blacklist import Blacklist
import worklog_case
from worklog_case import Client

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
MIN, HOUR = 60, 3600


def summary(**fields):
    return {"title": "修 HostLink 断线重连", "goal": "断线后自动恢复会话", "did": [],
            "outcome": "swift test 通过", "status": "done", "next_steps": [],
            "task_hint": "HostLink 断线", "project": "Endfield", **fields}


class WorkLogL1Test(worklog_case.WorkLogCase):
    def session(self, start=T0, session="s1"):
        prompt = self.obs.add(start, "prompt_submit", {"prompt": "请修好 HostLink 断线重连，我喜欢先写测试"}, session)
        test = self.obs.add(start + 2 * MIN, "tool_end", {"tool_input": {"command": "swift test"},
                                                          "tool_response": {"stdout": "Executed 12 tests, with 0 failures"}},
                            session, tool="Bash")
        self.obs.add(start + 3 * MIN, "prompt_submit", {"prompt": "再跑一遍"}, session)
        stop = self.obs.add(start + 5 * MIN, "stop", {"last_assistant_message": "加了指数退避重连，测试通过"}, session)
        return prompt, test, stop

    def rows(self, day="2026-11-04"):
        return self.service.log.sessions_on(day)

    def test_open_segments_wait_and_paused_memory_does_nothing(self):
        self.session()
        self.now = T0 + 10 * MIN
        self.service.tick(self.now)
        self.assertEqual(self.rows(), [])
        self.paused = True
        self.now = T0 + 30 * MIN
        self.service.tick(self.now)
        self.assertEqual(self.rows(), [])

    def test_while_she_is_hidden_nothing_is_asked_and_once_shown_the_segment_is_summarized_once(self):
        self.session()
        self.service.client = Client([summary()])
        self.hidden = True
        self.now = T0 + 30 * MIN
        with self.assertNoLogs("character_agent.services.worklog", level="DEBUG"):
            self.service.tick(self.now)
        self.assertEqual(self.service.client.calls, [])
        self.hidden = False
        for self.now in (T0 + 40 * MIN, T0 + 41 * MIN):
            self.service.tick(self.now)
        self.assertEqual([c["purpose"] for c in self.service.client.calls], ["worklog_fast"])
        told = self.service.client.calls[0]["messages"][0]["content"]
        self.assertIn("加了指数退避重连，测试通过", told)
        self.assertNotIn("请修好 HostLink 断线重连", told)
        self.assertEqual([r["state"] for r in self.rows()], ["completed"])

    def test_a_summary_with_a_longer_title_than_asked_for_is_kept(self):
        self.session()
        self.service.client = Client([summary(title="修重连" * 40)])
        self.now = T0 + 30 * MIN
        self.service.tick(self.now)
        self.assertEqual([(r["state"], r["body"]["title"]) for r in self.rows()], [("completed", "修重连" * 40)])

    def test_words_of_the_user_s_that_got_no_answer_keep_the_work_open(self):
        self.session()
        self.obs.add(T0 + 6 * MIN, "prompt_submit", {"prompt": "再加一个超时"})
        self.service.client = Client([summary(status="done")])
        self.now = T0 + 40 * MIN
        self.service.tick(self.now)
        self.assertEqual([r["status"] for r in self.rows()], ["ongoing"])

    def test_a_segment_that_waits_alone_holds_no_other_one(self):
        self.session()
        self.session(session="s2")
        self.now = T0 + 30 * MIN
        for self.away, states in (("timeout", {"pending"}), (None, {"pending", "completed"})):
            self.service.client = Client([ValueError("timeout"), summary()])
            self.service.tick(self.now)
            self.assertEqual({r["state"] for r in self.rows()}, states)

    def test_a_segment_that_failed_before_is_asked_after_those_that_did_not(self):
        self.session()
        self.session(T0 + 5 * MIN, "s2")
        self.now, asked = T0 + 40 * MIN, []

        def run(*_, item, **__):
            asked.append(item)
            raise ValueError("timeout")
        self.service.client = SimpleNamespace(run=run)
        self.service.tick(self.now)
        first, second = asked
        asked.clear()
        self.tried = {first}
        self.service.tick(self.now)
        self.assertEqual(asked, [second, first])

    def test_a_segment_that_grew_after_its_last_try_gets_all_its_tries_again(self):
        self.session()
        self.service.client = Client([summary(title="")] * 4 + [summary()])
        for self.now in (T0 + 30 * MIN, T0 + 41 * MIN, T0 + 52 * MIN, T0 + 63 * MIN):
            self.service.tick(self.now)
        self.assertEqual(([r["state"] for r in self.rows()], len(self.service.client.calls)), (["failed"], 3))
        self.obs.add(T0 + 7 * MIN, "stop", {"last_assistant_message": "又补了超时测试"})
        for self.now in (T0 + 74 * MIN, T0 + 85 * MIN):
            self.service.tick(self.now)
        self.assertEqual(([r["state"] for r in self.rows()], len(self.service.client.calls)), (["completed"], 5))

    def test_an_item_without_words_is_left_out(self):
        self.session()
        self.service.client = Client([summary(did=[
            {"text": "加了指数退避重连"}, {"text": "说是都改好了"}, {"text": " "}])])
        self.now = T0 + 30 * MIN
        self.service.tick(self.now)
        self.assertEqual([item["text"] for item in self.rows()[0]["body"]["did"]], ["加了指数退避重连", "说是都改好了"])

    def test_a_segment_that_ended_without_an_answer_is_kept_in_the_user_s_words_and_asks_no_model(self):
        self.obs.add(T0, "prompt_submit", {"prompt": "请修好断线重连\n先写测试"})
        self.obs.add(T0 + 5 * MIN, "tool_end", {"tool_input": {"command": "swift build"}}, tool="Bash")
        self.obs.add(T0 + 6 * MIN, "tool_end", {"tool_input": {"command": "ls"}}, "s2", tool="Bash")
        self.obs.add(T0 + 12 * MIN, "tool_end", {"tool_input": {"command": "ls"}}, "s2", tool="Bash")
        self.service.client = Client([])
        self.now = T0 + 90 * MIN
        self.service.tick(self.now)
        self.assertEqual(self.service.client.calls, [])
        [row] = self.rows()
        self.assertEqual((row["state"], row["title"], row["status"], row["body"]["outcome"]), ("completed", "请修好断线重连 先写测试", "unknown", ""))

    def test_after_a_restart_a_completed_segment_is_not_resummarized_from_expired_text(self):
        self.session()
        self.service.client = Client([summary()])
        self.now = T0 + 30 * MIN
        self.service.tick(self.now)
        before = self.rows()
        self.assertEqual([r["state"] for r in before], ["completed"])
        # A restart forgets what was held; by then the entries' text has expired to blanks.
        self.service.held = {}
        self.obs.log.expire(T0 + 24 * 3600 + HOUR)
        self.service.client = Client([summary(title="空白")])
        self.now = T0 + 24 * 3600
        self.service.tick(self.now)
        self.assertEqual(self.service.client.calls, [])
        self.assertEqual(self.rows(), before)
        with patch.object(self.service.log, "sessions_on", side_effect=AssertionError("read again")):
            self.service._sessions_tick(self.now + 1)

    def test_a_new_segment_whose_project_or_folder_the_lists_hide_is_never_sent_to_the_model(self):
        lists = Blacklist(Path(self.tmp.name) / "blacklist.json")
        self.service.log.blacklist = lists
        self.service.client = Client([summary()])
        self.now = T0 + 30 * MIN
        # The entries' own windows pass; only the session's folder names what the user hides.
        for rule, start, session in (("Endfield", T0, "s1"), ("/Users/u/Endfield", T0 + 30 * MIN, "s2")):
            with self.subTest(rule=rule):
                lists.add("titles", rule)
                self.session(start, session=session)
                self.now = start + 30 * MIN
                self.service.tick(self.now)
                self.assertEqual(self.service.client.calls, [])
                self.assertEqual(self.rows(), [])
                lists.remove("titles", rule)
                self.service.held = {}
        # A rule on something else leaves them summarized.
        lists.add("titles", "payroll")
        self.service.client = Client([summary(), summary()])
        self.now += MIN
        self.service.tick(self.now)
        self.assertEqual([c["purpose"] for c in self.service.client.calls], ["worklog_fast", "worklog_fast"])
        self.assertEqual([r["state"] for r in self.rows()], ["completed", "completed"])

    def test_a_row_written_from_an_earlier_row_takes_its_consents(self):
        log = self.service.log
        self.session()
        self.service.client = Client([summary(status="ongoing")])
        self.now = T0 + 30 * MIN
        self.service.tick(self.now)

        def day(period, date, requires):
            log.put_day(period, date, {"headline": "前一天", "body": {"projects": [], "open_loops": []},
                                       "inject": "", "partial": False, "sources": [], "requires": requires})
        day("day", "2026-11-03", ["agent_sessions", "screenshots"])
        day("week", "2026-10-26", ["agent_sessions", "background_screenshots"])
        self.service.deep = Client([{"headline": "修好 HostLink 断线重连", "projects": [], "open_loops": []},
                                    {"headline": "本周修好 HostLink", "projects": [], "open_loops": []}])
        self.assertEqual(self.service._write("day", "2026-11-04", log.generation), "completed")
        self.assertEqual(self.service._write("week", "2026-11-02", log.generation), "completed")
        self.assertIn("screenshots", log.day("2026-11-04")["requires"])
        self.assertIn("screenshots", log.day("2026-11-02", "week")["requires"])
        self.assertIn("background_screenshots", log.day("2026-11-02", "week")["requires"])
        # Revoking a consent only an earlier row used takes the rows written from it too.
        log.delete_permissions({"background_screenshots"})
        self.assertEqual(log.day("2026-11-02", "week"), None)
        log.delete_permissions({"screenshots"})
        self.assertEqual(log.day("2026-11-04"), None)
        # The user's words to a coding tool are governed by agent_sessions alone.
        log.delete_permissions({"typed_text"})
        self.assertEqual(len(self.rows()), 1)
        log.delete_permissions({"agent_sessions"})
        self.assertEqual(self.rows(), [])
