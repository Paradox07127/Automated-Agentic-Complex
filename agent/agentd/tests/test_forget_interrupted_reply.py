"""Deleting a fact also takes the words of a reply that said it only in the part cut before it was heard."""
import unittest

import support  # noqa: F401
from test_history_server import REPLY, HistoryServerCase, ScriptedMouth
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
        self.server.mouth = ScriptedMouth(self.fake, memory=memory, character="aster")
        self.cut_line("今天测试都过了吗")
        self.fake.chunks, self.fake.delay = REPLY, 0.0
        self.line("今天测试都过了吗，再说一句")
        status, _ = self.request("DELETE", f"/memory/facts/{fact_id}?expected_version=1&cascade=")
        self.assertEqual(status, 200)
        self.assertTrue(wait_for(lambda: self.rows()[-1]["state"] == "cancelled"))
        rows = self.rows()
        self.assertFalse(any("测试都过了" in (r["reply"] or "") + (r["raw_reply"] or "") for r in rows))


if __name__ == "__main__":
    unittest.main()
