"""Playback receipts in the server: POST /speech/playback, and an interrupted line keeps only what was heard."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402
from personal.memory import Memory  # noqa: E402
from test_history_server import REPLY, HistoryServerCase  # noqa: E402
from test_server import ScriptedMouth  # noqa: E402
import test_speech  # noqa: E402
from test_turn import relay_for, wait_for  # noqa: E402
from voice.reasons_generated import CONNECTION_LOST  # noqa: E402

HALF = 44800  # FakeTTS sends two segments of 44800 samples


def shown(server, line_id):
    """The text the page was sent of a line: its feed line events' deltas."""
    return "".join(item["data"]["text_delta"] for item in server.feed.since(0)
                   if item["event"] == "line" and item["data"].get("line_id") == line_id)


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

    def requested(self):
        """Waits until the latest utterance sent every clause it will send to the TTS: bodies after are a new line's."""
        utterance = self.relay._utterance
        self.assertTrue(utterance is None or utterance.finished.wait(5.0))

    def spoken_line(self):
        """A line said, sent to TTS and fully synthesized; its speech_id."""
        self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, 1)
        return self.tts.bodies[-1][1]["speech_id"]


class CutLineFactTest(PlaybackCase):
    """A cut line kept as heard leaves with a fact its heard part said, once a newer line used other facts."""
    CAT, FIRST = "我养了一只橘猫，记得吗", "你养了一只橘猫啊。"

    def setUp(self):
        super().setUp()
        self.server.memory = Memory(self.store())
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
        self.assertEqual((row["state"], row["raw_reply"], row["reply"]),
                         ("interrupted", self.FIRST, shown(self.server, line_id)))
        self.line("再说一句")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.request("DELETE", f"/memory/facts/{self.fact_id}?expected_version=1&cascade="), (200, {"deleted": True}))
        [row] = [r for r in self.rows() if r["turn_id"] == line_id]
        self.assertEqual(row["state"], "cancelled")
        self.assertEqual([turn[0]["content"] for turn in self.server.mouth.history], ["再说一句"])

    def test_a_line_kept_by_a_late_end_receipt_leaves_with_the_fact(self):
        line_id, first = self.streaming()
        self.receipt(first, "started")
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "barge_in"})[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.fake.chunks, self.fake.delay = REPLY, 0.0
        self.assertEqual(self.receipt(first, "ended", 2 * HALF)[1]["applied"], True)
        self.assert_taken_back(line_id)


class CutAfterStreamingTest(PlaybackCase):
    """A cut after the line streamed, while its speech plays, settles the line by the renderer's receipts."""

    def speech_cancelled(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"]

    def attended_line(self):
        """A two-clause line said and fully synthesized with an attention store, so its context used the activity; the
        clauses' speech_ids."""
        self.server.attention = AttentionStore(Path(self.data.name) / "attention.sqlite",
                                               Blacklist(deny_blacklist(Path(self.data.name) / "blacklist.json")))
        self.addCleanup(self.server.attention.close)
        self.fake.chunks = ["第一句话说完了，", "第二句话也说完了。"]
        self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, 2)
        return [b["speech_id"] for _, b in self.tts.bodies]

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
        # HALF ends the first segment's silence: its 38400 speech samples of the two segments' 76800, half the words.
        self.assertEqual((row["state"], row["reply"], row["raw_reply"]),
                         ("interrupted", "第一句话说完了，第二句话也说完了。", "第一句话说完了，第二句话"))


class PlayerGoneTest(PlaybackCase):
    """A written line whose renderer goes away while it plays its second clause, or whose second clause the voice
    fails, keeps every word, also once the next line begins and the renderer's late receipts arrive; only the user's
    own cut leaves her just what was heard, while the page still shows every word."""
    CLAUSES = ["第一句话说完了，", "第二句话也说完了，", "第三句也说完了。"]

    def test_only_the_user_s_cut_keeps_less_than_the_written_line(self):
        whole = "".join(self.CLAUSES)
        for case, expected in (("renderer_gone", (whole, "completed")),
                               ("renderer_gone_late_end", (whole, "completed")),
                               ("tts_failed", (whole, "completed")),
                               ("barge_in", (self.CLAUSES[0] + "第二句话", "interrupted"))):
            with self.subTest(case=case):
                self.server.mouth.history.clear()
                now = [100.0]
                self.relay.clock = lambda: now[0]
                self.requested()
                self.fake.chunks, before = self.CLAUSES, len(self.tts.bodies)
                ended = sum(line["event"] in ("complete", "cancelled") for line in self.collect(self.relay, 0))
                self.tts.fail = {before + 1: 500} if case == "tts_failed" else {}
                body, _ = self.line("你好")
                self.assertTrue(wait_for(lambda: not self.server._live_lines))
                self.collect(self.relay, ended + (2 if case == "tts_failed" else 3))
                first, second, third = [b["speech_id"] for _, b in self.tts.bodies[before:before + 3]]
                self.receipt(first, "started")
                self.receipt(first, "ended", 2 * HALF)
                if case == "tts_failed":
                    self.receipt(third, "started")
                    self.receipt(third, "ended", 2 * HALF)
                elif case == "barge_in":
                    self.receipt(second, "started")
                    self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "barge_in"})[0], 202)
                    self.receipt(second, "interrupted", HALF, reason="barge_in")
                else:
                    self.receipt(second, "started")
                    self.receipt(second, "interrupted", HALF, reason=CONNECTION_LOST)
                now[0] += 60  # the next line comes long after the rest would have played
                self.fake.chunks = REPLY
                self.line("下一句")
                if case == "renderer_gone_late_end":  # the renderer back: the third clause's end, late
                    self.assertEqual(self.receipt(third, "ended", 2 * HALF)[1]["applied"], True)
                [row] = [r for r in self.rows() if r["turn_id"] == body["line_id"]]
                self.assertEqual((row["reply"], row["raw_reply"], row["state"]), (whole, *expected))
                self.assertEqual([turn[1]["content"] for turn in self.server.mouth.history
                                  if turn[0]["content"] == "你好"], [expected[0]])


