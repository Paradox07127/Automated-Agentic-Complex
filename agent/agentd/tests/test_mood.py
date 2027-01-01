"""Her mood: how far events move it, how it returns to usual, and what of the user's touches and of the ends of work reaches it."""
from datetime import datetime, timezone
import itertools
import random
import threading
import time
from types import SimpleNamespace
import unittest
import unittest.mock

import support
import test_server
from brain.markers import FELT_RULE  # noqa: E402
from brain.persona import MOOD_RULE  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.mood import DOWN, EVENTS, FEELS, FRESH, HIGHEST, LOWEST, UP, WAVE, WHY, WHY_ASKED, Mood, Temper  # noqa: E402
from character.routine import Routine  # noqa: E402
from character_agent.job_runner import JobRunner  # noqa: E402
from sessions.claude_log import ClaudeLog  # noqa: E402
from daemon.line import Message  # noqa: E402
from infra import plugins  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from test_character_agent_integration import IntegrationFixture, history_rows  # noqa: E402

STILL = SimpleNamespace(uniform=lambda low, high: low)  # her activity's slow swing begins at 0 with the clock


class MoodTest(unittest.TestCase):
    def setUp(self):
        self.start()

    def start(self, rng=STILL):
        self.now, self.shown, self.changes = 0.0, "aster", []
        self.mood = Mood(lambda: self.shown, lambda kind, attrs, key: self.changes.append(attrs), lambda: self.now, rng)

    def feel(self, *events):
        """Each (minute, kind) or (minute, kind, strength)."""
        for minute, *event in events:
            self.now = minute * 60.0
            self.mood.felt(*event)

    def sad_for(self):
        """Minutes until she is neither low nor down any more."""
        start = self.now
        while self.mood.word() in ("low", "down"):
            self.now += 60
        return (self.now - start) / 60

    def test_one_failure_is_down_for_less_than_half_an_hour_and_a_second_within_minutes_is_low(self):
        self.feel((0, "failed"))
        self.assertEqual(self.mood.word(), "down")
        self.assertAlmostEqual(self.sad_for(), 23, delta=2)
        self.assertEqual(self.mood.word(), "normal")
        self.start()
        self.feel((0, "failed"), (5, "failed"))
        self.assertEqual(self.mood.word(), "low")
        self.start()
        self.feel((0, "insult", 3))
        self.assertEqual(self.mood.word(), "down", "one event alone reaches no strong word")

    def test_her_face_is_sad_for_a_minute_after_what_hurt_and_glad_for_as_long_as_she_is(self):
        def face(minute):
            self.now = minute * 60.0
            return self.mood.word(), self.mood.face()
        self.feel((0, "failed"))
        self.assertEqual([face(.9), face(1.1)], [("down", "down"), ("down", "normal")])
        self.feel((5, "failed"))
        self.assertEqual([face(5.9), face(6.1)], [("low", "low"), ("low", "normal")])
        while self.mood.word() == "low":
            self.now += 60
        self.assertEqual((self.mood.word(), self.mood.face()), ("down", "normal"), "no second time as it wears off")
        self.start()
        self.feel((0, "gift"))
        self.assertEqual(face(5), ("pleased", "pleased"))

    def test_a_pat_and_kind_words_bring_her_back_far_sooner(self):
        failures = (0, "failed"), (5, "failed"), (9, "failed")
        self.feel(*failures)
        self.now = 16 * 60.0
        alone = self.sad_for()
        self.start()
        self.feel(*failures, (14, "pat"), (16, "affection"))
        self.assertLess(self.sad_for() * 5, alone)
        self.assertEqual(self.mood.word(), "normal")

    def test_no_run_of_events_takes_her_out_of_bounds_or_keeps_her_from_usual(self):
        rng = random.Random(3)
        runs = [[(i / 6, "pat") for i in range(60)], [(i / 6, "insult", 3) for i in range(600)]]
        for _ in range(20):
            at, events = 0.0, []
            for _ in range(500):
                at += rng.expovariate(2)
                events.append((at, rng.choice(list(EVENTS)), rng.choice((1, 2, 3))))
            runs.append(events)
        for number, events in enumerate(runs):
            with self.subTest(run=number):
                self.start(rng)
                for event in events:
                    self.feel(event)
                    state = self.mood._states[self.shown]
                    pleasure, activity = state.x, state.activity()
                    self.assertTrue(-DOWN < pleasure < UP and abs(activity) < .7, (pleasure, activity))
                self.now += 6 * 3600
                self.assertEqual(self.mood.word(), "normal")

    def test_every_word_is_reached_and_each_change_is_told_once_without_what_happened(self):
        for word, group, events in (("low", "task", [(0, "failed"), (5, "failed")]), ("down", "task", [(0, "failed")]),
                                    ("pleased", "touch", [(0, "gift")]), ("happy", "talk", [(0, "praise"), (3, "pat"), (5, "play")]),
                                    ("lively", "touch", [(0, "drag")] * 5), ("lazy", "talk", [(0, "confide")] * 5)):
            with self.subTest(word=word):
                self.start()
                self.feel(*events)
                self.assertEqual((self.mood.word(), self.mood.word()), (word, word))
                self.assertEqual((self.changes[-1]["after"], self.changes[-1]["group"]), (word, group))
                self.assertEqual(set(self.changes[-1]), {"before", "after", "group", "x", "y"})
                told = len(self.changes)
                self.now += 6 * 3600
                self.assertEqual(self.mood.word(), "normal")
                self.assertEqual([(c["before"], c["after"], c["group"]) for c in self.changes[told:]], [(word, "normal", None)])

    def test_one_thing_told_twice_counts_once(self):
        for _ in range(3):
            self.mood.felt("failed", key="job-1")
        self.assertEqual(self.mood.word(), "down")
        self.mood.felt("failed", key="job-2")
        self.assertEqual(self.mood.word(), "low")

    def test_nothing_reaches_her_while_hidden_and_each_character_keeps_her_own(self):
        self.shown = None
        self.feel((0, "failed"), (1, "failed"))
        self.assertEqual((self.mood.word(), self.changes), ("normal", []))
        self.shown = "aster"
        self.assertEqual(self.mood.word(), "normal")
        self.feel((2, "failed"), (3, "failed"))
        self.shown = "birch"
        self.assertEqual(self.mood.word(), "normal")
        self.mood.felt("gift")
        self.shown = "aster"
        self.assertEqual(self.mood.word(), "low")
        self.mood.reset("aster")
        self.assertEqual(self.mood.word(), "normal")
        self.shown = "birch"
        self.assertEqual(self.mood.word(), "pleased")

    def test_a_reset_or_another_character_leaves_nothing_of_the_mood_before(self):
        self.feel((0, "gift"), (0, "gift"), (0, "pat"))
        self.assertIn(self.mood.word(), ("pleased", "happy"))
        self.assertFalse(self.mood.felt("pat"))
        self.mood.reset("aster")
        self.assertTrue(self.mood.felt("pat"), "the pat before it is forgotten")
        self.assertFalse(self.mood.felt("gift", character="birch"), "she left the stage meanwhile")
        self.feel((0, "gift"), (0, "gift"))
        self.shown = None
        self.assertNotEqual(self.mood.word(), "normal")
        self.mood.take_temper("birch", Temper())
        self.assertEqual(self.mood.word(), "normal")

    def test_a_model_hears_how_she_feels_and_for_half_an_hour_what_brought_it_about(self):
        self.assertEqual(self.mood.feeling(), ("normal", ""))
        self.feel((0, "failed"))
        self.assertEqual(self.mood.feeling(), ("down", "You feel a little low right now. " + WHY_ASKED.format("a task just failed")))
        self.feel(*[(1, "failed")] * 3, (1, "pinch_annoyed"), (1, "pat"))
        self.assertEqual(self.mood.feeling()[1], "You feel low right now. " + WHY_ASKED.format("a task just failed"), "a pat is no reason to be low")
        self.assertEqual(self.mood.why(), "failed")
        self.start()
        self.feel(*[(0, "gift")] * 3)
        self.assertEqual(self.mood.why(), "gift")
        self.now += FRESH + 1
        word, told = self.mood.feeling()
        self.assertEqual((word in ("pleased", "happy"), told, self.mood.why()), (True, FEELS[word] + ".", None))
        self.shown = None
        self.assertEqual(self.mood.feeling()[1], "")
        self.start()
        self.feel((0, "gift"), *[(1, "insult")] * 3)
        self.assertEqual((self.mood.word(), self.mood.why()), ("down", None))
        self.feel(*[(2, "praise")] * 6)
        self.assertIn(self.mood.word(), ("pleased", "happy"))
        self.assertIsNone(self.mood.why(), "the words brought it back, not the gift")
        for kind in EVENTS:
            with self.subTest(kind=kind):
                self.start()
                self.feel(*[(0, kind)] * 4)
                word, told = self.mood.feeling()
                self.assertEqual(told, "" if word == "normal" else FEELS[word] + "." + (" " + WHY_ASKED.format(WHY[kind]) if kind in WHY else ""))
                if EVENTS[kind][2] == "talk" or word in ("low", "down"):
                    self.assertNotIn("the user", told)
                self.mood.reset()
                self.assertEqual(self.mood.feeling(), ("normal", ""))

    def test_her_nature_scales_what_happens_and_says_how_much_of_it_shows(self):
        failures, kindness = [(0, "failed"), (5, "failed")], [(0, "praise"), (3, "pat"), (5, "play")]
        for temper, events, word in (({"hurt": .75}, failures, "down"), ({"joy": .75}, kindness, "pleased"),
                                     ({"energy": .15}, [], "lively"), ({"energy": -.15}, [], "lazy"),
                                     ({"outward": .8}, failures, "low"), ({"outward": .79}, failures, "down"),
                                     ({"outward": .79}, failures[:1], "down"), ({"outward": .79}, kindness, "pleased"),
                                     ({"outward": .79}, [(0, "gift")], "pleased"),
                                     ({"outward": 1.2}, kindness, "happy"), ({"outward": 1.21}, kindness, "delighted")):
            with self.subTest(temper=temper, word=word):
                self.start()
                self.mood.take_temper("aster", Temper(**temper))
                self.feel(*events)
                self.assertEqual(self.mood.word(), word)
                self.assertEqual(self.changes[-1]["after"] if self.changes else "normal", word)
        self.assertEqual(self.mood.feeling()[1], "You feel very happy right now. " + WHY_ASKED.format("the user just patted your head"))
        slow, fast = [], []
        for recover, took in ((.5, slow), (1.5, fast)):
            self.start()
            self.mood.take_temper("aster", Temper(recover=recover))
            self.feel(*failures)
            took.append(self.sad_for())
        self.assertAlmostEqual(slow[0], fast[0] * 3, delta=10)

    def test_another_nature_takes_hold_at_once_and_leaves_her_mood_and_the_others_alone(self):
        self.feel((0, "praise"), (3, "pat"), (5, "play"))
        self.shown = "birch"
        self.mood.felt("gift")
        self.shown = "aster"
        before, told = self.mood._states["aster"].x, len(self.changes)
        self.mood.take_temper("aster", Temper(outward=1.3, joy=.5))
        self.assertEqual((self.mood.word(), self.mood._states["aster"].x, len(self.changes)), ("delighted", before, told))
        self.shown = "birch"
        self.assertEqual(self.mood.word(), "pleased")
        self.shown = "aster"
        self.mood.take_temper("aster", Temper())
        self.assertEqual(self.mood.word(), "happy")

    def test_whatever_the_user_sets_she_stays_in_bounds_comes_back_and_has_every_word_that_shows(self):
        rng = random.Random(3)
        for energy, joy, hurt, recover, outward in itertools.product((-.3, .3), *[(.5, 1.5)] * 4):
            with self.subTest(energy=energy, joy=joy, hurt=hurt, recover=recover, outward=outward):
                self.start(rng)
                temper, words, at = Temper(joy, hurt, recover, energy, outward), set(), 0.0
                self.mood.take_temper("aster", temper)
                for kinds in (list(EVENTS), ["praise", "play", "gift", "pat"], ["insult", "failed", "complaint"]) * 2:
                    for _ in range(150):
                        at += rng.expovariate(1)
                        self.feel((at, rng.choice(kinds), rng.choice((1, 2, 3))))
                        state = self.mood._states["aster"]
                        self.assertTrue(-DOWN < state.x < UP)
                        self.assertTrue(LOWEST - WAVE <= state.activity() - energy <= HIGHEST + WAVE)
                        words.add(self.mood.word())
                    self.now += 24 * 3600
                    at = self.now / 60
                    rest = self.mood.word()
                    self.assertEqual((self.mood._states["aster"].pleasure, rest), ("normal", "lively" if energy > 0 else "lazy"))
                self.assertLessEqual({"down", "pleased"} if outward < 1 else {"low", "down", "pleased", "delighted"}, words)

    def test_switched_off_nothing_moves_her_or_is_told_and_on_again_she_starts_from_usual(self):
        self.mood.take_temper("aster", Temper(energy=.3))
        self.feel((0, "gift"), (1, "praise"), (2, "pat"))
        self.assertEqual(self.mood.word(), "happy")
        told = len(self.changes)
        self.mood.switch(False)
        self.feel((3, "failed"), (4, "failed"), (5, "praise", 3))
        self.assertEqual((self.mood.word(), self.mood.feeling()), ("normal", ("normal", "")))
        self.assertTrue(self.mood.felt("pat"), "her face still answers a touch")
        self.assertFalse(self.mood.felt("pat"), "told of twice")
        self.assertEqual(len(self.changes), told)
        self.mood.take_temper("aster", Temper())
        self.mood.switch(True)
        self.assertEqual(self.mood.word(), "normal")
        self.feel((6, "praise", 2))
        self.assertEqual([(c["before"], c["after"]) for c in self.changes[told:]], [("normal", "pleased")])

    def test_a_clock_set_back_does_not_make_it_grow(self):
        self.feel((600, "failed"), (0, "drag"))
        self.assertLess(abs(self.mood._states[self.shown].x), .11)


