"""Chat history in the server: every mouth line lands in history_turns; the mouth's window survives a restart."""
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.characters import Repository  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.timeline import Timeline  # noqa: E402
from personal.history import History, terms  # noqa: E402
from personal.memory import Memory  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.inbox import Inbox  # noqa: E402
from infra.store import open_store  # noqa: E402
import test_server  # noqa: E402
from test_server import ScriptedMouth  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402
import test_speech  # noqa: E402
from test_history import history_rows  # noqa: E402
from test_turn import GatedMouth, relay_for  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
from support import deny_blacklist, serve_in_thread, wait_for  # noqa: E402

REPLY = ["[intent:greet]你来了", "，管理员。"]
SHOWN = "你来了，管理员。"
DEV = Repository()
NAMES = {cid: DEV.load_card(cid)["name"] for cid in DEV.ids()}


class HistoryServerCase(test_server.FeedServerCase):
    request, lines_until_final = test_server.SayTest.request, test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.data = tempfile.TemporaryDirectory()
        self.addCleanup(self.data.cleanup)
        self.db = Path(self.data.name) / "agentd.sqlite"
        self.server.history = History(self.store(), character_id=self.server.character)
        self.server.events_token = EVENTS
        self.fake = test_server.Script(REPLY)
        self.server.mouth = ScriptedMouth(self.fake, character="aster")

    def line(self, text, source="text"):
        conn, response = self.open_feed()
        status, body = self.request("POST", "/say", {"text": text, "source": source})
        self.assertEqual(status, 202)
        events = self.lines_until_final(response)
        conn.close()
        return body, events

    def past(self, index=-1):
        """The window the index-th stream was sent, then its text."""
        return self.fake.past(index)

    def store(self):
        db = open_store(self.db)
        self.addCleanup(db.close)
        return db

    def rows(self):
        return history_rows(History(self.store(), character_id="birch"))


class RestartTest(HistoryServerCase):
    def test_window_survives_a_restart(self):
        self.line("第一句")
        self.line("第二句")
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        # As main() does: a fresh History on the same file loads the new mouth's window.
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.server.character = "aster"  # main() restarts with the --character Companion passes
        self.server.character_agent = test_server.KernelLines(self.server)
        self.thread = serve_in_thread(self.server)
        self.server.history = History(self.store(), character_id=self.server.character)
        mouth = ScriptedMouth(self.fake, character="aster")
        mouth.history = self.server.history.window("aster", mouth.max_turns, NAMES)
        self.server.mouth = mouth
        self.line("第三句")
        # The reloaded window is what the live one was: replies with their markers.
        self.assertEqual(self.past(), ["第一句", "".join(REPLY), "第二句", "".join(REPLY), "第三句"])


class TurnFinalizationTest(HistoryServerCase):
    def assert_failed_settlement_releases_the_line(self, start_line, expected_reply):
        server = self.server
        store = server.history.db
        settle = server._turn_settled
        entered = threading.Event()
        workers = []
        failures = []

        def deny_conversation_read(action, table, _column, _db, _trigger):
            if action == sqlite3.SQLITE_READ and table == "conversations":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        def settle_with_read_failure(trace, *args, **kwargs):
            self.assertTrue(trace.get("conversation_id"))
            workers.append(threading.current_thread())
            store.set_authorizer(deny_conversation_read)
            try:
                settle(trace, *args, **kwargs)
            except sqlite3.DatabaseError as exc:
                failures.append(str(exc))
                raise
            finally:
                store.set_authorizer(None)
                entered.set()

        with patch.object(server, "_turn_settled", settle_with_read_failure), patch.object(threading, "excepthook") as escaped:
            line_id = start_line()
            self.assertTrue(entered.wait(2))
            self.assertEqual(len(workers), 1)
            workers[0].join(2)
            self.assertFalse(workers[0].is_alive())

        self.assertEqual(len(failures), 1)
        self.assertIn("prohibited", failures[0])
        lines = [item["data"] for item in server.feed.since(0)
                 if item["event"] == "line" and item["data"].get("line_id") == line_id]
        final = [line for line in lines if line["final"]]
        self.assertEqual(len(final), 1)
        self.assertFalse(final[0].get("error"))
        self.assertEqual("".join(line["text_delta"] for line in lines), expected_reply)
        self.assertEqual([(row["state"], row["reply"]) for row in history_rows(server.history) if row["turn_id"] == line_id],
                         [("completed", expected_reply)])
        self.assertEqual(server._streaming_lines, 0)
        self.assertFalse(server._live_lines)
        self.assertFalse(server._line_consent)
        escaped.assert_not_called()
        self.assertTrue(server.claim_line("fixture-follow-up", "Synthetic proactive follow-up"))
        wait_for(lambda: not server._live_lines)

    def test_storage_error_at_model_settlement_releases_proactive_admission(self):
        self.assert_failed_settlement_releases_the_line(lambda: self.line("Synthetic context")[0]["line_id"], SHOWN)


