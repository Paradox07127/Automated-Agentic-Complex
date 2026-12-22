from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401  (builds the dev library's package files)

from personal.history import PAGE_MAX, History  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from infra.store import open_store  # noqa: E402

NAMES = {"aster": "示例甲", "voice_a_alt": "别人"}


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, stored=True)[0][::-1]


class HistoryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        make_private_dir(self.tmp.name)  # as agentd makes its state directory
        self.path = Path(self.tmp.name) / "agentd.db"
        self.db = open_store(self.path)
        self.now = 1000.0
        self.history = History(self.db, clock=lambda: self.now, character_id="aster")

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def add(self, user_text, reply, state="completed", character_id="aster", source="text"):
        self.now += 1
        return self.history.record(turn_id=f"t-{user_text}", source=source, character_id=character_id,
                                   persona_revision="abc", user_text=user_text, reply=reply, state=state,
                                   started_at=self.now - 0.5)

    def test_store_file_is_private_and_wal(self):
        support.assert_private(self, self.path)
        self.assertEqual(self.db.execute("PRAGMA journal_mode").fetchone()[0], "wal")

    def test_window_excludes_other_characters_topics(self):
        self.add("一", "壹", character_id="voice_a_alt")
        self.add("二", "贰", character_id="stranger")
        self.add("三", "叁")
        replies = [turn[1]["content"] for turn in self.history.window("aster", 8, NAMES)]
        self.assertEqual(replies, ["叁"])

    def test_clear_and_export(self):
        self.add("一", "壹")
        self.add("二", "贰")
        self.assertEqual([r["user_text"] for r in history_rows(self.history)], ["一", "二"])
        self.assertEqual(self.history.clear(), 2)
        self.assertEqual(history_rows(self.history), [])
        self.assertEqual(self.history.window("aster", 8, NAMES), [])

    def test_clear_deletes_the_conversations_settled_jobs_and_leaves_running_ones_to_their_worker(self):
        from character_agent.services.jobs import JobStore
        from personal.memory import Memory
        jobs = JobStore(Memory(self.db))
        done = jobs.submit("对话里做完的工作", {}, conversation_id=self.history.conversations.active)["job_id"]
        self.assertEqual(jobs.claim()["job_id"], done)
        jobs.settle(done, "succeeded", {})
        running = jobs.submit("对话里还在做的工作", {}, conversation_id=self.history.conversations.active)["job_id"]
        loose = jobs.submit("不属于对话的工作", {})["job_id"]
        self.assertEqual(jobs.claim()["job_id"], running)  # its lease
        self.history.clear()
        left = {table: {r[0] for r in self.db.execute(f"SELECT job_id FROM {table}")}
                for table in ("personal_jobs", "personal_job_events", "personal_job_leases", "personal_job_runs")}
        self.assertEqual(left, {"personal_jobs": {running, loose}, "personal_job_events": {running, loose},
                                "personal_job_leases": {running}, "personal_job_runs": {running, loose}})

    def test_window_leaves_out_a_turn_with_nothing_heard(self):
        self.add("天气", "")
        self.add("部署", "部署好了")
        self.history.interrupt("t-部署", " ")
        self.add("测试", "都过了")
        self.assertEqual([user["content"] for user, _ in self.history.window("aster", 8, {})], ["测试"])

    def resumed(self):
        self.now += 1
        return self.history.record(turn_id="t-resume", source="text", character_id="aster", persona_revision="abc",
                                   user_text="提醒我月底前续费", reply="好的", state="completed",
                                   started_at=self.now - 0.5, resume_run_id="character-1")

    def test_a_resumed_row_shows_no_user_text_to_the_ui_with_the_same_keys(self):
        self.add("你好", "你好呀")
        self.resumed()
        rows, _ = self.history.page()
        self.assertEqual([(r["user_text"], r["reply"]) for r in rows], [("", "好的"), ("你好", "你好呀")])
        self.assertEqual(set(rows[0]), set(rows[1]))
        turns = self.history.conversations.turns(self.history.conversations.active)["turns"]
        self.assertEqual([(r["user_text"], r["reply"]) for r in turns], [("你好", "你好呀"), ("", "好的")])
        self.assertEqual(set(turns[0]), set(turns[1]))

    def test_a_resumed_row_is_interrupted_and_retracted_by_its_own_turn_id(self):
        self.resumed()
        self.assertEqual(self.history.interrupt("t-resume", "听到的半句"), 1)
        self.assertEqual([(r["state"], r["reply"]) for r in history_rows(self.history)], [("interrupted", "听到的半句")])
        self.assertEqual(self.history.retract("t-resume", blank=True), 1)
        self.assertEqual([(r["state"], r["user_text"], r["reply"]) for r in history_rows(self.history)],
                         [("cancelled", "", "")])

    def stored(self):
        """Every history row, search entry and conversation title as stored."""
        return (history_rows(self.history), self.db.execute("SELECT rowid, body FROM history_fts").fetchall(),
                self.db.execute("SELECT id, title FROM conversations ORDER BY id").fetchall())

    def test_a_row_begun_failed_and_finished_stores_what_one_record_at_the_end_does(self):
        def stored(history):
            rows = [{k: v for k, v in r.items() if k not in ("event_id", "conversation_id")} for r in history_rows(history)]
            return (rows, history.db.execute("SELECT rowid, body FROM history_fts").fetchall(),
                    [(c["title"], c["turn_count"], c["preview"]) for c in history.conversations.list()])

        ended = History(open_store(Path(self.tmp.name) / "ended.db"), clock=lambda: self.now, character_id="aster")
        self.addCleanup(ended.db.close)
        turn = dict(turn_id="t-1", source="text", character_id="aster", user_text="明天几点开会")
        for state in ("completed", "interrupted", "cancelled", "failed"):
            with self.subTest(state=state):
                self.history.clear()
                ended.clear()
                self.now += 1
                event_id = self.history.record(**turn, persona_revision="old", reply="", state="failed",
                                               started_at=self.now - 2, unfinished=True)
                self.history.progress(event_id, "九点", "[intent:explain]九点")
                ended.record(**turn, persona_revision="abc", reply="九点，在三楼。", state=state, started_at=self.now - 1,
                             raw_reply="[intent:explain]九点，在三楼。")
                self.history.finish(event_id, persona_revision="abc", reply="九点，在三楼。", state=state,
                                    started_at=self.now - 1, raw_reply="[intent:explain]九点，在三楼。")
                self.assertEqual(stored(self.history), stored(ended))

    def begin(self, user_text="二", reply="贰"):
        """A turn's row begun as agentd begins it, with the reply written so far; its event_id."""
        self.now += 1
        event_id = self.history.record(turn_id="t-live", source="text", character_id="aster", persona_revision="abc",
                                       user_text=user_text, reply="", state="failed", started_at=self.now,
                                       unfinished=True)
        self.history.progress(event_id, reply, reply)
        return event_id

    @staticmethod
    def listed(history):
        """What lists the turns: /history as shown and as stored, the active conversation's turns and its entry."""
        conversations = history.conversations
        return (history.page()[0], history.page(stored=True)[0], conversations.turns(conversations.active)["turns"],
                [(c["turn_count"], c["preview"], c["updated_at"]) for c in conversations.list()])

    def test_a_turn_still_running_here_is_in_no_list_until_it_ends(self):
        self.add("一", "壹")
        before = self.listed(self.history)
        event_id = self.begin()
        self.assertEqual(self.listed(self.history), before)
        self.assertIsNone(self.history.conversations.turn(self.history.conversations.active, "t-live"))
        self.history.finish(event_id, persona_revision="abc", reply="贰叁", state="completed", started_at=self.now)
        self.assertEqual([(r["user_text"], r["reply"], r["state"]) for r in history_rows(self.history)],
                         [("一", "壹", "completed"), ("二", "贰叁", "completed")])

    def test_a_turn_still_running_does_not_title_its_conversation_until_it_ends(self):
        event_id = self.begin("明天几点开会")
        self.assertEqual([(c["title"], c["turn_count"]) for c in self.history.conversations.list()], [("新对话", 0)])
        self.history.finish(event_id, persona_revision="abc", reply="九点", state="completed", started_at=self.now)
        self.assertEqual([(c["title"], c["turn_count"]) for c in self.history.conversations.list()],
                         [("明天几点开会", 1)])

    def test_a_running_turn_taken_back_stays_taken_back_when_it_ends(self):
        for blank in (True, False):
            with self.subTest(blank=blank):
                self.history.clear()
                kept = self.history.record(turn_id="t-kept", source="text", character_id="aster", persona_revision="abc",
                                           user_text="天气怎么样", reply="", state="failed", started_at=self.now,
                                           unfinished=True)
                event_id = self.begin("我的门禁密码", "菠萝")
                self.history.retract("t-live", blank=blank)
                self.history.finish(event_id, persona_revision="abc", reply="菠萝 pineapple", state="completed",
                                    started_at=self.now, raw_reply="菠萝 pineapple")
                self.history.finish(kept, persona_revision="abc", reply="今天晴", state="completed", started_at=self.now)
                words = ("", "", None) if blank else ("我的门禁密码", "菠萝 pineapple", "菠萝 pineapple")
                self.assertEqual([(r["turn_id"], r["state"], r["user_text"], r["reply"], r["raw_reply"])
                                  for r in history_rows(self.history)],
                                 [("t-kept", "completed", "天气怎么样", "今天晴", None), ("t-live", "cancelled", *words)])
                self.assertEqual(self.history.search("pineapple 菠萝 门禁", skip_recent=0), [])
                self.assertEqual([turn[1]["content"] for turn in self.history.window("aster", 8, NAMES)], ["今天晴"])
                self.assertEqual([c["title"] for c in self.history.conversations.list()],
                                 ["天气怎么样" if blank else "我的门禁密码"])

    def test_a_clear_that_fails_keeps_a_running_turn_out_of_the_lists(self):
        self.add("一", "壹")
        event_id = self.begin()
        before = self.listed(self.history)
        with mock.patch.object(self.history.conversations, "clear", side_effect=sqlite3.OperationalError("stuck")):
            with self.assertRaises(sqlite3.OperationalError):
                self.history.clear()
        self.db.commit()
        self.assertEqual(self.history.unfinished, {event_id})
        self.assertEqual(self.listed(self.history), before)

    def test_a_turn_its_process_never_ended_is_listed_failed_with_what_it_wrote(self):
        self.begin()
        reopened = History(open_store(self.path), character_id="aster")  # as main() opens it after a restart
        self.addCleanup(reopened.db.close)
        conversations = reopened.conversations
        self.assertEqual([(r["turn_id"], r["user_text"], r["reply"], r["state"]) for r in reopened.page()[0]],
                         [("t-live", "二", "贰", "failed")])
        self.assertEqual([(r["user_text"], r["reply"], r["state"])
                          for r in conversations.turns(conversations.active)["turns"]], [("二", "贰", "failed")])

    def test_a_turn_whose_end_fails_to_store_is_listed_failed_with_what_it_wrote(self):
        event_id = self.begin()
        self.db.set_authorizer(lambda action, table, *_: sqlite3.SQLITE_DENY
                               if action == sqlite3.SQLITE_UPDATE and table == "history_turns" else sqlite3.SQLITE_OK)
        with self.assertRaises(sqlite3.DatabaseError):
            self.history.finish(event_id, persona_revision="abc", reply="贰叁", state="completed", started_at=self.now)
        self.db.set_authorizer(None)
        self.assertEqual([(r["user_text"], r["reply"], r["state"]) for r in self.history.page()[0]],
                         [("二", "贰", "failed")])

    def test_a_reply_written_after_its_row_was_retracted_does_not_bring_words_back(self):
        event_id = self.history.record(turn_id="t-1", source="text", character_id="aster", persona_revision="abc",
                                       user_text="我的门禁密码", reply="", state="failed", started_at=self.now)
        self.history.retract("t-1", blank=True)
        self.history.progress(event_id, "记下了", "记下了")
        self.assertEqual([(r["state"], r["user_text"], r["reply"], r["raw_reply"]) for r in history_rows(self.history)],
                         [("cancelled", "", "", None)])

    def test_a_line_whose_save_fails_midway_leaves_no_words_once_its_conversation_is_deleted(self):
        conversation = self.history.conversations.active
        # the line's row is written, then finding its conversation fails before the row is linked to it
        with mock.patch.object(self.history.conversations, "_active",
                               side_effect=sqlite3.OperationalError("database is locked")):
            with self.assertRaises(sqlite3.OperationalError):
                self.add("我的银行卡密码是多少", "不告诉你")
        revision = self.history.conversations.get(conversation)["revision"]
        self.history.conversations.begin_delete(conversation, {"expected_version": revision})
        self.assertEqual(self.db.execute("SELECT user_text FROM history_turns").fetchall(), [])
        self.assertEqual(self.db.execute("SELECT body FROM history_fts").fetchall(), [])

    def test_a_retract_interrupt_or_clear_that_fails_midway_stores_none_of_it(self):
        self.add("天气怎么样", "今天晴")
        before = self.stored()
        # the conversation's title is reset, then blanking the row fails
        self.db.execute("CREATE TEMP TRIGGER stuck BEFORE UPDATE ON history_turns BEGIN SELECT RAISE(ABORT, 'stuck'); END")
        with self.assertRaises(sqlite3.Error):
            self.history.retract("t-天气怎么样", blank=True)
        self.db.execute("DROP TRIGGER stuck")
        self.db.commit()  # another component's commit on the shared connection
        self.assertEqual(self.stored(), before)
        # the row keeps only what was heard, then its search entry fails
        with mock.patch("personal.history._body", side_effect=sqlite3.OperationalError("stuck")):
            with self.assertRaises(sqlite3.OperationalError):
                self.history.interrupt("t-天气怎么样", "今天")
        self.db.commit()
        self.assertEqual(self.stored(), before)
        # the rows and search entries go, then forgetting the journal fails before the conversations go
        with mock.patch.object(self.history.conversations, "_forget_journal",
                               side_effect=sqlite3.OperationalError("stuck")):
            with self.assertRaises(sqlite3.OperationalError):
                self.history.clear()
        self.db.commit()
        self.assertEqual(self.stored(), before)

    def test_store_overwrites_what_it_deletes(self):
        self.assertEqual(self.db.execute("PRAGMA secure_delete").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