class MoodSourcesTest(test_server.FeedServerCase):
    request = support.request

    def setUp(self):
        super().setUp()
        self.server.behavior = Behavior(lambda *_: None, self.server._decision, routine=Routine(), mood=self.server.mood)

    def habits(self):
        """How many of each kind reached her."""
        return {kind: round(count) for state in self.server.mood._states.values() for kind, count in state.habits.items()}

    def tap(self, region):
        self.request("POST", "/interaction/tap", {"character_id": "aster", "region": region})

    def record(self, kind, **more):
        self.assertEqual(self.request("POST", "/interaction/record", {"kind": kind, **more})[0], 204)

    def test_a_touch_counts_once_whoever_tells_of_it_and_none_while_she_is_hidden(self):
        self.server.set_avatar(False, "user")
        self.record("pat")
        self.tap("head")
        self.assertEqual(self.habits(), {})
        self.server.set_avatar(True, "user")
        self.record("pat")
        self.tap("head")
        self.record("pinch")
        self.tap("cheek_l")
        self.tap("arm")
        self.record("drag")
        self.record("splash")
        self.record("spraying", seconds=5)  # tells of the splash before it, not of one more
        self.assertEqual(self.habits(), {"pat": 1, "pinch": 1, "chat": 1, "drag": 1, "splash": 1})

    def looks(self):
        """What her face and the bubble over her head show at once, taken."""
        faces = [item["data"]["face"] for item in self.server.feed.since(self.seen) if item["event"] == "mood"]
        looks = [event["emotion"] for event in list(self.server.registry.intents) if event.get("event") == "clause_intent"]
        self.seen, self.server.registry.intents = self.server.feed.seq, type(self.server.registry.intents)()
        return looks, faces

    def test_a_touch_puts_what_her_nature_names_on_her_face_and_over_her_head(self):
        self.seen = self.server.feed.seq
        self.record("pat")
        self.assertEqual(self.looks(), ([], []), "nothing is named")
        self.server.mood.reset()
        self.server.mood.take_temper("aster", Temper(reactions={"pat": "sulky", "pinch": None}))
        self.server.clock = lambda: time.time() + 60
        self.record("pat")
        self.tap("head")
        self.record("pinch")
        self.assertEqual(self.looks(), (["sulky"], ["sulky"]))
        self.server.clock = lambda: time.time() + 120
        self.tap("hair")
        self.assertEqual(self.looks(), (["sulky"], ["sulky"]))
        self.server.clock = lambda: time.time() + 180
        with unittest.mock.patch.object(self.server, "talks", lambda: True):
            self.record("pat")
        self.assertEqual(self.looks(), ([], ["sulky"]), "her words have her face")

    def test_water_surprises_her_and_too_much_of_it_puts_her_out(self):
        self.seen = self.server.feed.seq
        for _ in range(4):
            self.record("splash")
        self.assertEqual((self.looks(), self.server.mood.word()), ((["surprised"] * 4, ["surprised"] * 4), "pleased"))
        self.record("spraying", seconds=40)
        self.assertEqual(self.looks(), ([], []))
        for seconds in (50, 45, 50):
            self.record("spraying", seconds=seconds)
        self.record("splash", seconds=52)
        self.assertEqual((self.looks(), self.server.mood.word()), ((["sulky"], ["sulky"]), "down"), "put out once, and more water is no more fun")
        self.assertIsNone(self.server.mood.why())
        self.server.mood.reset()
        self.server.mood.take_temper("aster", Temper(reactions={"splash": "happy"}))
        self.record("splash")
        self.assertEqual(self.looks(), (["happy"], ["happy"]), "her nature names another")

    def test_late_water_reaches_nothing_once_its_plug_in_is_off_or_she_is_hidden(self):
        self.seen = self.server.feed.seq
        self.record("splash"); self.looks()
        with unittest.mock.patch.object(self.server.desk, "count", side_effect=AssertionError("counted")):
            with unittest.mock.patch.dict(plugins.resolved, water_play=False):
                self.record("splash")
                self.record("spraying", seconds=60)
            self.server.set_avatar(False, "user")
            self.record("splash")
        self.assertEqual((self.looks(), self.habits()), (([], []), {"splash": 1}))

    def test_a_gift_and_a_return_count_and_a_clear_of_her_memory_takes_her_back_to_usual(self):
        for path in ("/memory?scope=facts", "/memory?scope=character_facts&character=aster"):
            with self.subTest(path=path):
                self.assertEqual(self.request("POST", "/interaction/gift", {"character_id": "aster"})[0], 202)
                for _ in range(2):
                    self.server.user_event({"name": "user.return", "ts": 1.0, "revision": 1, "data": {"absence_id": path, "away_s": 700}})
                self.assertEqual(self.habits(), {"gift": 1, "back": 1})
                self.assertEqual(self.request("DELETE", path)[0], 200)
                self.assertEqual((self.server.mood.word(), self.habits()), ("normal", {}))

    def hook(self, name, session="native-1", **body):
        # Windows' clock stands for 15 ms: no two turns may begin at one time.
        before = time.time()
        while time.time() == before:
            time.sleep(0.001)
        self.assertEqual(self.request("POST", "/hook/claude", {"hook_event_name": name, "session_id": session, "cwd": "/repo", **body},
                                      support.HOOK)[0], 200)

    def ended(self):
        """The reactions due, taken."""
        now = self.server.behavior.clock()
        return [mood for mood, _ in iter(lambda: self.server.behavior.reaction(now), None)]

    def own(self):
        """A session of hers whose turn began, as its hooks tell."""
        own = SimpleNamespace(target="claude", native_id="native-1", session_id="own:1")
        self.server.sessions = SimpleNamespace(sessions={"own:1": own}, native_ids=lambda: {"native-1": own}, own_id=lambda sid: "own:1",
                                               of_job=lambda job_id: own, close=lambda timeout: None)
        self.hook("UserPromptSubmit", prompt="跑测试")

    def failed(self, detail=None):
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "出错了", "project": "/repo",
                              "session_id": "own:1", "detail": detail, "origin": None})

    def job(self, state, engine="claude", **result):
        store = SimpleNamespace(get=lambda *_, **__: {"job_id": "j", "state": state, "payload": {"engine": engine, "folder": "/repo"},
                                                      "result": result})
        runner = JobRunner.__new__(JobRunner)
        runner.server, runner.controller = self.server, SimpleNamespace(jobs=SimpleNamespace(store=store))
        runner.interactions = SimpleNamespace(retire_questions=lambda job_id: None)
        with unittest.mock.patch("character_agent.job_runner.changed"):
            runner._job_event({"event_id": "e-" + state, "job_id": "j", "state": state})

    def test_one_end_told_by_a_hook_an_announcement_and_a_job_counts_once(self):
        self.own()
        self.hook("StopFailure", error="unknown")
        self.failed()
        self.job("failed", reply="出错了")
        self.assertEqual((self.ended(), self.habits()), (["sad"], {"failed": 1}))
        self.hook("UserPromptSubmit", prompt="再来")
        self.hook("Stop")
        self.job("succeeded", reply="好了")
        self.assertEqual((self.ended(), self.habits()), (["happy"], {"failed": 1, "done": 1}))

    def test_a_service_that_did_not_take_the_work_and_a_stopped_job_are_no_failure(self):
        self.own()
        self.hook("StopFailure", error="rate_limit")
        self.assertEqual((self.ended(), self.habits()), (["sad"], {}))
        self.hook("UserPromptSubmit", prompt="再来")
        self.failed("API Error: Unable to connect to API (ConnectionRefused)")
        self.job("cancelled", reason="user_cancelled")
        self.job("interrupted", reason="process_restarted")
        self.assertEqual((self.ended(), self.habits()), (["sad"], {}))
        self.hook("UserPromptSubmit", prompt="再来")
        self.job("failed", engine=None, error="run_timeout")
        self.assertEqual((self.ended(), self.habits()), (["sad"], {}))

    def logged(self, ago, error):
        """A turn of a session of the user's own that failed `ago` seconds back, as its log tells."""
        at = datetime.fromtimestamp(time.time() - ago, timezone.utc).isoformat()
        log = ClaudeLog()
        for record in ({"type": "user", "message": {"content": "跑测试"}},
                       {"type": "assistant", "isApiErrorMessage": True, "error": error,
                        "message": {"id": "m", "stop_reason": "stop_sequence", "content": [{"type": "text", "text": "API Error"}]}}):
            for payload in log.payloads({"sessionId": "mine", "cwd": "/repo", "timestamp": at, **record}):
                self.server.observe_agent_event(normalize_claude(payload), payload, logged=True)

    def test_a_logged_session_that_a_service_did_not_serve_is_no_failure(self):
        for ago, error in ((9, "rate_limit"), (8, "server_error"), (7, "authentication_failed"), (6, "billing_error")):
            with self.subTest(error=error):
                self.logged(ago, error)
                self.assertEqual((self.ended(), self.habits()), (["sad"], {}))
        self.logged(5, "invalid_request")
        self.assertEqual((self.ended(), self.habits()), (["sad"], {"failed": 1}))