class TurnPrivacyAdmissionTest(HistoryServerCase):
    def setUp(self):
        # Only the turn worker should attempt the test's queued revocation.
        with patch.object(AgentdServer, "_tick_loop", lambda *_: None):
            super().setUp()
        self.enterContext(patch.object(self.server.character_agent, "cancel_sides", create=True))

    def check_privacy_write_failure(self, *, side=False, terminal_raises=False):
        server = self.server
        folder = Path(self.data.name)
        timeline = Timeline(folder / "timeline.sqlite", Blacklist(deny_blacklist(folder / "blacklist.json")))
        self.addCleanup(timeline.close)
        server.timeline = timeline
        with timeline.db:
            timeline.db.execute("INSERT INTO timeline (ts, segment, kind, text) VALUES (?, ?, ?, ?)",
                                (time.time(), 0, "key", "fabricated value"))
        started, release = threading.Event(), threading.Event()
        workers = []
        run = server._run_character_line
        publish = server.feed.publish
        failed_delivery = []

        def delayed(*args, **kwargs):
            workers.append(threading.current_thread())
            started.set()
            if release.wait(2):
                run(*args, **kwargs)

        def delivered(line_id):
            return [entry["data"] for entry in server.feed.since(0)
                    if entry["event"] == "line" and entry["data"].get("line_id") == line_id]

        def publish_line(event, data):
            if terminal_raises and event == "line":
                failed_delivery.append(data)
                raise RuntimeError("terminal write refused")
            return publish(event, data)

        source = "voice" if side else "text"
        try:
            with (patch.object(server, "_run_character_line", delayed),
                  patch.object(server.character_agent, "busy", return_value=side),
                  patch.object(server.character_agent, "prepare", wraps=server.character_agent.prepare) as prepare,
                  patch.object(timeline, "clear_typed_text", wraps=timeline.clear_typed_text) as clear,
                  patch.object(server.feed, "publish", side_effect=publish_line),
                  patch.object(threading, "excepthook") as escaped):
                status, accepted = self.request("POST", "/say", {"text": "Synthetic turn setup", "source": source})
                self.assertEqual(status, 202)
                self.assertTrue(started.wait(2))
                [cancel] = server._live_lines
                self.assertEqual(cancel in server._side_lines, side)
                if terminal_raises:
                    status, response = self.request("POST", "/turn/cancel", {"reason": "client_cancel"})
                    self.assertEqual(status, 202)
                    self.assertTrue(response["cancelled"]["line"])
                timeline.db.execute("PRAGMA query_only=ON")
                server.consent.revoke(("typed_text",))
                release.set()
                workers[0].join(2)
                self.assertFalse(workers[0].is_alive())
                prepare.assert_not_called()
                clear.assert_called_once_with()
                self.assertEqual(timeline.db.execute("SELECT text FROM timeline").fetchone()[0], "fabricated value")
                self.assertFalse(server._live_lines)
                self.assertFalse(server._side_lines)
                self.assertNotIn(cancel, server._line_consent)
                self.assertNotIn(cancel, server._line_context)
                self.assertNotIn(cancel, server._user_cut)
                self.assertTrue(server._turn_trace["done"])
                self.assertEqual(server._streaming_lines, 0)
                line_id = accepted["line_id"]
                events = delivered(line_id)
                if terminal_raises:
                    self.assertFalse(events)
                    escaped.assert_called_once()
                    self.assertEqual(str(escaped.call_args.args[0].exc_value), "terminal write refused")
                else:
                    escaped.assert_not_called()
                self.assertEqual([(e["final"], e["error"], e["text_delta"], e["intents"], e["points"], e["cancelled"], e["generation"])
                                  for e in events + failed_delivery], [(True, "unknown", "", [], [], terminal_raises, accepted["generation"])])
                self.assertEqual([(row["state"], row["reply"]) for row in history_rows(server.history) if row["turn_id"] == line_id],
                                 [("failed", "")])
            timeline.db.execute("PRAGMA query_only=OFF")
            server.sync_privacy()
            self.assertIsNone(timeline.db.execute("SELECT text FROM timeline").fetchone()[0])
            self.assertTrue(server.claim_line("privacy-recovered", "Synthetic proactive follow-up"))
            wait_for(lambda: not server._live_lines and server._turn_trace["done"])
            self.assertEqual(sum(line["final"] for line in delivered("privacy-recovered")), 1)
        finally:
            release.set()
            timeline.db.execute("PRAGMA query_only=OFF")
            server.timeline = None

    def test_persistent_privacy_failure_releases_the_main_turn_and_reports_failure(self):
        self.check_privacy_write_failure()

    def test_persistent_privacy_failure_releases_the_voice_side_turn_and_reports_failure(self):
        self.check_privacy_write_failure(side=True)

    def test_privacy_failure_releases_a_cancelled_turn_even_if_terminal_delivery_throws(self):
        self.check_privacy_write_failure(terminal_raises=True)


