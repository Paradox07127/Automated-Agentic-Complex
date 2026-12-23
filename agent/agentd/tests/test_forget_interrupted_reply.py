"""Adversarial checks (scratch only)."""
import sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import test_history_server as ths
from test_history_server import REPLY, HistoryServerCase
from personal.memory import Memory
from test_turn import relay_for
import test_speech
from support import wait_for


class FactInUnheardPart(HistoryServerCase):
    def cut_line(self, user):
        tts, relay = relay_for(self, segments=2)
        self.server.speech = relay
        self.fake.chunks, self.fake.delay = ["[intent:greet]你来了，管理员。", "你说今天测试都过了。"], 1.0
        conn, response = self.open_feed()
        self.assertEqual(self.request("POST", "/say", {"text": user})[0], 202)
        test_speech.SpeechRelayTest.collect(self, relay, 1)
        speech_id = tts.bodies[0][1]["speech_id"]
        body = {"speech_id": speech_id, "clause_id": None, "state": "started", "sample": 0, "rate": 48000}
        self.request("POST", "/speech/playback", body)
        self.request("POST", "/speech/playback", {**body, "state": "interrupted", "sample": 44800, "reason": "barge_in"})
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))

    def test_deleting_a_fact_said_only_in_the_unheard_part(self):
        self.server.memory = memory = Memory(self.store())
        fact_id = memory.add("今天测试都过了", "asserted_by_user")
        self.server.mouth = ths.ScriptedMouth(self.fake, memory=memory, character="aster")
        self.cut_line("今天测试都过了吗")
        first = self.rows()[0]
        print("\nROW1", first["state"], repr(first["reply"]), repr(first["raw_reply"]))
        print("USES", self.store().execute("SELECT line_id, mode FROM fact_uses").fetchall(), "line1", first["turn_id"])
        self.fake.chunks, self.fake.delay = REPLY, 0.0
        self.line("今天测试都过了吗，再说一句")
        status, _ = self.request("DELETE", f"/memory/facts/{fact_id}?expected_version=1&cascade=")
        self.assertEqual(status, 200)
        self.assertTrue(wait_for(lambda: self.rows()[-1]["state"] == "cancelled"))
        rows = self.rows()
        for r in rows:
            print("AFTER", r["turn_id"][:8], r["state"], repr(r["reply"]), repr(r["raw_reply"]))
        page = self.request("GET", f"/conversations/{self.server.history.conversations.active}/turns")[1]["turns"]
        print("PAGE", [(t["state"], t["reply"]) for t in page])
        self.assertFalse(any("测试都过了" in (r["reply"] or "") + (r["raw_reply"] or "") for r in rows))


if __name__ == "__main__":
    unittest.main()


from unittest.mock import patch
import test_playback_server as tps


class CutWhileStreamingFact(tps.PlaybackCase):
    FIRST = "第一句话说完了。"

    def test_fact_only_in_the_unheard_part_of_a_line_cut_while_streaming(self):
        self.server.memory = memory = Memory(self.store())
        fact_id = memory.add("今天测试都过了", "asserted_by_user")
        self.server.mouth = ths.ScriptedMouth(self.fake, memory=memory, character="aster")
        self.fake.chunks, self.fake.delay = [self.FIRST, "你说今天测试都过了。"] + ["二"] * 20, 0.1
        status, body = self.request("POST", "/say", {"text": "今天测试都过了吗"})
        self.assertTrue(wait_for(lambda: len(self.tts.bodies) == 2))
        first, second = [b["speech_id"] for _, b in self.tts.bodies]
        self.receipt(first, "started")
        end_utterance = self.relay.end_utterance

        def receipts_first(utterance_id):
            self.receipt(second, "interrupted", 0, reason="barge_in")
            self.receipt(first, "ended", 2 * tps.HALF)
            return end_utterance(utterance_id)
        with patch.object(self.relay, "end_utterance", receipts_first):
            self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "barge_in"})[0], 202)
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
        line1 = body["line_id"]
        [row] = [r for r in self.rows() if r["turn_id"] == line1]
        print("\nROW1", row["state"], repr(row["reply"]), repr(row["raw_reply"]))
        print("USES", self.store().execute("SELECT line_id, mode FROM fact_uses WHERE line_id=?", (line1,)).fetchall())
        self.fake.chunks, self.fake.delay = tps.REPLY, 0.0
        self.line("今天测试都过了吗，再说一句")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.request("DELETE", f"/memory/facts/{fact_id}?expected_version=1&cascade=")[0], 200)
        import time; time.sleep(0.5)
        rows = self.rows()
        for r in rows:
            print("AFTER", r["turn_id"] == line1, r["state"], repr(r["reply"]), repr(r["raw_reply"]))
        page = self.request("GET", f"/conversations/{self.server.history.conversations.active}/turns")[1]["turns"]
        print("PAGE", [(t["state"], t["reply"][:30]) for t in page])
        kn = [r for r in self.server.history.page(stored=True)[0]]
        self.assertFalse(any("测试都过了" in (r["reply"] or "") + (r["raw_reply"] or "") for r in rows))


import tempfile

from infra.store import open_store
from personal.history import History


class HeardWordsOfAFact(unittest.TestCase):
    def test_deleting_a_fact_marks_the_cut_row_whose_heard_words_alone_spell_it(self):
        # The page's text keeps the markers ("**北京**大学"); what was heard has none ("北京大学").
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as tmp:
            db = open_store(Path(tmp) / "agentd.db")
            self.addCleanup(db.close)
            history, memory = History(db, character_id="aster"), Memory(db)
            fact = memory.add("北京大学", "asserted_by_user", manual=True)
            for turn, reply, heard in (("t1", "你在**北京**大学念书。之后的话没念出来。", "你在北京大学念书。"),
                                       ("t2", "今天天气不错。之后的话没念出来。", "今天天气不错。")):
                history.record(turn_id=turn, source="text", character_id="aster", persona_revision="abc", user_text="嗯",
                               reply=reply, state="interrupted", started_at=1.0, raw_reply=heard)
            memory.delete(fact if isinstance(fact, str) else fact["fact_id"])
            self.assertEqual([tuple(row) for row in db.execute("SELECT * FROM agent_memory_processed")],
                             [("history:t1", "forgotten")])