def wrote(text, item_id="said"):
    return {"type": "text_delta", "text": text, "item_id": item_id, "kind": "assistant_text", "phase": "final", "status": "delta"}


class MoodTalkTest(IntegrationFixture):
    """What the user says to her reaches her mood, and her mood what she is asked."""

    def habits(self):
        return MoodSourcesTest.habits(self)

    def replies(self, *chunks):
        def script(session, prompt, options):
            for chunk in chunks:
                yield wrote(chunk)
            yield {"type": "result", "success": True, "text": "".join(chunks)}
        self.script = script

    def told(self):
        """What mood.changed told."""
        return [row[0] for row in self.server.trace.db.execute("SELECT kind FROM trace_events WHERE kind = 'mood.changed'")]

    def settled(self):
        support.until(self, lambda: not self.server._live_lines, support.HANG)

    def test_what_she_marks_counts_once_and_stays_out_of_what_is_shown_and_of_what_a_model_reads_again(self):
        for chunks, kind in ((("[intent:greet][fe", "lt:praise|2]谢谢", "。"), "praise"), (("[intent:greet]在。",), "chat"),
                             (("[felt:夸奖|2]谢谢。[felt:praise|2]",), "chat"), (("[felt:praise|1][felt:insult|3]谢谢。",), "praise")):
            with self.subTest(chunks=chunks):
                self.server.mood.reset()
                self.replies(*chunks)
                body, events = self.line("你真好")
                self.settled()
                self.assertEqual(self.habits(), {kind: 1})
                self.assertIn("".join(event["text_delta"] for event in events), ("谢谢。", "在。"))
                kept = str((history_rows(self.server.history), self.server.window(), self.controller.store.items(body["run_id"])))
                self.assertIn("[intent:greet]" if "greet" in chunks[0] else "谢谢", kept)
                self.assertNotIn("felt", kept)

    def test_words_she_wrote_herself_and_a_line_of_her_own_are_no_praise(self):
        self.replies("[intent:greet][felt:praise|3]好呀。")
        self.line("你真棒", surface="thought_offer", shown="夸夸我？")
        self.settled()
        self.server.say(Message("你真棒", remember=False, plugin="alice.praise.run"))
        self.settled()
        self.server.say(Message("你真棒", question="asked"))
        self.settled()
        self.assertEqual(self.habits(), {"chat": 3})
        self.assertTrue(self.server.claim_line("own", "（主动搭话）"))
        self.settled()
        self.assertEqual(self.habits(), {"chat": 3})
        said = [item["data"]["text_delta"] for item in self.server.feed.since(0) if item["event"] == "line"]
        self.assertNotIn("felt", str((said, history_rows(self.server.history))))

    def test_a_message_and_one_said_while_she_works_on_it_count_once_each(self):
        begun, gate, first, work = threading.Event(), threading.Event(), [], []

        def script(session, prompt, options):
            if not prompt.endswith("笨蛋，整理资料"):
                yield wrote("[felt:praise|1]谢谢。")
                yield {"type": "result", "success": True, "text": "[felt:praise|1]谢谢。"}
                return
            yield from first
            begun.set()
            gate.wait(support.HANG)
            for name in work:
                yield from session.use(options, name, {})
            yield wrote("[felt:insult|1]整理好了。")
            yield {"type": "result", "success": True, "text": "[felt:insult|1]整理好了。"}
        self.script = script
        self.addCleanup(gate.set)
        # what she writes after a step may answer the words that reached her meanwhile, which the side reply counts
        for case, first, work, habits in (("her first words", [], [], {"insult": 1, "praise": 1}),
                                          ("after other words", [wrote("我看看。", "work")], [], {"chat": 1, "praise": 1}),
                                          ("after a tool", [], ["knowledge_search"], {"chat": 1, "praise": 1})):
            with self.subTest(case), unittest.mock.patch("daemon.rituals_glue.WORDS_OVER", .05):
                self.server.mood.reset()
                begun.clear(), gate.clear()
                self.server.say(Message("笨蛋，整理资料"))
                self.assertTrue(begun.wait(support.HANG))
                self.assertTrue(self.server.say(Message("你真好"))[1]["side"])
                support.until(self, lambda: self.habits().get("praise") and len(self.server._live_lines) == 1, support.HANG)
                gate.set()
                self.settled()
                self.assertEqual(self.habits(), habits)

    def test_a_message_counts_once_her_model_had_it_also_when_the_reply_is_cut(self):
        begun, words = threading.Event(), []

        def script(session, prompt, options):
            for word in words:
                yield wrote(word)
            begun.set()
            support.until(self, options["cancelled"], support.HANG)
            yield {"type": "result", "success": False, "subtype": "cancelled"}
        self.script = script
        for words, habits in (([], {}), (["[intent:greet]"], {"chat": 1}), (["[felt:insult|2]", "哼。"], {"chat": 1, "insult": 1})):
            with self.subTest(words=words):
                begun.clear()
                self.server.say(Message("笨蛋"))
                self.assertTrue(begun.wait(support.HANG))
                if words:
                    support.until(self, lambda: self.server._user_line.spoken, support.HANG)
                self.server.cancel_turn("client_cancel")
                self.settled()
                self.assertEqual(self.habits(), habits)

    def test_a_message_her_model_never_answered_leaves_her_as_she_was(self):
        def script(session, prompt, options):
            yield {"type": "result", "success": False, "subtype": "error"}
        self.script = script
        self.server.say(Message("在吗"))
        self.settled()
        self.assertEqual(self.habits(), {})

    def test_a_chat_that_leaves_no_trace_moves_her_and_is_not_told_of(self):
        self.replies("[felt:praise|1]谢谢。")
        self.assertEqual(self.server.say(Message("你真好", remember=False))[0], 202)
        self.settled()
        self.server.trace.flush()
        self.assertEqual((self.server.mood.word(), self.told(), history_rows(self.server.history)), ("pleased", [], []))
        self.server.mood.reset()
        self.server.mood.word()
        self.line("你真好")
        self.settled()
        self.server.trace.flush()
        self.assertIn("mood.changed", self.told())

    def asked(self, **said):
        """(the prompt, the system prompt) of the next message."""
        self.line("在吗", **said)
        self.settled()
        call = next(session for session in reversed(self.sessions) if session.calls).calls[-1]
        return call["prompt"], call["system_prompt"]

    def test_she_is_told_of_a_mood_that_is_not_her_usual_one_and_only_a_reply_to_the_user_asks_what_their_words_did(self):
        with unittest.mock.patch.object(self.server.mood, "feeling", lambda above=(): ("normal", "")):
            calm, system = self.asked()
        self.assertNotIn("You feel", calm)
        self.assertEqual((system.count(FELT_RULE), system.count(MOOD_RULE.format(user=self.server.user_title()))), (1, 1))
        self.server.mood.felt("failed")
        self.server.mood.felt("failed")
        low, after = self.asked()
        self.assertEqual(after, system, "her mood must not end the session")
        self.assertEqual(low.count("You feel low right now. " + WHY_ASKED.format("a task just failed") + "\n"), 1)
        self.replies("[intent:greet]好久没动了。")
        self.assertTrue(self.server.claim_line("own", "（主动搭话）"))
        self.settled()
        own = self.sessions[-1].calls[-1]
        self.assertIn("You feel low right now", own["prompt"])
        self.assertNotIn("[felt:", own["prompt"] + own["system_prompt"])

    def test_switched_off_no_prompt_tells_of_a_mood_or_asks_what_the_words_did(self):
        rule = MOOD_RULE.format(user=self.server.user_title())
        self.server.mood.felt("failed")
        prompt, system = self.asked()
        self.assertEqual(("You feel" in prompt, FELT_RULE in system, rule in system), (True, True, True))
        self.server.mood.switch(False)
        prompt, system = self.asked()
        self.assertEqual(("You feel" in prompt, FELT_RULE in system, rule in system), (False, False, False))


if __name__ == "__main__":
    unittest.main()
