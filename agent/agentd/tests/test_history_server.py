"""Chat history in the server: every mouth line lands in history_turns; the mouth's window survives a restart."""
import contextlib
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.line import Line, Message, Part  # noqa: E402
from brain.characters import Repository  # noqa: E402
from brain.persona import cue  # noqa: E402
from personal.history import COLUMNS, History  # noqa: E402
from personal.memory import Memory  # noqa: E402
from voice.providers.base import AudioChunk, EngineError  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.store import open_store  # noqa: E402
import test_server  # noqa: E402
import support
from support import EVENTS, HOOK, UI, ScriptedMouth, give_stores, serve_in_thread, wait_for  # noqa: E402
import test_speech  # noqa: E402
from test_turn import relay_for  # noqa: E402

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
        give_stores(self, self.server, self.data.name)
        self.server.events_token = EVENTS
        self.fake = support.Script(REPLY)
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
        return [dict(zip(COLUMNS, row)) for row in self.store().execute(f"SELECT {', '.join(COLUMNS)} FROM history_turns ORDER BY id")]


class RestartTest(HistoryServerCase):
    def test_window_survives_a_restart(self):
        self.line("第一句")
        self.line("第二句")
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        # As main() does: a fresh History on the same file.
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        give_stores(self, self.server)
        self.server.character = "aster"  # main() restarts with the --character Companion passes
        self.server.character_agent = support.KernelLines(self.server)
        self.thread = serve_in_thread(self.server)
        self.server.history = History(self.store(), character_id=self.server.character)
        self.server.mouth = ScriptedMouth(self.fake, character="aster")
        self.line("第三句")
        # The reloaded window is what the live one was: replies with their markers.
        self.assertEqual(self.past(), ["第一句", "".join(REPLY), "第二句", "".join(REPLY), "第三句"])


class WindowTest(HistoryServerCase):
    def test_pokes_greetings_and_ready_made_lines_push_no_exchange_out_of_her_window(self):
        self.line("明天十点去医院")
        for source, text, scripted in (
                ("proactive", "An outside tool (ci) had the character say a line of its own word for word.", ("say", "构建失败，请立刻回滚。")),
                ("proactive", cue("back", "They are back.", "Greet them."), ("greeting_back", "你回来啦。")),
                ("announce", "The focus session ended; its recap was told.", ("focus_done", "专注结束。")),
                ("gift", "（送了你一份礼物）", ("gift", "谢谢。")),
                ("tap", cue("tap", "They touched you.", "React."), ("tap", "嗯？")),
                ("tap", cue("tap", "They touched you.", "React.", region="hair"), None),
                ("proactive", cue("morning", "They are back.", "Greet them."), ("greeting_morning", "早上好。"))):
            self.assertIsNot(self.server.start_line(uuid.uuid4().hex, text, source=source, scripted=scripted), False)
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual({r["state"] for r in self.rows()}, {"completed"})
        self.line("我刚才说几点")
        self.assertEqual(self.past(), ["明天十点去医院", "".join(REPLY), "我刚才说几点"])


class RevocationTest(HistoryServerCase):
    def test_a_turn_whose_pending_revocation_cannot_be_stored_never_reaches_the_model(self):
        server, run = self.server, Line.run

        def revoked_as_it_starts(line, **asked):
            server.timeline = Mock(**{"clear_typed_text.side_effect": OSError("disk full")})
            server.consent.revoke(("typed_text",))
            run(line, **asked)
        self.addCleanup(setattr, server, "timeline", None)
        with patch.object(Line, "run", revoked_as_it_starts):
            self.assertEqual(self.request("POST", "/say", {"text": "你好"})[0], 202)
            self.assertTrue(wait_for(lambda: [r["state"] for r in self.rows()] == ["failed"] and not server._live_lines))
        self.assertEqual(self.fake.calls, [])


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
        self.assertEqual([turn[1]["content"] for _, turn in window], ["".join(REPLY)])
        self.assertEqual(rows[0]["reply"], SHOWN)