class CharacterSwitchTest(HistoryServerCase):
    def test_switch_loads_the_new_characters_window(self):
        self.server.mouth_factory = lambda cid: ScriptedMouth(self.fake, character=cid)
        self.line("第一句")
        self.assertEqual(self.request("POST", "/character", {"id": "birch"})[0], 200)
        self.line("第二句")
        self.assertEqual(self.past(), ["第二句"])
        rows = self.rows()
        self.assertEqual([(r["character_id"], r["persona_revision"]) for r in rows],
                         [("aster", DEV.revision("aster")), ("birch", DEV.revision("birch"))])
        window = History(self.store(), character_id="birch").window("birch", 8, NAMES)
        self.assertEqual([turn[1]["content"] for turn in window], ["".join(REPLY)])
        self.assertEqual(rows[0]["reply"], SHOWN)


class StateTest(HistoryServerCase):
    def test_interrupt_while_the_model_still_generates_keeps_the_heard_part(self):
        tts, relay = relay_for(self, segments=2)
        self.server.speech = relay
        self.fake.chunks, self.fake.delay = ["[intent:greet]你来了，管理员。", "今天测试都过了。"], 1.0
        conn, response = self.open_feed()
        self.assertEqual(self.request("POST", "/say", {"text": "你好"})[0], 202)
        test_speech.SpeechRelayTest.collect(self, relay, 1)
        speech_id = tts.bodies[0][1]["speech_id"]
        body = {"speech_id": speech_id, "clause_id": None, "state": "started", "sample": 0, "rate": 48000}
        self.assertEqual(self.request("POST", "/speech/playback", body)[0], 200)
        self.assertEqual(self.request("POST", "/speech/playback", {**body, "state": "interrupted", "sample": 44800,
                                                                   "reason": "barge_in"}),
                         (200, {"applied": True, "why": None}))
        self.assertTrue(self.server._live_lines)  # the receipt came before the row was written
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"], row["raw_reply"]),
                         ("interrupted", "你来了，管理员。今天测试都过了。", "你来了，"))
        self.fake.chunks, self.fake.delay = REPLY, 0.0
        self.line("下一句")
        self.assertEqual(self.past(), ["你好", "你来了，", "下一句"])

    def test_interrupt_of_a_line_only_shown_keeps_the_shown_part(self):
        self.fake.chunks, self.fake.hold = ["[intent:greet]你来了，管理员。", "今天测试都过了。"], threading.Event()
        conn, response = self.open_feed()
        self.assertEqual(self.request("POST", "/say", {"text": "你好"})[0], 202)
        self.assertTrue(wait_for(lambda: any(e["event"] == "line" and e["data"].get("text_delta")
                                             for e in self.server.feed.since(0))))
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel"})[0], 202)
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"]), ("interrupted", "你来了，管理员。"))
        self.fake.chunks, self.fake.hold = REPLY, None
        self.line("下一句")
        self.assertEqual(self.past(), ["你好", "你来了，管理员。", "下一句"])


