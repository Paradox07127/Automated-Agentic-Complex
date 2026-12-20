"""Playback receipts in the server: POST /speech/playback, and an interrupted line keeps only what was heard."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402
from personal.memory import Memory  # noqa: E402
from infra.store import open_store  # noqa: E402
from test_history_server import REPLY, SHOWN, HistoryServerCase  # noqa: E402
from test_server import ScriptedMouth  # noqa: E402
import test_speech  # noqa: E402
from test_turn import relay_for, wait_for  # noqa: E402

HALF = 44800  # FakeTTS sends two segments of 44800 samples


class PlaybackCase(HistoryServerCase):
    collect = test_speech.SpeechRelayTest.collect

    def setUp(self):
        super().setUp()
        self.tts, self.relay = relay_for(self, segments=2)
        self.relay.on_event = self.server.on_speech_event
        self.server.speech = self.relay
        self.server.speech_readers = 1  # a renderer reads the speech stream and sends the receipts below

    def receipt(self, speech_id, state, sample=0, token=None, **extra):
        body = {"speech_id": speech_id, "clause_id": None, "state": state, "sample": sample, "rate": 48000, **extra}
        return self.request("POST", "/speech/playback", body, **({"token": token} if token else {}))

    def spoken_line(self, text="你好"):
        """A line said, sent to TTS and fully synthesized; its speech_id."""
        self.line(text)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, 1)
        return self.tts.bodies[-1][1]["speech_id"]


class InterruptedLineTest(PlaybackCase):
    def test_user_interrupt_keeps_the_heard_half(self):
        speech_id = self.spoken_line()
        self.receipt(speech_id, "started")
        self.assertEqual(self.receipt(speech_id, "interrupted", HALF, reason="barge_in"),
                         (200, {"applied": True, "why": None}))
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"], row["raw_reply"]), ("interrupted", SHOWN[:4], SHOWN[:4]))
        self.line("下一句")
        self.assertEqual(self.past(), ["你好", SHOWN[:4], "下一句"])

    def test_push_to_talk_cancel_first_still_keeps_the_heard_half(self):
        # The host cancels the turn before the renderer reports the cut, so the receipt arrives one generation late.
        speech_id = self.spoken_line()
        self.receipt(speech_id, "started")
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "barge_in"})[0], 202)
        self.assertEqual(self.receipt(speech_id, "interrupted", HALF, reason="barge_in"),
                         (200, {"applied": True, "why": None}))
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"]), ("interrupted", SHOWN[:4]))

    def test_interrupt_on_the_second_clause_keeps_the_first_and_the_heard_part(self):
        self.fake.chunks = ["[intent:greet]你来了，管理员。", "今天测试都过了。"]
        self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, 2)
        self.assertEqual([b["text"] for _, b in self.tts.bodies], ["你来了，管理员。", "今天测试都过了。"])
        first, second = (b["speech_id"] for _, b in self.tts.bodies)
        self.receipt(first, "started")
        self.receipt(first, "ended", 2 * HALF)
        self.receipt(second, "started")
        self.assertEqual(self.receipt(second, "interrupted", HALF, reason="barge_in"),
                         (200, {"applied": True, "why": None}))
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"]), ("interrupted", "你来了，管理员。今天测试"))

    def two_clauses(self):
        """A two-clause line said and fully synthesized; the clauses' speech_ids."""
        self.fake.chunks = ["第一句话说完了，", "第二句话也说完了。"]
        self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, 2)
        self.assertEqual([b["text"] for _, b in self.tts.bodies], ["第一句话说完了，", "第二句话也说完了。"])
        return [b["speech_id"] for _, b in self.tts.bodies]

    def test_interrupt_before_the_first_clause_plays_keeps_nothing(self):
        self.two_clauses()
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "barge_in"})[0], 202)
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"]), ("cancelled", "第一句话说完了，第二句话也说完了。"))
        self.line("下一句")
        self.assertEqual(self.past(), ["下一句"])  # the API refuses an empty assistant turn before the last one