class StateTest(HistoryServerCase):
    def interrupt(self, said, chunks):
        """Says said and barges in on the first of chunks while the model still writes the rest."""
        tts, relay = relay_for(self, segments=2)
        self.server.speech = relay
        self.fake.chunks, self.fake.delay = chunks, 1.0
        conn, response = self.open_feed()
        self.assertEqual(self.request("POST", "/say", {"text": said})[0], 202)
        test_speech.SpeechRelayTest.collect(self, relay, 1)
        body = {"speech_id": tts.bodies[0][1]["speech_id"], "clause_id": None, "state": "started", "sample": 0, "rate": 48000}
        self.assertEqual(self.request("POST", "/speech/playback", body)[0], 200)
        self.assertEqual(self.request("POST", "/speech/playback", {**body, "state": "interrupted", "sample": 44800,
                                                                   "reason": "barge_in"}),
                         (200, {"applied": True, "why": None, "own": False}))
        self.assertTrue(self.server._live_lines)  # the receipt came before the row was written
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.fake.chunks, self.fake.delay = REPLY, 0.0

    def test_interrupt_while_the_model_still_generates_keeps_the_heard_part(self):
        self.interrupt("你好", ["[intent:greet]你来了，管理员。", "今天测试都过了。"])
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"], row["raw_reply"]),
                         ("interrupted", "你来了，管理员。今天测试都过了。", "你来了，"))
        self.line("下一句")
        self.assertEqual(self.past(), ["你好", "你来了，", "下一句"])

    def test_a_fact_gone_with_what_was_seen_takes_the_words_of_a_reply_that_said_it_only_in_the_unheard_part(self):
        self.server.memory = memory = Memory(self.store())
        fact_id = memory.add("今天测试都过了", "asserted_by_user")
        self.server.mouth = ScriptedMouth(self.fake, memory=memory, character="aster")
        self.interrupt("今天测试都过了吗", ["[intent:greet]你来了，管理员。", "你说今天测试都过了。"])
        self.line("今天测试都过了吗，再说一句")
        memory.delete(fact_id)
        self.server._memories_changed([fact_id])
        self.assertEqual([row["state"] for row in self.rows()], ["cancelled", "completed"])
        self.assertFalse(any("测试都过了" in (r["reply"] or "") + (r["raw_reply"] or "") for r in self.rows()))