class UnfinishedTurnTest(HistoryServerCase):
    """A turn's row exists from its start; agentd ending before the turn does leaves it failed."""
    LONG = ["[intent:greet]你来了，管理员。", "今天测试都过了。"]

    def crash(self, release):
        """agentd ends without settling its line, and a new one opens the same database as main() does."""
        old, thread = self.server, self.thread

        def drop():
            old.history, old.closing = None, True  # the old line writes nothing more, as in a killed process
            release.set()
            wait_for(lambda: not old._live_lines)
            old.shutdown()
            old.server_close()
            thread.join(2)
        self.addCleanup(drop)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.server.character = "aster"
        self.server.character_agent = test_server.KernelLines(self.server)
        self.thread = serve_in_thread(self.server)
        self.server.history = History(self.store(), character_id=self.server.character)
        self.recovered = self.server.history.recover()  # main() records each as a restarted_mid_reply failure

    def turns(self):
        return [(t["turn_id"], t["user_text"], t["reply"], t["raw_reply"], t["state"])
                for t in self.request("GET", "/history")[1]["turns"]]

    def hold_reply(self, text, **body):
        """A /say whose reply stops after its first chunk, which ends a clause; its line_id."""
        self.fake.chunks, self.fake.hold = self.LONG, threading.Event()
        status, said = self.request("POST", "/say", {"text": text, **body})
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: any(e["event"] == "line" and e["data"].get("text_delta")
                                             and e["data"].get("line_id") == said["line_id"]
                                             for e in self.server.feed.since(0))))
        return said["line_id"]

    def finish_reply(self):
        self.fake.hold.set()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))

    def written(self, text, reply):
        """Waits until the stored row of the turn saying text holds reply."""
        self.assertTrue(wait_for(lambda: (text, reply) in [(r["user_text"], r["reply"]) for r in self.rows()]))

    def listed(self):
        """What the page reads: /history, the active conversation's turns and the conversation list's entries."""
        active = self.server.history.conversations.active
        entries = [{k: c[k] for k in ("id", "turn_count", "preview", "updated_at")}
                   for c in self.request("GET", "/conversations")[1]["conversations"]]
        return (self.request("GET", "/history")[1], self.request("GET", f"/conversations/{active}/turns")[1], entries)

    def test_a_turn_in_progress_changes_nothing_the_page_lists(self):
        self.line("第一句")
        before = self.listed()
        line_id = self.hold_reply("你好")
        self.written("你好", "你来了，管理员。")
        self.assertEqual(self.listed(), before)
        self.assertIsNone(self.server.history.conversations.turn(self.server.history.conversations.active, line_id))
        self.finish_reply()
        self.assertEqual([(t["turn_id"], t["state"]) for t in self.request("GET", "/history")[1]["turns"]][0],
                         (line_id, "completed"))

    def test_a_finished_turn_keeps_the_time_she_said_it_not_when_its_reply_began(self):
        said_at, prepare = [], self.server.character_agent.prepare

        def slow(*args, **kwargs):
            [row] = self.rows()  # the row the turn began as it was said
            said_at.append(row["started_at"])
            self.assertTrue(wait_for(lambda: time.time() > said_at[0] + 0.01))
            return prepare(*args, **kwargs)
        self.server.character_agent.prepare = slow
        body, _ = self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        [turn] = self.request("GET", "/history")[1]["turns"]
        self.assertEqual((turn["turn_id"], turn["state"], turn["started_at"]), (body["line_id"], "completed", said_at[0]))

    def test_a_turn_whose_run_fails_is_listed_failed_with_her_words(self):
        def broken(*args, **kwargs):
            raise RuntimeError("harness down")
        self.server.character_agent.prepare = broken
        status, said = self.request("POST", "/say", {"text": "帮我记一下明天的会"})
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.turns(), [(said["line_id"], "帮我记一下明天的会", "", None, "failed")])
        self.assertEqual(History(self.store(), character_id="aster").recover(), [])  # failed by its run, not a restart

    def test_a_turn_the_user_stops_mid_reply_is_listed_with_what_was_shown(self):
        line_id = self.hold_reply("你好")
        self.written("你好", "你来了，管理员。")
        self.server.cancel_turn("client_cancel")
        self.finish_reply()
        self.assertEqual(self.turns(), [(line_id, "你好", "你来了，管理员。", "你来了，管理员。", "interrupted")])

    def test_a_turn_cancelled_before_her_run_starts_is_listed_as_cancelled(self):
        sync = self.server.sync_privacy

        def cancelled_meanwhile():
            if self.server._live_lines:  # the line's own first call, after its row was begun
                self.server.sync_privacy = sync
                self.server.cancel_turn("client_cancel")
            return sync()
        self.server.sync_privacy = cancelled_meanwhile
        status, said = self.request("POST", "/say", {"text": "帮我记一下明天的会"})
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.turns(), [(said["line_id"], "帮我记一下明天的会", "", None, "cancelled")])

    def test_speech_cut_mid_reply_keeps_what_was_heard_once_the_turn_ends(self):
        line_id = self.hold_reply("你好")
        self.written("你好", "你来了，管理员。")
        self.server._settle(line_id, "你来了")
        self.finish_reply()
        self.assertEqual(self.turns(), [(line_id, "你好", "你来了，管理员。今天测试都过了。", "你来了", "interrupted")])

    def test_speech_cut_after_the_turn_ends_keeps_what_was_heard(self):
        body, _ = self.line("你好")
        self.server._settle(body["line_id"], "你来了")
        self.assertEqual(self.turns(), [(body["line_id"], "你好", SHOWN, "你来了", "interrupted")])

    def test_speech_cut_mid_reply_with_nothing_heard_leaves_the_turn_cancelled(self):
        line_id = self.hold_reply("你好")
        self.written("你好", "你来了，管理员。")
        self.server._settle(line_id, "")
        self.assertEqual(self.turns(), [])
        self.finish_reply()
        self.assertEqual(self.turns(), [(line_id, "你好", "你来了，管理员。今天测试都过了。", "".join(self.LONG), "cancelled")])

    def test_the_users_words_outlive_agentd_ending_before_her_reply_begins(self):
        entered, release = threading.Event(), threading.Event()
        prepare = self.server.character_agent.prepare

        def stuck(*args, **kwargs):
            entered.set()
            release.wait(5)
            return prepare(*args, **kwargs)
        self.server.character_agent.prepare = stuck
        status, said = self.request("POST", "/say", {"text": "帮我记一下明天的会"})
        self.assertEqual(status, 202)
        self.assertTrue(entered.wait(2))
        self.crash(release)
        self.assertEqual(self.turns(), [(said["line_id"], "帮我记一下明天的会", "", None, "failed")])
        self.assertEqual(self.recovered, [(said["line_id"], "text")])

    def test_the_reply_written_up_to_its_last_clause_outlives_agentd_ending_mid_reply(self):
        line_id = self.hold_reply("你好")
        self.assertTrue(wait_for(lambda: [r["reply"] for r in self.rows()] == ["你来了，管理员。"]))
        self.crash(self.fake.hold)
        self.assertEqual(self.turns(), [(line_id, "你好", "你来了，管理员。", self.LONG[0], "failed")])
        self.assertEqual(self.recovered, [(line_id, "text")])
        self.assertEqual(self.server.history.recover(), [])  # named once, not at every start
        active = self.server.history.conversations.active
        self.assertEqual([(t["turn_id"], t["user_text"], t["reply"], t["state"])
                          for t in self.request("GET", f"/conversations/{active}/turns")[1]["turns"]],
                         [(line_id, "你好", "你来了，管理员。", "failed")])

    def test_a_clause_still_being_written_reaches_the_row_a_tenth_of_a_second_after_its_last_write(self):
        now = [1000.0]
        self.server.clock = lambda: now[0]
        mouth = self.server.mouth = GatedMouth(test_server.Script(["她说甲乙丙丁戊", "己庚辛壬癸", "子丑寅卯", "。"]),
                                               character="aster")
        self.assertEqual(self.request("POST", "/say", {"text": "你好"})[0], 202)

        def written_after_step(reply):
            self.assertTrue(wait_for(mouth.idle.is_set))
            mouth.step()
            self.assertTrue(wait_for(mouth.idle.is_set))
            self.assertEqual([r["reply"] for r in self.rows()], [reply])
        written_after_step("")  # no clause ended yet
        now[0] += 0.08
        written_after_step("")
        now[0] += 0.04
        written_after_step("她说甲乙丙丁戊己庚辛壬癸子丑寅卯")
        mouth.step()
        self.assertTrue(wait_for(mouth.idle.is_set))
        mouth.step()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))

    def test_a_finished_turn_leaves_one_row_as_its_end_wrote_it(self):
        body, _ = self.line("你好")
        store = self.store()
        [row] = self.rows()
        self.assertEqual({k: row[k] for k in ("turn_id", "source", "character_id", "persona_revision", "user_text",
                                              "reply", "raw_reply", "state")},
                         {"turn_id": body["line_id"], "source": "text", "character_id": "aster",
                          "persona_revision": DEV.revision("aster"), "user_text": "你好", "reply": SHOWN,
                          "raw_reply": "".join(REPLY), "state": "completed"})
        self.assertLessEqual(row["started_at"], row["ended_at"])
        self.assertEqual(store.execute("SELECT rowid, body FROM history_fts").fetchall(),
                         [(row["id"], " ".join(terms("你好 " + SHOWN)))])
        self.assertEqual(store.execute("SELECT COUNT(*) FROM conversation_turns").fetchone()[0], 1)
        self.assertEqual([c["title"] for c in self.server.history.conversations.list()], ["你好"])
        active = self.server.history.conversations.active
        self.assertEqual(row["conversation_id"], active)
        self.assertEqual(self.request("GET", "/history")[1]["turns"], [row])
        self.assertEqual(self.request("GET", f"/conversations/{active}/turns")[1]["turns"],
                         [{k: row[k] for k in row if k != "conversation_id"}])
        self.assertEqual(History(store, character_id="aster").recover(), [])  # a start after it names no unfinished turn

    def test_a_line_whose_fact_is_deleted_mid_reply_keeps_no_words(self):
        line_id = self.hold_reply("你好")
        self.assertTrue(wait_for(lambda: [r["reply"] for r in self.rows()] == ["你来了，管理员。"]))
        self.server._memories_changed({"fact-1"}, deleted=True, said=[line_id])
        self.assertEqual(self.turns(), [])
        self.finish_reply()
        self.assertEqual(self.turns(), [(line_id, "", "", None, "cancelled")])
        self.assertEqual(self.store().execute("SELECT COUNT(*) FROM history_fts").fetchone()[0], 0)

    def test_a_turn_said_not_to_be_remembered_stores_no_row_mid_reply_or_after(self):
        self.hold_reply("这句别记", no_memory=True)
        self.assertEqual(self.rows(), [])
        self.finish_reply()
        self.assertEqual(self.rows(), [])

    def test_a_proactive_line_keeps_its_cue_without_its_aim_and_no_row_before_its_end(self):
        cue = '<event kind="look">\n用户在看文档\n</event>\n目的：提醒休息'
        self.fake.chunks, self.fake.hold = self.LONG, threading.Event()
        self.assertTrue(self.server.claim_line("p-1", cue))
        self.assertTrue(wait_for(lambda: any(e["event"] == "line" and e["data"].get("text_delta")
                                             for e in self.server.feed.since(0))))
        self.assertEqual(self.rows(), [])
        self.finish_reply()
        self.assertEqual([(r["user_text"], r["state"]) for r in self.rows()],
                         [('<event kind="look">\n用户在看文档\n</event>', "completed")])


