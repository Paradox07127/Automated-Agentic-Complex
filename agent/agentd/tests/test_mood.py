"""Her mood: how far events move it, how it returns to usual, and what of the user's touches and of the ends of work reaches it."""
from datetime import datetime, timezone
import random
import time
from types import SimpleNamespace
import unittest
import unittest.mock

import support
import test_server
from character.behavior import Behavior  # noqa: E402
from character.mood import DOWN, EVENTS, UP, Mood  # noqa: E402
from character.routine import Routine  # noqa: E402
from character_agent.job_runner import JobRunner  # noqa: E402
from sessions.claude_log import ClaudeLog  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402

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

    def test_one_failure_is_down_for_three_quarters_of_an_hour_and_a_second_within_minutes_is_low(self):
        self.feel((0, "failed"))
        self.assertEqual(self.mood.word(), "down")
        self.assertAlmostEqual(self.sad_for(), 48, delta=2)
        self.assertEqual(self.mood.word(), "normal")
        self.start()
        self.feel((0, "failed"), (5, "failed"))
        self.assertEqual(self.mood.word(), "low")
        self.start()
        self.feel((0, "insult", 3))
        self.assertEqual(self.mood.word(), "down", "one event alone reaches no strong word")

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

    def record(self, kind):
        self.assertEqual(self.request("POST", "/interaction/record", {"kind": kind})[0], 204)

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
        self.assertEqual(self.habits(), {"pat": 1, "pinch": 1, "chat": 1, "drag": 1})

    def test_a_gift_and_a_return_count_and_a_clear_of_the_chat_or_her_memory_takes_her_back_to_usual(self):
        for path in ("/memory?scope=history", "/memory?scope=facts", "/memory?scope=character_facts&character=aster"):
            with self.subTest(path=path):
                self.assertEqual(self.request("POST", "/interaction/gift", {"character_id": "aster"})[0], 202)
                for _ in range(2):
                    self.server.user_event({"name": "user.return", "ts": 1.0, "revision": 1, "data": {"absence_id": path, "away_s": 700}})
                self.assertEqual(self.habits(), {"gift": 1, "back": 1})
                self.assertEqual(self.request("DELETE", path)[0], 200)
                self.assertEqual((self.server.mood.word(), self.habits()), ("normal", {}))

    def hook(self, name, session="native-1", **body):
        self.assertEqual(self.request("POST", "/hook/claude", {"hook_event_name": name, "session_id": session, "cwd": "/repo", **body},
                                      support.HOOK)[0], 200)

    def ended(self):
        """The reactions due, taken."""
        now = self.server.behavior.clock()
        return [mood for mood in iter(lambda: self.server.behavior.reaction(now), None)]

    def own(self):
        """A session of hers whose turn began, as its hooks tell."""
        own = SimpleNamespace(target="claude", native_id="native-1", session_id="own:1")
        self.server.sessions = SimpleNamespace(sessions={"own:1": own}, native_ids=lambda: {"native-1": own}, own_id=lambda sid: "own:1",
                                               of_job=lambda job_id: own, close=lambda timeout: None)
        self.hook("UserPromptSubmit", prompt="跑测试")

    def failed(self, detail=None):
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "出错了", "project": "/repo",
                              "session_id": "own:1", "detail": detail, "origin": None})

    def job(self, state, **result):
        store = SimpleNamespace(get=lambda *_, **__: {"job_id": "j", "state": state, "payload": {"engine": "claude", "folder": "/repo"},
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


if __name__ == "__main__":
    unittest.main()