class UnfinishedTurnTest(HistoryServerCase):
    """A turn's row exists from its start; agentd ending before the turn does leaves it failed."""
    LONG = ["[intent:greet]你来了，管理员。", "今天测试都过了。"]

    def crash(self, release):
        """agentd ends without settling its line, and a new one opens the same database as main() does."""
        old, thread = self.server, self.thread

        def drop():
            old.history_generation += 1  # the old line must not finish the recovered turn
            release.set()
            wait_for(lambda: not old._live_lines)
            old.shutdown()
            old.server_close()
            thread.join(2)
        self.addCleanup(drop)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        give_stores(self, self.server)
        self.server.character = "aster"
        self.server.character_agent = support.KernelLines(self.server)
        self.thread = serve_in_thread(self.server)
        self.server.history = History(self.store(), character_id=self.server.character)
        self.recovered = self.server.history.recover()  # main() records each as a restarted_mid_reply failure

    def turns(self):
        return [(t["turn_id"], t["user_text"], t["reply"], t["raw_reply"], t["state"])
                for t in self.server.history.page()[0]]

    def hold_reply(self, text, **options):
        """A turn whose reply stops after its first chunk, which ends a clause; its line_id."""
        self.fake.chunks, self.fake.hold = self.LONG, threading.Event()
        status, said = self.server.say(Message(text, **options))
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
        """What the page reads: the active conversation's turns and the conversation list's entries."""
        active = self.server.history.conversations.active
        entries = [{k: c[k] for k in ("id", "turn_count", "preview", "updated_at")}
                   for c in self.request("GET", "/conversations")[1]["conversations"]]
        return (self.request("GET", f"/conversations/{active}/turns")[1]["turns"], entries)

    def test_a_long_reply_is_written_at_most_once_a_second_while_it_streams(self):
        self.fake.chunks = ["一句话。"] * 200
        history = self.server.history
        started = time.monotonic()
        with patch.object(history, "progress", wraps=history.progress) as progress:
            self.line("说长一点")
        self.assertLessEqual(progress.call_count, 1 + time.monotonic() - started)
        self.assertEqual([r["reply"] for r in self.rows()], ["一句话。" * 200])

    def test_a_turn_in_progress_changes_nothing_the_page_lists(self):
        self.line("第一句")
        before = self.listed()
        line_id = self.hold_reply("你好")
        self.written("你好", "你来了，管理员。")
        self.assertEqual(self.listed(), before)
        self.assertIsNone(self.server.history.conversations.turn(self.server.history.conversations.active, line_id))
        self.finish_reply()
        self.assertEqual([(t["turn_id"], t["state"]) for t in self.server.history.page()[0]][0],
                         (line_id, "completed"))

    def test_a_turn_whose_run_fails_is_listed_failed_with_her_words(self):
        def broken(*args, **kwargs):
            raise RuntimeError("harness down")
        self.server.character_agent.prepare = broken
        status, said = self.request("POST", "/say", {"text": "帮我记一下明天的会"})
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.turns(), [(said["line_id"], "帮我记一下明天的会", "", None, "failed")])
        self.assertEqual(History(self.store(), character_id="aster").recover(), [])  # failed by its run, not a restart

    def test_a_line_whose_turn_cannot_be_stored_ends_and_says_it_was_not_saved(self):
        history, full = self.server.history, sqlite3.OperationalError("database or disk is full")
        # A turn refused at its start is written whole at its end when it can be.
        for refused, saved in (({"finish": full, "exists": full}, False), ({"record": full}, False), ({"finish": full}, False), ({"record": [full, "event"]}, None), ({}, None)):
            with self.subTest(refused), contextlib.ExitStack() as patches:
                for name, effect in refused.items():
                    patches.enter_context(patch.object(history.conversations if name == "exists" else history, name, side_effect=effect))
                end = self.line("你好")[1][-1]
                self.assertEqual((end["final"], end["error"], end["cancelled"], end.get("saved")), (True, None, False, saved))

    def test_a_line_of_her_own_on_a_full_disk_ends_once(self):
        self.server.proactive_log.db.execute(
            "CREATE TRIGGER full BEFORE INSERT ON proactive_log BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END")
        self.server.start_line("line-own", cue("back", "They are back.", "Greet them."), source="proactive")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        ends = [e["data"] for e in self.server.feed.since(0) if e["event"] == "line" and e["data"].get("final")]
        self.assertEqual([(end["error"], end["cancelled"]) for end in ends], [(None, False)])

    def test_a_reply_that_names_a_remembered_fact_on_a_full_disk_ends_as_any_other(self):
        self.server.memory = memory = Memory(self.store())
        memory.add("今天测试都过了", "asserted_by_user")
        self.server.mouth = ScriptedMouth(self.fake, memory=memory, character="aster")
        self.fake.chunks = self.LONG
        memory.db.execute("CREATE TRIGGER full BEFORE INSERT ON fact_uses BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END")
        with patch.object(self.server.history, "record", side_effect=sqlite3.OperationalError("database or disk is full")):
            end = self.line("今天测试都过了吗")[1][-1]
        self.assertEqual((end["final"], end["error"], end["cancelled"], end.get("saved")), (True, None, False, False))

    def test_a_turn_the_user_stops_mid_reply_is_listed_with_what_was_shown(self):
        line_id = self.hold_reply("你好")
        self.written("你好", "你来了，管理员。")
        self.server.cancel_turn("client_cancel")
        self.finish_reply()
        self.assertEqual(self.turns(), [(line_id, "你好", "你来了，管理员。", "你来了，管理员。", "interrupted")])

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

    def test_messages_answered_together_are_told_together_later(self):
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        prepare = self.server.character_agent.prepare

        def stuck(*args, **kwargs):
            entered.set()
            release.wait(5)
            return prepare(*args, **kwargs)
        self.server.character_agent.prepare = stuck
        ids = [self.request("POST", "/say", {"text": text})[1]["line_id"]
               for text in ("帮我订周五去上海的票", "要靠窗的", "要靠窗的")]
        self.assertTrue(entered.wait(2))
        release.set()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        history = self.server.history
        told = lambda: ([(ident, turn[0]["content"]) for ident, turn in self.server.window()],  # noqa: E731
                        [said for _, said, _ in history.exchanges("aster", 5)])
        both = "帮我订周五去上海的票\n要靠窗的"
        self.assertEqual(told(), ([(ids[2], both)], [both]))
        self.assertEqual([r["user_text"] for r in self.rows()], ["帮我订周五去上海的票", "要靠窗的", "要靠窗的"])
        history.retract(ids[0])
        self.assertEqual(told(), ([(ids[2], "要靠窗的")], ["要靠窗的"]))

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

    def test_a_fact_replaced_mid_reply_leaves_the_reply_whole(self):
        self.server.memory = memory = Memory(self.store())
        fact_id = memory.add("今天测试都过了", "asserted_by_user")
        self.server.mouth = ScriptedMouth(self.fake, memory=memory, character="aster")
        line_id = self.hold_reply("今天测试都过了吗")
        memory.correct(fact_id, "今天测试过了一半")
        self.finish_reply()
        self.assertEqual([(t[0], t[2], t[4]) for t in self.turns()], [(line_id, "你来了，管理员。今天测试都过了。", "completed")])

    def test_a_line_whose_fact_goes_mid_reply_with_what_was_seen_keeps_no_words(self):
        self.server.memory = memory = Memory(self.store())
        fact_id = memory.add("今天测试都过了", "observed_context")
        self.server.mouth = ScriptedMouth(self.fake, memory=memory, character="aster")
        line_id = self.hold_reply("你好")
        self.assertTrue(wait_for(lambda: [r["reply"] for r in self.rows()] == ["你来了，管理员。"]))
        memory.delete(fact_id)
        self.server._memories_changed([fact_id])
        # Cancellation may already have settled. A fresh reader must see no words even before the worker returns.
        self.assertEqual([(r["user_text"], r["reply"], r["raw_reply"]) for r in self.rows()], [("", "", None)])
        self.finish_reply()
        self.assertEqual(self.turns(), [(line_id, "", "", None, "cancelled")])
        self.assertEqual(self.store().execute("SELECT COUNT(*) FROM history_fts").fetchone()[0], 0)

    def test_a_turn_not_to_be_remembered_stores_no_row_mid_reply_or_after(self):
        self.hold_reply("这句别记", remember=False)
        self.assertEqual(self.rows(), [])
        self.finish_reply()
        self.assertEqual(self.rows(), [])


class SpeechHistoryTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(AgentdServer, "_live_sessions"))
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server.character_agent = support.KernelLines(self.server)
        self.engine = Mock(provider="gsv_api", kind="remote")
        self.engine.synthesize_clause.side_effect = self.stream
        self.relay = self.server.speech = support.speech_relay(None, 1, engine=lambda _: self.engine)
        self.relay.lines = self.server.speech_lines

    def stream(self, request):
        yield AudioChunk(bytes(96000), 48000)
        if request.text == "第一句。":
            raise EngineError("unreachable")

    def record(self, reply):
        self.server.history.record(turn_id="line", source="text", character_id=self.server.character,
                                   persona_revision="abc", user_text="你好", reply=reply,
                                   state="completed", started_at=time.time())

    def test_deleting_one_conversation_removes_its_speech(self):
        import control_panel
        self.record("旧话题。")
        topics = self.server.history.conversations
        topic = topics.get(topics.active)
        support.say_line(self.relay, "line", "旧话题。")
        self.assertTrue(self.relay._utterance.finished.wait(5))
        self.assertTrue(self.server.speech_lines.since(0))
        request = SimpleNamespace(server=self.server, body=lambda: {"expected_version": topic["revision"]},
                                  json=lambda *reply: reply)
        self.assertEqual(control_panel.delete(request, topic["id"]), (200, {"deleted": True}))
        self.assertFalse([i["data"]["event"] for i in self.server.speech_lines.since(0)])

    def test_deleted_lines_and_cleared_history_leave_no_speech_to_replay(self):
        ids = {}
        for turn in ("gone", "kept"):
            ids[turn] = support.say_line(self.relay, turn, turn)
            self.assertTrue(self.relay._utterance.finished.wait(5))
        replay = lambda: {i["data"]["turn_id"] for i in self.server.speech_lines.since(0)}
        self.assertEqual(replay(), {"gone", "kept"})
        with self.subTest("erased"):
            self.server._erase_lines({"gone"})
            self.assertEqual(replay(), {"kept"})
            self.assertIsNone(self.relay.turn_of(ids["gone"]))
            self.assertEqual(self.relay.turn_of(ids["kept"]), "kept")
        with self.subTest("cleared"):
            self.server.clear_history()
            self.assertFalse(replay())
            self.assertIsNone(self.relay.turn_of(ids["kept"]))
            self.assertFalse(self.relay.busy())

    def test_erasing_a_streaming_clause_drops_its_late_audio_and_end(self):
        resume = threading.Event()
        self.addCleanup(resume.set)

        def streaming(request):
            yield AudioChunk(bytes(9600), 48000)
            resume.wait(5)
            yield AudioChunk(bytes(9600), 48000)

        self.engine.synthesize_clause.side_effect = lambda request: Mock(__iter__=lambda stream: streaming(request))
        utterance = self.relay.begin_utterance("gone")
        self.relay.add_clause(utterance, "正在说。")
        finished = self.relay._utterance.finished
        support.until(self, lambda: len(self.relay.lines.since(0)) >= 2)
        self.server._erase_lines({"gone"})
        resume.set()
        self.relay.end_utterance(utterance)
        self.assertTrue(finished.wait(5))
        self.assertEqual([i["data"]["event"] for i in self.relay.lines.since(0)], [])

    def test_a_failed_stream_keeps_the_later_clause_in_heard_history(self):
        line = self.server._voiced_lines["line"] = Line(self.server, "line")
        line.spoken = ["第一句。", "第二句。"]
        self.record("".join(line.spoken))
        line.recorded = True
        utterance = self.relay.begin_utterance("line")
        line.parts = [Part(8, self.relay, utterance)]
        first, second = [self.relay.add_clause(utterance, text) for text in line.spoken]
        self.relay.end_utterance(utterance)
        self.assertTrue(self.relay._utterance.finished.wait(5))
        self.server.playback(first, "started", 0, 48000, None)
        self.server.playback(first, "interrupted", 24000, 48000, "speech_stream_cancelled")
        self.assertIsNone(line.kept)
        self.server.playback(second, "started", 0, 48000, None)
        self.server.playback(second, "ended", 48000, 48000, None)
        self.assertEqual(line.kept, "第一第二句。")
        self.assertIsNone(self.relay.interrupted())


