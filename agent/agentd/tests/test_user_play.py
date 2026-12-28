"""The user's own play holds her body until it ends or its renderer is gone; no line of hers starts and no announcement plays
during a dance."""
import threading
import unittest
import unittest.mock

import support

from character.interactions import PRESETS  # noqa: E402
from daemon.line import Line  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from support import FakeMouth, FakeRelay  # noqa: E402
from test_server import FeedServerCase  # noqa: E402
from test_spatial import BODY, PACK, SpatialCase  # noqa: E402

USER_ENDED = {"behavior_id": None, "origin": "user", "phase": "ended", "resting": True, "busy": False, "clip": "wave"}
DANCE = "round_dance"
CAPS = {"perform": True}


def user_state(dances):
    return {**BODY, "holder": "user", "user_dances": dances, "blocks": ["user_plays"]}


def start_play(sp, clip, dance=True):
    """The shell asks for the user's play and the renderer starts its clip."""
    sp.user_play(True)
    sp.motion_state({**USER_ENDED, "phase": "started", "resting": False, "busy": True, "clip": clip})
    sp.body_report(user_state(dance))


def end_play(sp, clip):
    sp.motion_state({**USER_ENDED, "clip": clip})
    sp.body_report(BODY)


class UserPlayTest(SpatialCase):
    def setUp(self):
        super().setUp()
        self.wear(MotionChooser(PACK))

    def performs(self):
        """What her chooser sends within two seconds."""
        self.sent.clear()
        self.run_clock(2)
        return self.sent

    def test_a_play_ends_with_the_renderer_that_played_it(self):
        for told in (True, False):  # the shell's word of its lost link
            with self.subTest(told=told):
                self.setUp()
                start_play(self.spatial, DANCE)
                self.assertEqual((self.spatial.dancing(), self.performs()), (True, []))
                if told:
                    self.spatial.user_play(False)
                    self.spatial.body_report(None)
                    self.assertFalse(self.spatial.dancing())
                self.connect("aster", CAPS)
                self.assertFalse(self.spatial.dancing())
                self.assertTrue(self.performs())

    def test_she_dances_as_long_as_the_renderer_says_so(self):
        start_play(self.spatial, "wave", dance=False)
        self.assertFalse(self.spatial.dancing())
        start_play(self.spatial, DANCE)
        self.spatial.user_play(True)  # another play, asked for while she still dances
        self.assertTrue(self.spatial.dancing())
        self.spatial.body_report(user_state(False))
        self.assertFalse(self.spatial.dancing())

    def test_a_live_follow_keeps_her_own_motions_off_whoever_held_her_body_as_it_began(self):
        for holder in ("agent", "walk"):
            with self.subTest(holder):
                self.setUp()
                self.assertTrue(self.performs())
                self.spatial.body_report({**BODY, "holder": holder, "user_dances": True})
                self.assertEqual((self.spatial.body_taken(), self.performs()), (True, []))
                self.spatial.body_report({**BODY, "holder": "agent"})
                self.assertTrue(self.performs())

    def test_an_agentd_started_anew_during_a_dance_knows_of_it(self):
        self.spatial.set_capabilities("aster", CAPS)
        self.spatial.body_report(user_state(True))
        self.assertTrue(self.spatial.dancing())

    def test_her_body_is_the_user_s_from_the_asking_until_the_play_ends_or_fails(self):
        self.spatial.user_play(True)
        for holder in ("walk", None):  # the walk the play waits for still ends
            self.spatial.body_report({**BODY, "holder": holder})
            self.assertTrue(self.spatial.body_taken())
        self.spatial.user_play(False)  # refused: it never started
        self.assertFalse(self.spatial.body_taken())
        self.spatial.user_play(True)
        self.spatial.body_report({**BODY, "holder": "user"})
        self.spatial.body_report(BODY)
        self.assertFalse(self.spatial.body_taken())


