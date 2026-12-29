"""Playback receipts in the server: POST /speech/playback, and an interrupted line keeps only what was heard."""
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.speech import SpeechMixin  # noqa: E402
from character_agent.presentation import PreparedReply  # noqa: E402
from daemon.speech_control import SpeechControlMixin  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from personal.memory import Memory  # noqa: E402
from test_history_server import REPLY, HistoryServerCase  # noqa: E402
from support import KernelLines, ScriptedMouth, say_line, speech_relay  # noqa: E402
import test_speech  # noqa: E402
from test_turn import relay_for, wait_for  # noqa: E402
from voice.reasons_generated import CONNECTION_LOST  # noqa: E402

HALF = 44800  # FakeTTS sends two segments of 44800 samples


def shown(server, line_id):
    """The text the page was sent of a line: its feed line events' deltas."""
    return "".join(item["data"]["text_delta"] for item in server.feed.since(0)
                   if item["event"] == "line" and item["data"].get("line_id") == line_id)


class PlaybackSwitchTest(unittest.TestCase):
    def test_an_end_receipt_finishes_the_clause_even_when_voice_switches_to_text_only(self):
        handler = SpeechMixin()
        server, handler.json = SpeechControlMixin(), Mock()
        handler.server = server
        server.spatial, server._speech_trace_lock, server._speech_traces = Mock(), threading.Lock(), {}
        relay = server.speech = speech_relay(None, 1, engine=lambda _: test_speech.FakeBreeze(["你好。"]))
        speech = say_line(relay, "announce-1", "你好。")
        self.assertTrue(relay._utterance.finished.wait(5))
        receipt = relay.receipt

        def switch(*args):
            result = receipt(*args)
            server.speech = None
            return result

        relay.receipt = switch
        handler._speech_playback({"speech_id": speech, "state": "ended", "sample": 4800, "rate": 48000})
        handler.json.assert_called_once_with(200, {"applied": True, "why": None, "own": False})
        server.spatial.motion_clause_end.assert_called_once_with((relay.utterance_of(speech), relay.clause_of(speech)))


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


class NoticedLines(KernelLines):
    """A run that writes its answer in two final items, as the Claude runner does, and whose check then failed."""
    PARTS, NOTICE = ("我看一下。", "我写好了报告。"), "这次检查没有通过。"

    def prepare(self, line_id, text, cancel, *args, **options):
        for index, part in enumerate(self.PARTS):
            cancel.answer.delta(part, f"item-{index}")
        return PreparedReply(self.NOTICE + "\n\n" + "".join(self.PARTS))


class NoticedAnswerTest(PlaybackCase):
    def test_a_failed_check_notice_adds_only_itself_after_a_two_part_answer(self):
        self.server.character_agent = NoticedLines(self.server)
        _body, events = self.line("写份报告")
        self.assertTrue(wait_for(lambda: not self.server._live_lines and self.server.window()))
        [utterance] = self.relay._utterances.values()
        self.assertTrue(utterance.finished.wait(5))  # every clause synthesized
        shown = "".join(e["text_delta"] for e in events)
        spoken = "".join(b["text"] for _, b in self.tts.bodies)
        for text in (shown, spoken, self.server.window()[-1][1][1]["content"]):
            for part in (*NoticedLines.PARTS, NoticedLines.NOTICE):
                self.assertEqual(text.count(part), 1, repr(text))


