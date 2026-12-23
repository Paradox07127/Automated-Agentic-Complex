"""Playback receipts in the server: POST /speech/playback, and an interrupted line keeps only what was heard."""
from pathlib import Path
import random
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402
from personal.memory import Memory  # noqa: E402
from test_history_server import REPLY, HistoryServerCase, history_rows  # noqa: E402
from test_server import KernelLines, Script, ScriptedMouth  # noqa: E402
import test_speech  # noqa: E402
from test_turn import GatedEngine, GatedMouth, relay_for, wait_for  # noqa: E402
from voice.reasons_generated import CONNECTION_LOST  # noqa: E402
from voice.speech import PLAYING, SpeechRelay  # noqa: E402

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

    def spoken_line(self, text="你好"):
        """A line said, sent to TTS and fully synthesized; its speech_id."""
        self.line(text)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, 1)
        return self.tts.bodies[-1][1]["speech_id"]


# Three seeds of lines that once kept less than was heard, or a piece out of the middle of it, replay first.
HEARD_SEEDS = (287, 1211, 2676, *range(45))
HEARD_STEPS = 60  # moves of each line at most before it is ended
WORDS = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉"
CUTS = ("barge_in", "receipt_first", "stop", "new_input")


class HeardRun:
    """One random line of seed: the model writes 1-3 clauses a step at a time (GatedMouth), the voice synthesizes each
    a chunk at a time and may fail one before its audio (GatedEngine), and a renderer plays the clauses in order a
    character at a time, sending receipts that arrive at once, later in any order, or, in a lossy run, never; there the
    renderer may also go away. The user cuts in once at most: talking over her (the cut first or the renderer's
    receipt first), the stop, or new input. log: each move, for replay."""

    def __init__(self, case, seed):
        self.case, self.server, self.seed, self.rng = case, case.server, seed, random.Random(seed)
        self.lossy = self.rng.random() < 0.3
        self.engine = GatedEngine()
        case.addCleanup(self.engine.close)
        self.relay = SpeechRelay(None, 1, "voice_a", "zh", clock=lambda: 100.0, engine=lambda _: self.engine)
        self.relay.on_event = self.server.on_speech_event
        self.relay.generation = self.server.turn_generation
        self.server.speech = self.relay
        self.chunks = ["".join(self.rng.choice(WORDS) for _ in range(self.rng.randint(3, 6))) + "。"
                       for _ in range(self.rng.randint(1, 3))]
        self.log, self.held, self.lost = [f"lossy={self.lossy}", f"chunks={self.chunks}"], [], []
        self.utterance, self.at, self.k, self.played = None, 0, None, []  # the clause playing, its characters played
        self.cut = self.gone = False
        self.last = {}  # speech_id -> the state of the last receipt of it that arrived
        self.written = 0  # model steps given
        self.heard = None  # what the user heard of the line once cut

    def check(self):
        mouth, case = self.server.mouth, self.case
        mouth.gated, mouth.script.chunks = True, self.chunks
        mouth.idle.clear()
        self.user = f"第{self.seed}句话"
        status, body = case.request("POST", "/say", {"text": self.user, "source": "text"})
        case.assertEqual(status, 202, body)
        self.line_id = body["line_id"]
        self.settle()
        # The step the user cuts in at, and in a lossy run the one the renderer goes away at; None for never.
        cut_at = self.rng.randrange(HEARD_STEPS) if self.rng.random() < 0.85 else None
        gone_at = self.rng.randrange(HEARD_STEPS) if self.lossy and self.rng.random() < 0.5 else None
        for step in range(HEARD_STEPS):
            moves = [("cut", self.cut_in)] if step == cut_at and not self.cut else \
                [("renderer_gone", self.renderer_gone)] if step == gone_at and not self.cut else self.moves()
            if not moves and cut_at is not None and not self.cut:
                moves = [("cut", self.cut_in)]  # nothing else is left to happen first
            if not moves:
                break
            name, move = self.rng.choice(moves)
            self.log.append(name)
            move()
            self.settle()
        self.end()
        rows = [row for row in history_rows(self.server.history) if row["turn_id"] == self.line_id]
        # What her next turn reads of the line: the raw reply of a heard row.
        recorded = rows[0]["raw_reply"] if rows and rows[0]["state"] in ("completed", "interrupted") else ""
        window = [turn[1]["content"] for turn in self.server.mouth.history if turn[0]["content"] == self.user]
        expected = self.expected(recorded)
        where = f"seed {self.seed}: {self.log}"
        case.assertEqual(recorded, expected, where)
        case.assertEqual(window, [expected] if expected else [], where)
        case.assertEqual([row["reply"] for row in rows], [shown(self.server, self.line_id)], where)

    def expected(self, recorded):
        whole = "".join(self.chunks)
        if not self.cut:
            return whole  # the rest is still to play
        if not self.lost and not self.gone:
            return self.heard
        # A receipt lost or the renderer gone: no more than the user heard; except that the line stays as written
        # while agentd still takes a clause as playing (the last receipt of it that arrived says so), or once the
        # renderer was lost while it played one.
        if recorded == whole and any(state in PLAYING + ("unknown",) for state in self.last.values()):
            return whole
        self.case.assertTrue(self.heard.startswith(recorded), f"seed {self.seed}: {self.log} {recorded!r}")
        return recorded

    # --- the moves

    def moves(self):
        moves = []
        mouth = self.server.mouth
        if not self.cut and self.live() and mouth.idle.is_set():
            moves.append(("write", self.write))
        stream = self.synthesizing()
        if stream is not None:
            moves.append(("synthesize", stream.step))
            if stream.given == 0 and self.rng.random() < 0.1:
                moves.append(("tts_fails", lambda: stream.step(fail=True)))
        clauses = self.clauses()
        if not self.cut and not self.gone and self.at < len(clauses):
            clause = clauses[self.at]
            got, total = self.audio(clause["speech_id"])
            if self.k is None and got is not None:
                moves.append(("start", self.start))
            elif self.k is not None and self.k < len(clause["text"]) \
                    and (total is not None or self.sample(clause, self.k + 1) <= got):
                moves.append(("play", self.play))
            elif self.k is not None and self.k == len(clause["text"]) and total is not None:
                moves.append(("finish", self.finish))
        if self.held and self.rng.random() < 0.3:
            moves.append(("late", lambda: self.deliver(self.held.pop(self.rng.randrange(len(self.held))))))
        return moves

    def write(self):
        self.written += 1
        self.server.mouth.step()

    def start(self):
        clause = self.clauses()[self.at]
        self.k = 0
        self.send(clause["speech_id"], "started", 0)

    def play(self):
        clause = self.clauses()[self.at]
        self.k += 1
        if self.rng.random() < 0.5:
            self.send(clause["speech_id"], self.rng.choice(("buffering", "resumed")), self.sample(clause, self.k))

    def finish(self):
        clause = self.clauses()[self.at]
        total = self.audio(clause["speech_id"])[1]
        # The end's sample is where the renderer's own clock stopped, which may fall short of the samples it was sent.
        self.send(clause["speech_id"], "ended", self.rng.choice((total, self.rng.randint(total * 3 // 4, total))))
        self.played.append(clause["text"])
        self.at, self.k = self.at + 1, None

    def playing(self):
        """The clause the renderer plays now, None between clauses."""
        return self.clauses()[self.at] if self.k is not None else None

    def cut_in(self):
        kind, clause = self.rng.choice(CUTS), self.playing()
        self.log[-1] = f"cut:{kind}"
        self.cut, self.heard = True, "".join(self.played) + (clause["text"][:self.k] if clause else "")
        if self.utterance is None:
            self.heard = "".join(self.chunks[:self.written])  # nothing voiced yet: what was shown of it
        elif not self.live() and all(c["state"] in ("failed", "cancelled") or self.last.get(c["speech_id"]) == "ended"
                                     for c in self.clauses()):
            # It ran its course before the cut, which cuts none of it, a clause the voice failed too; so does the
            # next line new input starts.
            self.heard = "".join(self.chunks)
        interrupted = None if clause is None or self.gone else \
            (clause["speech_id"], "interrupted", self.sample(clause, self.k), "barge_in")
        # Before new input's line, whose thread would race a receipt sent after it.
        first = kind in ("receipt_first", "new_input")
        if first and interrupted:
            self.send(*interrupted)
        if kind == "new_input":
            self.server.mouth.gated, self.server.mouth.script.chunks = False, ["好的。"]
            status, _ = self.case.request("POST", "/say", {"text": f"新的话{self.seed}", "source": "text"})
        else:
            reason = "client_cancel" if kind == "stop" else "barge_in"
            status, _ = self.case.request("POST", "/turn/cancel", {"reason": reason})
        self.case.assertEqual(status, 202, f"seed {self.seed}: {self.log}")
        if not first and interrupted:
            self.send(*interrupted)

    def renderer_gone(self):
        clause = self.playing()
        if clause is not None:
            self.send(clause["speech_id"], "interrupted", self.sample(clause, self.k), CONNECTION_LOST)
        self.gone = True

    def send(self, speech_id, state, sample, reason=None):
        receipt = (speech_id, state, sample, reason)
        fate = "lost" if self.lossy and self.rng.random() < 0.2 else "held" if self.rng.random() < 0.3 else "now"
        self.log.append(f"{state}:{self.clause_index(speech_id)}@{sample}:{fate}")
        if fate == "lost":
            self.lost.append(receipt)
        elif fate == "held":
            self.held.append(receipt)
        else:
            self.deliver(receipt)

    def deliver(self, receipt):
        speech_id, state, sample, reason = receipt
        status, answer = self.case.receipt(speech_id, state, sample, **({"reason": reason} if reason else {}))
        self.case.assertEqual(status, 200, f"seed {self.seed}: {self.log}")
        if answer["applied"]:
            self.last[speech_id] = "unknown" if reason == CONNECTION_LOST else state

    def end(self):
        """The line runs out: the model writes to its end unless cut, then every receipt held back arrives."""
        mouth = self.server.mouth
        while not self.cut and self.live():
            if mouth.idle.is_set():
                self.log.append("write")
                mouth.step()
            self.settle()
        self.rng.shuffle(self.held)
        while self.held:
            receipt = self.held.pop()
            self.log.append(f"late:{receipt[1]}:{self.clause_index(receipt[0])}")
            self.deliver(receipt)
        self.case.assertTrue(wait_for(lambda: not self.server._live_lines, step=0.001))

    # --- what the server and the relay are at

    def live(self):
        return any(getattr(cancel, "line_id", None) == self.line_id for cancel in tuple(self.server._live_lines))

    def clauses(self):
        voiced = self.server._voiced
        if self.utterance is None and voiced is not None and voiced[0] == self.line_id:
            self.utterance = voiced[1]
        clauses = self.relay.utterance(self.utterance) if self.utterance is not None else ()
        while self.k is None and self.at < len(clauses) and clauses[self.at]["state"] == "failed" \
                and self.audio(clauses[self.at]["speech_id"])[0] is None:
            self.at += 1  # nothing of it reached the renderer
        return clauses

    def clause_index(self, speech_id):
        return next((c["clause_index"] for c in self.clauses() if c["speech_id"] == speech_id), "?")

    def synthesizing(self):
        """The stream of the clause being synthesized once it waits for its next step, else None."""
        clause = next((c for c in self.clauses() if c["state"] is None), None)
        stream = clause and self.engine.streams.get(clause["speech_id"])
        return stream if stream is not None and stream.idle.is_set() else None

    def settle(self):
        """Until each thread of the line waits for the test: the model for its next step (unless cut, the line then
        ends), the voice for its next chunk."""
        def quiet():
            if self.cut and self.server._live_lines or self.live() and not self.server.mouth.idle.is_set():
                return False
            clause = next((c for c in self.clauses() if c["state"] is None), None)
            return clause is None or self.synthesizing() is not None
        self.case.assertTrue(wait_for(quiet, step=0.001), f"seed {self.seed}: {self.log}")

    def audio(self, speech_id):
        """(samples the renderer got, total once synthesized) of a clause; (None, None) before its begin."""
        got, total = None, None
        for item in self.relay.lines.since(0):
            line = item["data"]
            if line["speech_id"] == speech_id:
                got = (got or 0) + (line["samples"] if line["event"] == "audio" else 0)
                total = line["total_samples"] if line["event"] == "complete" else total
        return got, total

    def sample(self, clause, k):
        """The sample at which k characters of clause were played."""
        got, total = self.audio(clause["speech_id"])
        whole = total if total is not None else max(got or 0, SpeechRelay._estimated_samples(clause["text"]))
        return round(k * whole / len(clause["text"]))


class InterruptedLineTest(PlaybackCase):
    def test_after_any_cut_the_history_and_her_window_keep_what_was_heard_and_nothing_after_it(self):
        """Random but repeatable lines (HeardRun): what the user heard is each clause the renderer played to its end,
        and of the clause it played when the user cut in, its first k characters, where k is that clause's played
        share of its audio (all of it once synthesized, else the larger of the audio sent and the text's estimated
        length) cut by characters; nothing of the clauses after it. Once every receipt of a cut line has arrived, in
        whatever order, the history row (completed or interrupted) and her window keep exactly that; a line nobody
        cut keeps its whole reply. With a receipt lost or the renderer gone, the line keeps no more than the user
        heard, except as noted in HeardRun.expected."""
        self.server.mouth = GatedMouth(Script(), character="aster")
        for seed in HEARD_SEEDS:
            with self.subTest(seed=seed):
                HeardRun(self, seed).check()

    def two_clauses(self):
        """A two-clause line said and fully synthesized; the clauses' speech_ids."""
        self.fake.chunks = ["第一句话说完了，", "第二句话也说完了。"]
        self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, 2)
        self.assertEqual([b["text"] for _, b in self.tts.bodies], ["第一句话说完了，", "第二句话也说完了。"])
        return [b["speech_id"] for _, b in self.tts.bodies]


class CutWhileStreamingTest(PlaybackCase):
    """A line the user cuts while the model still writes it leaves her what was heard, as one cut after it does, and
    the page what it was sent."""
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

    def test_receipts_before_its_row_is_written_keep_what_was_heard_also_when_an_empty_one_comes_first(self):
        # The second clause's interrupted receipt at its first sample says nothing was heard; the first clause's end
        # says its words were, and either may come alone.
        for first_ends, expected in ((True, ("interrupted", [self.FIRST])), (False, ("cancelled", []))):
            with self.subTest(first_ends=first_ends):
                self.server.mouth.history.clear()
                before = len(self.tts.bodies)
                self.fake.chunks, self.fake.delay = [self.FIRST, "第二句话也说完了。"] + ["二"] * 20, 0.1
                status, body = self.request("POST", "/say", {"text": "你好"})
                self.assertEqual(status, 202)
                self.assertTrue(wait_for(lambda: len(self.tts.bodies) == before + 2))
                first, second = [b["speech_id"] for _, b in self.tts.bodies[before:]]
                self.receipt(first, "started")
                end_utterance = self.relay.end_utterance

                def receipts_first(utterance_id):
                    # The cut line has stopped streaming and not yet written its row when the renderer's receipts
                    # come, out of order.
                    sent = [self.receipt(second, "interrupted", 0, reason="barge_in")]
                    if first_ends:
                        sent.append(self.receipt(first, "ended", 2 * HALF))
                    self.assertEqual([answer["applied"] for _, answer in sent], [True] * len(sent))
                    return end_utterance(utterance_id)
                with patch.object(self.relay, "end_utterance", receipts_first):
                    self.cut()
                [row] = [r for r in self.rows() if r["turn_id"] == body["line_id"]]
                live = [turn[1]["content"] for turn in self.server.mouth.history]
                reloaded = [turn[1]["content"] for line_id, turn in self.server._read_window(self.server.character,
                                                                                             self.server.mouth)
                            if line_id == body["line_id"]]
                self.assertEqual((row["state"], live, reloaded), (*expected, expected[1]))
                # The page keeps what it was sent before the cut, more than was heard, and none of what was not sent.
                self.assertTrue(row["reply"].startswith(self.FIRST + "第二句话也说完了。"), row["reply"])
                self.assertEqual(row["reply"], shown(self.server, body["line_id"]))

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
        # HALF ends the first segment's silence: its 38400 speech samples of the two segments' 76800, half the words.
        self.assertEqual((row["state"], row["reply"], row["raw_reply"]),
                         ("interrupted", "第一句话说完了，第二句话也说完了。", "第一句话说完了，第二句话"))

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


    def test_a_renderer_lost_in_the_first_clause_and_back_for_the_third_keeps_the_written_line(self):
        # The second clause went out while no renderer read the stream: it never plays, though it is estimated to.
        whole = "".join(self.CLAUSES)
        for cut in ("new_input", "stop", "stop_while_the_second_plays"):
            with self.subTest(cut=cut):
                self.server.mouth.history.clear()
                self.relay.clock = lambda: 100.0
                self.requested()
                self.fake.chunks, before = self.CLAUSES, len(self.tts.bodies)
                ended = sum(line["event"] in ("complete", "cancelled") for line in self.collect(self.relay, 0))
                body, _ = self.line("你好")
                self.assertTrue(wait_for(lambda: not self.server._live_lines))
                self.collect(self.relay, ended + 3)
                first, second, third = [b["speech_id"] for _, b in self.tts.bodies[before:before + 3]]
                self.receipt(first, "started")
                self.receipt(first, "interrupted", HALF, reason=CONNECTION_LOST)
                if cut == "stop_while_the_second_plays":  # the user's own stop: as any, she keeps what was heard
                    self.receipt(second, "started")
                    self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel"})[0], 202)
                    self.receipt(second, "interrupted", 0, reason="client_cancel")
                    expected = "interrupted"  # half the first clause, as far as its lost renderer played it
                else:
                    self.receipt(third, "started")
                    self.receipt(third, "ended", 2 * HALF)
                    if cut == "stop":
                        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel"})[0], 202)
                    else:
                        self.fake.chunks = REPLY
                        self.line("下一句")
                    expected = "completed"
                [row] = [r for r in self.rows() if r["turn_id"] == body["line_id"]]
                self.assertEqual((row["reply"], row["state"]), (whole, expected))
                self.assertEqual([turn[1]["content"] for turn in self.server.mouth.history
                                  if turn[0]["content"] == "你好"], [whole] if expected == "completed" else ["第一句话"])


class BrokenSpeechTest(PlaybackCase):
    """A clause whose TTS stream breaks off after its first lines is recorded as a speech failure with its code."""

    def test_a_clause_the_tts_breaks_off_is_a_failure_and_one_the_user_cuts_is_not(self):
        self.fake.chunks = ["第一句话说完了，", "第二句话也说完了。"]
        self.tts.fail = {0: "drop"}
        with patch.object(self.server.errors, "record") as record:
            body, _ = self.line("你好")
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
            self.collect(self.relay, 2)
            broken = self.tts.bodies[0][1]["speech_id"]
            self.assertTrue(wait_for(lambda: self.server._speech_failed is not None))
            self.assertEqual((self.server._speech_failed["speech_id"], self.server._speech_failed["reason"]),
                             (broken, "empty_stream"))
            self.assertEqual([(c.args[0], c.args[1].split(" ")[0], c.kwargs["turn_id"]) for c in record.call_args_list],
                             [("speech_failed", "empty_stream", body["line_id"])])
            seen, relayed = [], self.relay.on_event
            self.relay.on_event = lambda kind, speech_id, attrs: (seen.append((kind, speech_id, attrs)),
                                                                  relayed(kind, speech_id, attrs))
            self.tts.fail, self.fake.chunks = {}, ["第三句话说完了。"]
            for cut_by in ({"reason": "client_cancel"}, {"text": "换个话题"}):  # the stop, and new input
                release = threading.Event()
                self.addCleanup(release.set)
                self.tts.hold = {len(self.tts.bodies): release}
                self.assertEqual(self.request("POST", "/say", {"text": "再说"})[0], 202)
                self.assertTrue(wait_for(lambda: self.relay.lines.since(0)[-1]["data"]["event"] == "speech.begin"))
                held = self.relay.lines.since(0)[-1]["data"]["speech_id"]
                self.assertEqual(self.request("POST", "/turn/cancel" if "reason" in cut_by else "/say", cut_by)[0], 202)
                self.assertTrue(wait_for(lambda: any(k == "speech.finished" and s == held for k, s, _ in seen)))
                [ended] = [a for k, s, a in seen if k == "speech.finished" and s == held]
                self.assertEqual(ended, {"total_samples": 0, "cancelled": True})
                release.set()
                self.assertTrue(wait_for(lambda: not self.server._live_lines and not self.relay.busy()))
            self.assertEqual(len(record.call_args_list), 1)
        self.assertEqual(self.server._speech_failed["speech_id"], broken)


class BusyKernel(KernelLines):
    """A character agent whose foreground run works while is_busy: a new message then starts a side line."""
    is_busy = False

    def busy(self):
        return self.is_busy

    def cancel_sides(self, sides, reason):
        pass


class TakenOverTest(PlaybackCase):
    """Whatever ends a line while the renderer still has some of it to play leaves her only what was heard, also a
    newer line that takes over without a cut; once the renderer itself went away she keeps every word, however soon
    the next one comes. The page keeps the whole written line either way. The first clause has ended and the second
    not started in each."""
    CLAUSES = PlayerGoneTest.CLAUSES
    HEARD = (CLAUSES[0], "interrupted", [CLAUSES[0]])
    WHOLE = ("".join(CLAUSES), "completed", ["".join(CLAUSES)])

    def setUp(self):
        super().setUp()
        self.now = [100.0]
        self.relay.clock = lambda: self.now[0]

    def spoken(self, first_played=True):
        """The line 你好 in three clauses, synthesized, its first clause played unless not first_played: its line_id and
        clause speech_ids."""
        self.server.mouth.history.clear()
        self.requested()
        self.fake.chunks, before = self.CLAUSES, len(self.tts.bodies)
        ended = sum(line["event"] in ("complete", "cancelled") for line in self.collect(self.relay, 0))
        body, _ = self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.collect(self.relay, ended + 3)
        clauses = [b["speech_id"] for _, b in self.tts.bodies[before:before + 3]]
        if first_played:
            self.receipt(clauses[0], "started")
            self.receipt(clauses[0], "ended", 2 * HALF)
        return body["line_id"], clauses

    def next_line(self, advance=0):
        self.now[0] += advance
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

    def test_a_new_message_while_her_run_works_keeps_what_was_heard(self):
        agent = self.server.character_agent = BusyKernel(self.server)
        line_id, _ = self.spoken()
        agent.is_busy = True
        with patch("daemon.turns.SIDE_SPEECH_WAIT", 0.0):  # the side line's reply takes over at once
            self.fake.chunks = REPLY
            status, said = self.request("POST", "/say", {"text": "插一句"})
            self.assertEqual(status, 202)
            self.assertTrue(wait_for(lambda: any(e["event"] == "turn_accepted" and e["data"]["side"]
                                                 and e["data"]["line_id"] == said["line_id"]
                                                 for e in self.server.feed.since(0))))
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
            self.assertTrue(wait_for(lambda: len(self.tts.bodies) >= 4))
        self.assertEqual(self.kept(line_id), self.HEARD)

    def test_an_announcement_over_her_line_keeps_what_was_heard(self):
        line_id, _ = self.spoken()
        self.server._voice_announcement(1, "提醒一下。", "reminder")
        self.assertEqual(self.kept(line_id), self.HEARD)

    def test_quitting_the_app_ends_her_line_as_heard(self):
        line_id, _ = self.spoken()
        self.server._cancel_closing_turns()
        self.assertEqual(self.kept(line_id), self.HEARD)

    def test_a_renderer_lost_after_the_user_s_cut_keeps_what_was_heard(self):
        line_id, (_, second, _) = self.spoken()
        self.receipt(second, "started")
        self.server._cancel_closing_turns()
        self.receipt(second, "interrupted", HALF, reason=CONNECTION_LOST)
        self.assertEqual(self.kept(line_id), (self.CLAUSES[0] + "第二句话", "interrupted", [self.CLAUSES[0] + "第二句话"]))

    def test_a_cut_after_the_renderer_came_back_keeps_what_was_heard(self):
        line_id, (first, second, _) = self.spoken(first_played=False)
        self.receipt(first, "started")
        self.receipt(first, "interrupted", HALF, reason=CONNECTION_LOST)
        self.receipt(second, "started")
        self.receipt(second, "ended", 2 * HALF)
        self.server._cancel_closing_turns()  # the third clause has not started
        # The lost first clause was heard as far as its renderer reported playing it: half of its words.
        heard = "第一句话" + self.CLAUSES[1]
        self.assertEqual(self.kept(line_id), (heard, "interrupted", [heard]))

    def test_a_new_message_after_the_renderer_was_killed_in_the_first_clause_keeps_the_written_line(self):
        line_id, (first, second, _) = self.spoken(first_played=False)
        self.receipt(first, "started")
        self.receipt(first, "interrupted", HALF, reason=CONNECTION_LOST)  # killed halfway through it
        self.receipt(second, "started")  # restarted, it plays the next clause
        self.next_line()
        self.receipt(second, "interrupted", HALF, reason="client_cancel")
        heard = "第一句话第二句话"
        self.assertEqual(self.kept(line_id), (heard, "interrupted", [heard]))

    def test_a_clause_played_out_before_the_shell_dropped_its_end_receipt_was_heard(self):
        line_id, (_, second, third) = self.spoken()
        self.receipt(second, "started")
        self.receipt(second, "interrupted", 2 * HALF, reason=CONNECTION_LOST)  # every sample of it played
        self.receipt(third, "started")
        self.next_line()
        self.receipt(third, "interrupted", 0, reason="client_cancel")
        heard = self.CLAUSES[0] + self.CLAUSES[1]
        self.assertEqual(self.kept(line_id), (heard, "interrupted", [heard]))

    def test_the_renderer_s_own_end_keeps_the_written_line_and_the_user_s_keeps_what_was_heard(self):
        partly = (self.CLAUSES[0] + "第二句话", "interrupted", [self.CLAUSES[0] + "第二句话"])
        for reason, expected in ((CONNECTION_LOST, self.WHOLE), ("client_cancel", partly),
                                 ("awaiting_character_replacement", partly), ("a_reason_not_known_yet", partly)):
            with self.subTest(reason=reason):
                line_id, (_, second, _) = self.spoken()
                self.receipt(second, "started")
                self.receipt(second, "interrupted", HALF, reason=reason)
                self.next_line()  # at once, before the rest of the line would have played
                self.assertEqual(self.kept(line_id), expected)


if __name__ == "__main__":
    unittest.main()