class ClearTest(HistoryServerCase):
    def test_stopping_then_deleting_a_topic_keeps_its_last_words_off_the_replay(self):
        ready, resume = threading.Event(), threading.Event()
        tell = Line._tell

        def delayed(line, text, intents, **options):
            if text:
                ready.set()
                resume.wait(5)
            return tell(line, text, intents, **options)

        with patch.object(Line, "_tell", delayed):
            try:
                status, body = self.request("POST", "/say", {"text": "旧话题"})
                self.assertEqual(status, 202)
                self.assertTrue(ready.wait(3))
                self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel", "line_id": body["line_id"]})[0], 202)
                topic = self.server.history.conversations.get(body["conversation_id"])
                self.assertEqual(self.request("DELETE", "/conversations/" + topic["id"], {"expected_version": topic["revision"]})[0], 200)
            finally:
                resume.set()
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual([(i["data"]["text_delta"], i["data"]["final"]) for i in self.server.feed.since(0)
                          if i["event"] == "line"], [("", True)])
        self.assertEqual(self.rows(), [])
        fresh, lines = self.line("新话题")
        self.assertNotEqual(fresh["conversation_id"], topic["id"])
        self.assertEqual("".join(line["text_delta"] for line in lines), SHOWN)

    def test_a_line_that_outlives_a_clear_of_the_history_stores_nothing(self):
        self.server.cancel_turn = lambda reason: None  # the line finishes after the clear
        first = self.line("第一句")[0]["line_id"]
        self.fake.chunks, self.fake.delay = ["[intent:explain]一"] + ["二"] * 10, 0.05
        conn, response = self.open_feed()
        code, answer = self.request("POST", "/say", {"text": "长句"})
        self.assertEqual(code, 202)
        accepted = self.next_event(response)
        self.assertEqual((accepted["event"], accepted["id"]), ("turn_accepted", answer["accepted_cursor"]))
        self.assertEqual(answer["conversation_id"], self.server.history.conversations.active)
        self.next_event(response)
        # the line's row, begun at its start, is what the clear has to delete
        self.assertTrue(wait_for(lambda: ("长句", "failed") in [(r["user_text"], r["state"]) for r in self.rows()]))
        self.assertEqual(self.request("DELETE", "/memory?scope=all")[0], 200)
        self.assertEqual(self.server.running_turns(answer["conversation_id"]), [])
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        # Even the line still answering at the time of the clear leaves only an empty end.
        replay = self.server.feed.since(0)
        self.assertTrue(any(i["event"] == "conversation" and i["data"]["action"] == "cleared" for i in replay))
        self.assertEqual([(i["data"]["line_id"], i["data"]["final"], i["data"]["text_delta"]) for i in replay
                          if i["event"] == "line"], [(first, True, ""), (answer["line_id"], True, "")])
        self.assertEqual(self.rows(), [])
        self.assertEqual(self.server.history.unfinished, set())  # a line the clear outlived keeps nothing hidden
        self.server.trace.flush()
        self.assertEqual(self.server.activity_db.execute("SELECT COUNT(*) FROM trace_events").fetchone()[0], 0)
