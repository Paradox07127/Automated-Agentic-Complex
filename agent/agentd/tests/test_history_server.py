"""Chat history in the server: every mouth line lands in history_turns; the mouth's window survives a restart."""
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain import characters  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.timeline import Timeline  # noqa: E402
from personal.history import PAGE_MAX, History  # noqa: E402
from personal.memory import Memory  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
from infra.store import open_store  # noqa: E402
import test_server  # noqa: E402
from test_server import ScriptedMouth  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402
import test_speech  # noqa: E402
from test_turn import relay_for, wait_for  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
from support import deny_blacklist, serve_in_thread  # noqa: E402

REPLY = ["[intent:greet]你来了", "，管理员。"]
SHOWN = "你来了，管理员。"
NAMES = {cid: characters.load_card(cid)["name"] for cid in characters.ids()}


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, stored=True)[0][::-1]


class HistoryServerCase(test_server.FeedServerCase):
    request, lines_until_final = test_server.SayTest.request, test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.data = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.data.cleanup)
        self.db = Path(self.data.name) / "agentd.sqlite"
        self.server.history = History(open_store(self.db), character_id=self.server.character)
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

    def rows(self):
        return history_rows(History(open_store(self.db)))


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
        self.server.history = History(open_store(self.db), character_id=self.server.character)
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

    def test_storage_error_at_scripted_settlement_releases_proactive_admission(self):
        def start():
            self.server.start_line("fixture-scripted", "Synthetic context",
                                   conversation_id=self.server.history.conversations.active,
                                   scripted=("greeting_back", "欢迎回来。"))
            return "fixture-scripted"

        self.assert_failed_settlement_releases_the_line(start, "欢迎回来。")

    def test_storage_error_at_failed_turn_settlement_keeps_the_error_record(self):
        server = self.server
        store = server.history.db
        settle = server._turn_settled
        records, settled = [], threading.Event()
        server.errors = ErrorLog(records.append)
        self.fake.stop_reason = "max_tokens"

        def deny_conversation_read(action, table, _column, _db, _trigger):
            if action == sqlite3.SQLITE_READ and table == "conversations":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        def settle_with_read_failure(trace, *args, **kwargs):
            store.set_authorizer(deny_conversation_read)
            try:
                settle(trace, *args, **kwargs)
            finally:
                store.set_authorizer(None)
                settled.set()

        with patch.object(server, "_turn_settled", settle_with_read_failure):
            line_id = self.line("出错")[0]["line_id"]
            self.assertTrue(settled.wait(2))
        wait_for(lambda: not server._live_lines)
        self.assertIn(("text turn failed: RuntimeError", line_id),
                      [(r["message"], r.get("turn_id")) for r in map(json.loads, records)])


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
                         [("aster", characters.revision("aster")), ("birch", characters.revision("birch"))])
        window = History(open_store(self.db)).window("birch", 8, NAMES)
        self.assertEqual([turn[1]["content"] for turn in window], ["".join(REPLY)])
        self.assertEqual(rows[0]["reply"], SHOWN)


class StateTest(HistoryServerCase):
    def test_cancelled_line_is_recorded_and_stays_out_of_the_window(self):
        self.fake.chunks, self.fake.delay = ["[intent:explain]一"] + ["二"] * 50, 0.05
        conn, response = self.open_feed()
        line_id = self.request("POST", "/say", {"text": "长句"})[1]["line_id"]
        self.assertEqual(self.next_event(response)["event"], "turn_accepted")
        self.next_event(response)
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel"})[0], 202)
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(events[-1]["cancelled"])
        [row] = self.rows()
        self.assertEqual((row["turn_id"], row["state"], row["user_text"]), (line_id, "cancelled", "长句"))
        self.assertTrue(row["reply"].startswith("一"))
        self.fake.chunks, self.fake.delay = REPLY, 0.0
        self.line("下一句")
        self.assertEqual(self.past(), ["下一句"])

    def test_failed_line_is_recorded_failed(self):
        self.fake.stop_reason = "max_tokens"
        _, events = self.line("出错")
        self.assertEqual(events[-1]["error"], "RuntimeError")
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"]), ("failed", SHOWN))

    def test_line_cancelled_before_the_model_is_recorded_empty(self):
        cancel = threading.Event()
        cancel.set()
        self.server._run_line("l1", "看一下", cancel, self.server.turn_generation)
        [row] = self.rows()
        self.assertEqual((row["turn_id"], row["state"], row["reply"]), ("l1", "cancelled", ""))
        self.assertEqual(self.fake.calls, [])

    def test_completed_line_row(self):
        body, _ = self.line("你好")
        [row] = self.rows()
        self.assertEqual({k: row[k] for k in ("turn_id", "source", "character_id", "user_text", "reply", "state")},
                         {"turn_id": body["line_id"], "source": "text", "character_id": "aster",
                          "user_text": "你好", "reply": SHOWN, "state": "completed"})
        self.assertLessEqual(row["started_at"], row["ended_at"])

    def test_line_events_say_whether_history_keeps_the_row(self):
        _, events = self.line("你好")
        self.assertEqual({e.get("remembered") for e in events}, {True})
        conn, response = self.open_feed()
        self.assertEqual(self.request("POST", "/say", {"text": "这句别记", "no_memory": True})[0], 202)
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual({e.get("remembered") for e in events}, {False})
        self.assertEqual(len(self.rows()), 1)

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
        self.assertEqual((row["state"], row["reply"]), ("interrupted", "你来了，"))
        self.fake.chunks, self.fake.delay = REPLY, 0.0
        self.line("下一句")
        self.assertEqual(self.past(), ["你好", "你来了，", "下一句"])

    def test_store_error_does_not_end_the_line(self):
        self.server.history.db.close()
        _, events = self.line("你好")
        self.assertEqual((events[-1]["final"], events[-1]["error"]), (True, None))