class OwnLineTest(PlaybackCase):
    """The camera is near while she says a line unasked, by the answers to its receipts."""

    def test_her_own_line_goes_on_until_its_last_sentence_ended_over_a_long_pause_between_two(self):
        utterance = self.relay.begin_utterance("announce-7")
        first = self.relay.add_clause(utterance, "第一句。")
        self.assertTrue(wait_for(lambda: self.relay._speeches[first].done.is_set()))
        self.receipt(first, "started")
        self.assertIs(self.receipt(first, "ended", 2 * HALF)[1]["own"], True)  # the next sentence is not written yet
        second = self.relay.add_clause(utterance, "第二句。")
        self.relay.end_utterance(utterance)
        self.assertTrue(wait_for(lambda: self.relay._speeches[second].done.is_set()))
        self.assertIs(self.receipt(second, "started")[1]["own"], True)
        self.assertIs(self.receipt(second, "ended", 2 * HALF)[1]["own"], False)

    def test_a_stopped_line_of_her_own_is_over_with_the_sentence_it_was_stopped_in(self):
        utterance = self.relay.begin_utterance("announce-7")
        first = self.relay.add_clause(utterance, "第一句。")
        self.relay.add_clause(utterance, "第二句。")
        self.assertTrue(wait_for(lambda: self.relay._speeches[first].done.is_set()))
        self.receipt(first, "started")
        self.assertIs(self.receipt(first, "interrupted", HALF, reason="user_stop")[1]["own"], False)

    def test_a_receipt_says_whether_the_line_is_her_own(self):
        for source, line_id, own in (("text", "t1", False), ("proactive", "p1", True), ("announce", "announce-7", True), ("gift", "g1", False)):
            with self.subTest(source=source):
                before = len(self.tts.bodies)
                self.server.start_line(line_id, "一句话", source=source, scripted=("say", "你好呀。"))
                self.assertTrue(wait_for(lambda: len(self.tts.bodies) > before))
                speech_id = self.tts.bodies[-1][1]["speech_id"]
                self.assertEqual(self.receipt(speech_id, "started"), (200, {"applied": True, "why": None, "own": own}))
                self.receipt(speech_id, "ended", 2 * HALF)
                self.assertTrue(wait_for(lambda: not self.server._live_lines))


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
        self.server.memory.delete(self.fact_id)
        self.server._memories_changed([self.fact_id])  # as when it goes with what was seen
        [row] = [r for r in self.rows() if r["turn_id"] == line_id]
        self.assertEqual(row["state"], "cancelled")
        self.assertEqual([turn[0]["content"] for _, turn in self.server.window()], ["再说一句"])

    def test_a_line_kept_by_a_late_end_receipt_leaves_with_the_fact(self):
        line_id, first = self.streaming()
        self.receipt(first, "started")
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "barge_in"})[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.fake.chunks, self.fake.delay = REPLY, 0.0
        self.assertEqual(self.receipt(first, "ended", 2 * HALF)[1]["applied"], True)
        self.assert_taken_back(line_id)


class ShutdownTest(PlaybackCase):
    def test_what_was_heard_of_a_reply_outlives_agentd_ending_before_the_receipt_of_the_cut(self):
        self.fake.chunks, self.fake.delay = [*PlayerGoneTest.CLAUSES[:2], *["后面还有很多。"] * 20], 0.1
        line_id = self.request("POST", "/say", {"text": "明天几点的飞机"})[1]["line_id"]
        self.collect(self.relay, 2)
        first, second = [body["speech_id"] for _, body in self.tts.bodies[:2]]
        self.receipt(first, "started")
        self.receipt(first, "ended", 2 * HALF)
        self.receipt(second, "started")
        self.server.cancel_turn("client_cancel")  # as shutdown_cleanly() does
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        told = lambda: [(r["turn_id"], r["state"], r["raw_reply"]) for r in self.rows()]  # noqa: E731
        self.assertEqual(told(), [(line_id, "interrupted", "第一句话说完了，")])
        self.receipt(second, "interrupted", HALF, reason="client_cancel")
        self.assertEqual(told(), [(line_id, "interrupted", "第一句话说完了，第二句话")])


class CutAfterStreamingTest(PlaybackCase):
    """A cut after the line streamed, while its speech plays, settles the line by the renderer's receipts."""

    def speech_cancelled(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"]

    def attended_line(self):
        """A two-clause line said and fully synthesized with an attention store, so its context used the activity; the
        clauses' speech_ids."""
        self.server.attention = AttentionStore(Path(self.data.name) / "attention.sqlite",
                                               Blacklist(Path(self.data.name) / "blacklist.json"))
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
    """Losing the renderer leaves playback uncertain. A clause the voice failed to synthesize was never heard."""
    CLAUSES = ["第一句话说完了，", "第二句话也说完了，", "第三句也说完了。"]

    def test_only_a_known_synthesis_failure_drops_the_missing_clause(self):
        whole = "".join(self.CLAUSES)
        for case in ("renderer_gone", "renderer_gone_late_end", "tts_failed"):
            with self.subTest(case=case):
                self.server.history.conversations.create()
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
                else:
                    self.receipt(second, "started")
                    self.receipt(second, "interrupted", HALF, reason=CONNECTION_LOST)
                now[0] += 60  # the next line comes long after the rest would have played
                self.fake.chunks = REPLY
                self.line("下一句")
                if case == "renderer_gone_late_end":  # the renderer back: the third clause's end, late
                    self.assertEqual(self.receipt(third, "ended", 2 * HALF)[1]["applied"], True)
                [row] = [r for r in self.rows() if r["turn_id"] == body["line_id"]]
                heard = self.CLAUSES[0] + self.CLAUSES[2] if case == "tts_failed" else whole
                self.assertEqual((row["reply"], row["raw_reply"], row["state"]),
                                 (whole, heard, "interrupted" if case == "tts_failed" else "completed"))
                self.assertEqual([turn[1]["content"] for _, turn in self.server.window()
                                  if turn[0]["content"] == "你好"], [heard])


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
        self.server.history.conversations.create()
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
        """(the reply her next turn reads, state) of the line's row and its replies in the window; the page keeps the whole written line in each."""
        [row] = [r for r in self.rows() if r["turn_id"] == line_id]
        self.assertEqual(row["reply"], "".join(self.CLAUSES))
        live = [turn[1]["content"] for turn_id, turn in self.server.window() if turn_id == line_id]
        return row["raw_reply"], row["state"], live

    def test_each_cut_of_the_user_keeps_what_was_heard(self):
        cuts = {"barge_in": lambda b: self.request("POST", "/turn/cancel", {"reason": "barge_in"}),
                "hide": lambda b: self.server._cut("hide"),
                "tap": lambda b: self.request("POST", "/speech/cancel", {}),
                "tap_clause": lambda b: self.request("POST", "/speech/cancel", {"speech_id": b}),
                "new_message": None}
        for kind, cut in cuts.items():
            with self.subTest(cut=kind):
                line_id, (_, second, _) = self.spoken()
                if cut is not None:
                    cut(second)
                    self.now[0] += 60
                self.next_line()
                self.assertEqual(self.kept(line_id), self.HEARD)

    def hold(self, on):
        self.assertEqual(self.request("POST", "/speech/hold", {"on": on})[0], 200)

    def test_a_press_without_words_has_her_say_the_cut_clause_again_and_go_on(self):
        line_id, (first, second, third) = self.spoken()
        self.receipt(second, "started")
        generation, before = self.server.turn_generation, len(self.tts.bodies)
        self.hold(True)
        self.assertEqual(self.receipt(second, "interrupted", HALF, reason="C3_stop_speech")[1]["applied"], False)
        with patch.object(self.server.character_agent, "drop_waiting") as drop:
            self.assertEqual(self.request("POST", "/speech/cancel", {"reason": "client_cancel", "speech_id": second})[0], 409)
        drop.assert_not_called()  # it stopped nothing, so the user's saved answers stay
        self.assertFalse(wait_for(lambda: len(self.tts.bodies) > before, 0.2))
        self.hold(False)
        self.assertTrue(wait_for(lambda: [c["state"] for c in self.relay.utterance(self.relay._utterance.utterance_id)]
                                 == ["ready"] * 3))
        again = [body for _, body in self.tts.bodies[before:]]
        self.assertEqual([(b["text"], v["clause_index"], v["spoken_text_revision"]) for b in again for v in [self.relay._v2(b["speech_id"])]],
                         [(self.CLAUSES[1], 0, 2), (self.CLAUSES[2], 1, 2)])
        for body in again:
            self.receipt(body["speech_id"], "started")
            self.receipt(body["speech_id"], "ended", 2 * HALF)
        self.assertEqual(self.server.turn_generation, generation)
        self.next_line()
        whole = "".join(self.CLAUSES)
        self.assertEqual(self.kept(line_id), (whole, "completed", [whole]))

    def test_speech_heard_during_a_hold_cuts_her_as_without_one(self):
        kept = []
        for held, late in ((False, False), (True, False), (True, True)):
            line_id, (_, second, _) = self.spoken()
            self.receipt(second, "started")
            if held:
                self.hold(True)
            if not late:
                self.receipt(second, "interrupted", HALF, reason="C3_stop_speech")
            status, body = self.request("POST", "/turn/cancel", {"reason": "barge_in"})
            self.assertEqual((status, self.relay.busy()), (202, False))
            if late:
                self.receipt(second, "interrupted", HALF, reason="C3_stop_speech")
            self.next_line()  # the hold is over: it is spoken
            kept.append(self.kept(line_id))
        self.assertEqual(kept, [kept[0]] * 3)
        self.assertEqual(kept[0][1], "interrupted")