class CutWhileStreamingTest(PlaybackCase):
    """A line the user cuts while the model still writes it keeps what was heard, as one cut after it does."""
    FIRST = "第一句话说完了。"

    def streaming(self):
        """(line_id, speech_id of its first clause): that clause is synthesized while the model still writes."""
        self.fake.chunks, self.fake.delay = [self.FIRST] + ["二"] * 20, 0.1
        status, body = self.request("POST", "/say", {"text": "你好"})
        self.assertEqual(status, 202)
        self.collect(self.relay, 1)
        return body["line_id"], self.tts.bodies[0][1]["speech_id"]

    def cut(self, reason="barge_in"):
        if reason == "memory_changed":
            self.server.cancel_turn(reason)
        else:
            self.assertEqual(self.request("POST", "/turn/cancel", {"reason": reason})[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.fake.chunks, self.fake.delay = REPLY, 0.0

    def assert_left_out(self):
        [row] = self.rows()
        self.assertEqual(row["state"], "cancelled")
        self.line("下一句")
        self.assertEqual(self.past(), ["下一句"])

    def test_a_line_cut_by_a_changed_fact_stays_out_after_its_receipt(self):
        _, first = self.streaming()
        self.receipt(first, "started")
        self.cut("memory_changed")
        self.assertEqual(self.receipt(first, "ended", 2 * HALF)[1]["applied"], True)
        self.assert_left_out()

    def test_a_receipt_as_the_next_line_lets_go_of_the_mouth_keeps_the_cut_line(self):
        _, first = self.streaming()
        self.receipt(first, "started")
        self.cut()
        apply, sent = self.server._apply_window_ops, []

        def apply_then_receipt():
            apply()
            # The next line's last apply: its turn is in, and it still holds the mouth.
            if not sent and any(turn[0]["content"] == "下一句" for turn in self.server.mouth.history):
                sent.append(self.receipt(first, "ended", 2 * HALF))

        self.server._apply_window_ops = apply_then_receipt
        self.line("下一句")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(sent[0][1]["applied"], True)
        self.assertEqual([[m["content"] for m in turn] for turn in self.server.mouth.history],
                         [["你好", self.FIRST], ["下一句", "".join(REPLY)]])


class CutLineFactTest(PlaybackCase):
    """A cut line kept as heard leaves with a fact its heard part said, once a newer line used other facts."""
    CAT, FIRST = "我养了一只橘猫，记得吗", "你养了一只橘猫啊。"
    cut = CutWhileStreamingTest.cut

    def setUp(self):
        super().setUp()
        self.server.memory = Memory(open_store(self.db))
        self.server.mouth = ScriptedMouth(self.fake, memory=self.server.memory)
        self.fact_id = self.server.memory.add("我养了一只橘猫", "asserted_by_user")

    def streaming(self):
        """(line_id, speech_id of its first clause), that clause saying the fact."""
        self.fake.chunks, self.fake.delay = [self.FIRST] + ["二"] * 20, 0.1
        status, body = self.request("POST", "/say", {"text": self.CAT})
        self.assertEqual(status, 202)
        self.collect(self.relay, 1)
        return body["line_id"], self.tts.bodies[0][1]["speech_id"]

    def assert_taken_back(self, line_id):
        [row] = [r for r in self.rows() if r["turn_id"] == line_id]
        self.assertEqual((row["state"], row["reply"]), ("interrupted", self.FIRST))
        self.line("再说一句")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.request("DELETE", f"/memory/facts/{self.fact_id}?expected_version=1&cascade="), (200, {"deleted": True}))
        [row] = [r for r in self.rows() if r["turn_id"] == line_id]
        self.assertEqual(row["state"], "cancelled")
        self.assertEqual([turn[0]["content"] for turn in self.server.mouth.history], ["再说一句"])

    def test_a_line_kept_by_a_late_end_receipt_leaves_with_the_fact(self):
        line_id, first = self.streaming()
        self.receipt(first, "started")
        self.cut()
        self.assertEqual(self.receipt(first, "ended", 2 * HALF)[1]["applied"], True)
        self.assert_taken_back(line_id)

    def users(self):
        return [turn[0]["content"] for turn in self.server.mouth.history]

    def test_a_receipt_during_the_takeback_does_not_bring_the_cut_line_back(self):
        line_id, first = self.streaming()
        self.receipt(first, "started")
        self.cut()
        changed, apply, inside, sent = self.server._memories_changed, self.server._apply_window_ops, [], []

        def taking_back(*args, **kwargs):
            inside.append(True)
            changed(*args, **kwargs)

        def apply_then_receipt():
            apply()
            if inside and not sent:  # the takeback's first apply
                sent.append(self.receipt(first, "ended", 2 * HALF))

        self.server._memories_changed, self.server._apply_window_ops = taking_back, apply_then_receipt
        self.assertEqual(self.request("DELETE", f"/memory/facts/{self.fact_id}?expected_version=1&cascade="), (200, {"deleted": True}))
        self.assertEqual(sent[0][1]["applied"], True)
        self.line("再说一句")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        [row] = [r for r in self.rows() if r["turn_id"] == line_id]
        self.assertEqual((row["state"], self.users()), ("cancelled", ["再说一句"]))


class CutAfterStreamingTest(PlaybackCase):
    """A cut after the line streamed, while its speech plays, settles the line by the renderer's receipts."""
    two_clauses = InterruptedLineTest.two_clauses

    def speech_cancelled(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"]

    def attended_line(self):
        """two_clauses with an attention store, so the line's context used the activity."""
        self.server.attention = AttentionStore(Path(self.data.name) / "attention.sqlite",
                                               Blacklist(deny_blacklist(Path(self.data.name) / "blacklist.json")))
        self.addCleanup(self.server.attention.close)
        return self.two_clauses()

    def test_clearing_attention_cuts_the_speech_of_a_line_whose_context_used_it(self):
        first, second = self.attended_line()
        generation = self.server.turn_generation
        self.receipt(first, "started")
        self.receipt(first, "ended", 2 * HALF)
        self.receipt(second, "started")
        self.assertEqual(self.request("DELETE", "/attention")[0], 200)
        self.assertFalse(self.relay.busy())
        self.assertEqual([(e["turn_generation"], e["speech_id"]) for e in self.speech_cancelled()],
                         [(generation + 1, second)])
        self.assertEqual(self.receipt(second, "interrupted", HALF, reason="client_cancel")[1]["applied"], True)
        [row] = self.rows()
        self.assertEqual((row["state"], row["reply"]), ("interrupted", "第一句话说完了，第二句话"))

    def test_a_tap_stop_by_speech_id_settles_the_line_of_that_clause(self):
        first, _ = self.two_clauses()
        # A later utterance that did not cut this line's: no public call voices one without superseding it.
        self.server._voiced = ("announce-99", "later", "clause_end")
        self.assertEqual(self.request("POST", "/speech/cancel", {"reason": "client_cancel", "speech_id": first}),
                         (202, {"ok": True}))
        [row] = self.rows()
        self.assertEqual(row["state"], "cancelled")
        self.line("下一句")
        self.assertEqual(self.past(), ["下一句"])


if __name__ == "__main__":
    unittest.main()