class ClearTest(HistoryServerCase):
    def test_clear_clears_store_and_window(self):
        self.line("第一句")
        self.line("第二句")
        self.assertEqual(self.server.clear_history(), 2)
        self.assertEqual(self.rows(), [])
        self.assertEqual(self.server.mouth.history, [])
        self.line("再来")
        self.assertEqual(self.past(), ["再来"])

    def clear_mid_line(self, path, keys):
        """path is deleted while a line streams; that line must leave no row, window turn or trace behind."""
        self.server.memory = Memory(open_store(self.db))
        self.server.trace = TraceStore(open_store(self.db), producer_epoch=self.server.registry.epoch)
        self.line("第一句")
        self.fake.chunks, self.fake.delay = ["[intent:explain]一"] + ["二"] * 10, 0.05
        conn, response = self.open_feed()
        self.assertEqual(self.request("POST", "/say", {"text": "长句"})[0], 202)
        self.assertEqual(self.next_event(response)["event"], "turn_accepted")
        self.next_event(response)
        status, body = self.request("DELETE", path)
        self.assertEqual((status, set(body)), (200, keys))  # the cancelled row may land before the clear or not at all
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.rows(), [])
        self.assertEqual(self.server.mouth.history, [])
        self.assertEqual(dict(self.server._line_entries), {})
        self.assertEqual(open_store(self.db).execute("SELECT COUNT(*) FROM trace_events").fetchone()[0], 0)

    def test_clearing_history_from_memory_mid_line_keeps_that_line_out(self):
        self.clear_mid_line("/memory?scope=history", {"facts_deleted", "history_deleted"})

    def test_a_line_that_outlives_the_cancel_still_stores_nothing(self):
        self.server.cancel_turn = lambda reason: None  # the line finishes after the clear
        self.clear_mid_line("/memory?scope=all", {"facts_deleted", "history_deleted"})

    def test_clear_without_a_mouth(self):
        self.server.mouth = None
        self.assertEqual(self.server.clear_history(), 0)


class PageTest(HistoryServerCase):
    def setUp(self):
        super().setUp()
        for i in range(3):
            self.server.history.record(turn_id=f"l{i}", source="text", character_id="aster",
                                       persona_revision="r", user_text=f"问{i}", reply=f"答{i}",
                                       state="completed", started_at=time.time())

    def test_pages_newest_first(self):
        status, body = self.request("GET", "/history?limit=2")
        self.assertEqual(status, 200)
        self.assertEqual([t["user_text"] for t in body["turns"]], ["问2", "问1"])
        self.assertEqual(set(body["turns"][0]), {"id", "event_id", "turn_id", "source", "character_id",
                                                 "persona_revision", "user_text", "reply", "state",
                                                 "started_at", "ended_at", "raw_reply",
                                                 "conversation_id"})
        status, body = self.request("GET", f"/history?before={body['next']}&limit=2")
        self.assertEqual((status, [t["user_text"] for t in body["turns"]], body["next"]), (200, ["问0"], None))
        status, body = self.request("GET", "/history?before=")
        self.assertEqual((status, len(body["turns"]), body["next"]), (200, 3, None))

    def test_bad_cursor_is_400(self):
        for query in ("limit=0", "limit=201", "limit=x", "before=x"):
            self.assertEqual(self.request("GET", f"/history?{query}"), (400, {"error": "invalid_cursor"}))

    def test_no_history_is_503(self):
        self.server.history = None
        self.assertEqual(self.request("GET", "/history"), (503, {"error": "no_history", "detail": "对话记录未开启"}))


class SourceTest(HistoryServerCase):
    def test_voice_say_is_recorded_voice(self):
        self.line("你好", source="voice")
        self.assertEqual([r["source"] for r in self.rows()], ["voice"])

    def test_proactive_line_is_recorded_proactive(self):
        self.server.mouth = test_server.FakeMouth(REPLY)
        conn, response = self.open_feed()
        self.server.start_line("p1", "主动")
        self.lines_until_final(response)
        conn.close()
        self.assertEqual([(r["turn_id"], r["source"]) for r in self.rows()], [("p1", "proactive")])


if __name__ == "__main__":
    unittest.main()