class ClearTest(HistoryServerCase):
    def clear_mid_line(self, path, keys):
        """path is deleted while a line streams; that line must leave no row, window turn or trace behind."""
        self.server.memory = Memory(self.store())
        self.server.trace = TraceStore(self.store(), producer_epoch=self.server.registry.epoch)
        first = self.line("第一句")[0]["line_id"]
        self.fake.chunks, self.fake.delay = ["[intent:explain]一"] + ["二"] * 10, 0.05
        conn, response = self.open_feed()
        self.assertEqual(self.request("POST", "/say", {"text": "长句"})[0], 202)
        self.assertEqual(self.next_event(response)["event"], "turn_accepted")
        self.next_event(response)
        # the line's row, begun at its start, is what the clear has to delete
        self.assertTrue(wait_for(lambda: ("长句", "failed") in [(r["user_text"], r["state"]) for r in self.rows()]))
        status, body = self.request("DELETE", path)
        self.assertEqual((status, set(body)), (200, keys))  # the cancelled row may land before the clear or not at all
        # a reconnecting client is replayed a cleared line's end alone, without its words
        self.assertEqual([(i["data"]["final"], i["data"]["text_delta"]) for i in self.server.feed.since(0)
                          if i["event"] == "line" and i["data"]["line_id"] == first], [(True, "")])
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.rows(), [])
        self.assertEqual(self.server.history.unfinished, set())  # a line the clear outlived keeps nothing hidden
        self.assertEqual(self.server.mouth.history, [])
        self.assertEqual(dict(self.server._line_entries), {})
        self.assertEqual(self.store().execute("SELECT COUNT(*) FROM trace_events").fetchone()[0], 0)

    def test_clearing_history_from_memory_mid_line_keeps_that_line_out(self):
        self.clear_mid_line("/memory?scope=history", {"facts_deleted", "history_deleted"})

    def test_a_line_that_outlives_the_cancel_still_stores_nothing(self):
        self.server.cancel_turn = lambda reason: None  # the line finishes after the clear
        self.clear_mid_line("/memory?scope=all", {"facts_deleted", "history_deleted"})

    def test_a_clear_whose_unread_lines_stay_in_the_inbox_file_is_not_reported_done(self):
        self.server.memory = Memory(self.store())
        path = Path(self.data.name) / "inbox.json"
        self.server.inbox.keep(path, "launch-1")
        self.server.inbox.add_unread({"kind": "thought", "id": "t1", "text": "私密想法"})

        def unread_after_restart():
            again = Inbox(lambda event, data: None)
            again.keep(path, "launch-1")
            return again.view()["unread"]

        with patch("daemon.inbox.atomic_write_json", side_effect=OSError(28, "No space left on device")):
            status, body = self.request("DELETE", "/memory?scope=history")
        self.assertEqual((status, body.get("error")), (500, "internal_error"))
        self.assertEqual(unread_after_restart(), {"count": 1, "text": "私密想法"})
        status, body = self.request("DELETE", "/memory?scope=history")  # asked again with room on the disk
        self.assertEqual((status, unread_after_restart()), (200, None))


if __name__ == "__main__":
    unittest.main()