class TakenOverTest(PlaybackCase):
    """Whatever ends a line while the renderer still has some of it to play leaves her only what was heard, also a
    newer line that takes over without a cut; once the renderer itself went away she keeps every word, however soon
    the next one comes. The page keeps the whole written line either way. The first clause has ended and the second
    not started in each."""
    CLAUSES = PlayerGoneTest.CLAUSES
    HEARD = (CLAUSES[0], "interrupted", [CLAUSES[0]])

    def setUp(self):
        super().setUp()
        self.now = [100.0]
        self.relay.clock = lambda: self.now[0]

    def spoken(self):
        """The line 你好 in three clauses, synthesized, its first clause played: its line_id and clause speech_ids."""
        self.server.mouth.history.clear()
        self.requested()
        self.fake.chunks, before = self.CLAUSES, len(self.tts.bodies)
        ended = sum(line["event"] in ("complete", "cancelled") for line in self.collect(self.relay, 0))
        body, _ = self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, ended + 3)
        clauses = [b["speech_id"] for _, b in self.tts.bodies[before:before + 3]]
        self.receipt(clauses[0], "started")
        self.receipt(clauses[0], "ended", 2 * HALF)
        return body["line_id"], clauses

    def next_line(self):
        self.fake.chunks = REPLY
        self.line("下一句")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))

    def kept(self, line_id):
        """(the reply her next turn reads, state) of the line's row and its replies in the mouth's window, also as a
        restart reads it back; the page keeps the whole written line in each."""
        [row] = [r for r in self.rows() if r["turn_id"] == line_id]
        self.assertEqual(row["reply"], "".join(self.CLAUSES))
        live = [turn[1]["content"] for turn in self.server.mouth.history if turn[0]["content"] == "你好"]
        reloaded = [turn[1]["content"] for turn_id, turn in self.server._read_window(self.server.character,
                                                                                     self.server.mouth)
                    if turn_id == line_id]
        self.assertEqual(reloaded, live)
        return row["raw_reply"], row["state"], live

    def test_each_cut_of_the_user_keeps_what_was_heard(self):
        cuts = {"barge_in": lambda b: self.request("POST", "/turn/cancel", {"reason": "barge_in"}),
                "client_cancel": lambda b: self.request("POST", "/turn/cancel", {"reason": "client_cancel"}),
                "stop": lambda b: self.server.stop_turn("stop"),
                "switch": lambda b: self.server._cut("switch"),
                "hide": lambda b: self.server._cut("hide"),
                "mute": lambda b: self.server._cut("mute"),
                "tap": lambda b: self.request("POST", "/speech/cancel", {}),
                "tap_clause": lambda b: self.request("POST", "/speech/cancel", {"speech_id": b}),
                "memory_changed": lambda b: self.server.cancel_turn("memory_changed"),
                "context_cleared": lambda b: self.server.cancel_turn("context_cleared"),
                "new_message": None}
        for kind, cut in cuts.items():
            with self.subTest(cut=kind):
                line_id, (_, second, _) = self.spoken()
                if cut is not None:
                    cut(second)
                    self.now[0] += 60
                self.next_line()
                self.assertEqual(self.kept(line_id), self.HEARD)


if __name__ == "__main__":
    unittest.main()