class DanceLineTest(FeedServerCase):
    request = support.request

    def say(self, text):
        return self.request("POST", "/say", {"text": text, "source": "text"})

    def setUp(self):
        super().setUp()
        self.server.speech = FakeRelay()
        self.server.mouth = FakeMouth(["嗯。"])

    def test_no_line_of_her_own_starts_during_a_dance(self):
        start_play(self.server.spatial, DANCE)
        self.assertFalse(self.server.claim_line("p-1", "（主动搭话）"))
        self.assertIs(self.server.start_line("p-2", "（主动搭话）"), False)
        self.assertEqual(self.server._live_lines, set())
        end_play(self.server.spatial, DANCE)
        self.assertTrue(self.server.claim_line("p-3", "（主动搭话）"))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))

    def test_a_result_during_a_dance_is_not_said_after_it_and_one_during_live_is(self):
        self.server.gate.set_interaction(True, PRESETS["balanced"])
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)

        def result():
            self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "任务完成了",
                                  "project": "/repo", "session_id": None, "detail": None})
        start_play(self.server.spatial, DANCE)
        result()
        self.server._announce_due()
        end_play(self.server.spatial, DANCE)
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])
        self.server.live = unittest.mock.Mock(active=lambda: True)
        self.assertEqual(self.server.tap(self.server.character), (200, {"kind": None}))
        result()
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])
        self.server.live = unittest.mock.Mock(active=lambda: False)
        self.server._announce_due()
        self.assertEqual(len(self.server.speech.calls), 1)

    def spoken(self):
        return [text for call, _, text in self.server.speech.calls if call == "speak"]

    def answered(self, text):
        line = self.start_line(text)["line_id"]
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        return self.server.history.conversations.turn(self.server.history.conversations.active, line)["reply"]

    def test_what_the_user_writes_during_a_dance_is_answered_in_text_only(self):
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)
        start_play(self.server.spatial, DANCE)
        self.assertEqual((self.answered("你好"), self.spoken()), ("嗯。", []))
        end_play(self.server.spatial, DANCE)
        self.assertEqual((self.answered("你好"), self.spoken()), ("嗯。", ["嗯。"]))

    def test_an_answer_to_words_sent_during_a_dance_stays_text_when_it_comes_after_it(self):
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)
        first = threading.Event()
        self.addCleanup(first.set)

        def words():
            first.wait(support.HANG)
            yield "嗯。"
        self.server.mouth.stream = lambda *_, **__: words()
        start_play(self.server.spatial, DANCE)
        accepted = self.start_line("你好")
        end_play(self.server.spatial, DANCE)
        first.set()
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(self.spoken(), [])
        events = [i["data"] for i in self.server.feed.since(0) if i["event"] in ("turn_accepted", "line")]
        self.assertGreater(len(events), 1)
        self.assertEqual({e.get("quiet") for e in (accepted, *events)}, {True})

    def test_a_voice_about_to_start_as_a_dance_begins_does_not(self):
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)

        def dance_begins(*_):
            self.assertEqual(self.request("POST", "/behavior/body_state", user_state(True))[0], 204)
        with unittest.mock.patch.object(Line, "_heard_of", dance_begins):
            self.assertEqual((self.answered("你好"), self.spoken()), ("嗯。", []))

    def test_a_result_about_to_be_said_as_a_dance_begins_is_not_said_after_it(self):
        self.server.gate.set_interaction(True, PRESETS["balanced"])
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)

        def dance_begins(session_id):
            start_play(self.server.spatial, DANCE)
            return session_id
        self.server.sessions = unittest.mock.Mock(own_id=dance_begins)
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "任务完成了",
                              "project": "/repo", "session_id": "s1", "detail": None})
        end_play(self.server.spatial, DANCE)
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])

    def test_a_voice_that_is_no_line_of_the_chat_stops_as_a_dance_begins(self):
        self.server.speech.begin_utterance("live-1", None, None, "clause_end")
        self.assertIsNone(self.server._voiced)
        self.assertEqual(self.request("POST", "/behavior/body_state", user_state(True))[0], 204)
        self.assertIn(("cancel", "client_cancel", True), self.server.speech.calls)

    def test_her_voice_stops_as_a_dance_begins_and_the_rest_of_the_line_stays_text_after_it(self):
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)
        rest = threading.Event()
        self.addCleanup(rest.set)

        def words():
            yield "第一句说到这里。"
            yield "第"
            rest.wait(support.HANG)
            yield "二句说到这里。"
        self.server.mouth.stream = lambda *_, **__: words()
        self.start_line("你好")
        self.assertTrue(support.wait_for(self.spoken, timeout=support.HANG))
        for state in (user_state(True), BODY):
            self.assertEqual(self.request("POST", "/behavior/body_state", state)[0], 204)
        self.assertIn(("cancel", "client_cancel", True), self.server.speech.calls)
        rest.set()
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(self.spoken(), ["第一句说到这里。"])
