"""The user's own play holds her body until it ends or its renderer is gone; no line of hers starts and no announcement plays
during a dance."""
import unittest
import unittest.mock

import support

from character.interactions import PRESETS  # noqa: E402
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

    def test_announcements_wait_during_dance_and_live_and_tap_skips_during_live(self):
        self.server.gate.set_interaction(True, PRESETS["balanced"])
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)
        start_play(self.server.spatial, DANCE)
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "任务完成了",
                              "project": "/repo", "session_id": None, "detail": None})
        self.assertEqual(self.server.speech.calls, [])
        self.assertTrue(self.server._announce_slots)
        end_play(self.server.spatial, DANCE)
        self.server.live = unittest.mock.Mock(active=lambda: True)
        self.assertEqual(self.server.tap(self.server.character), (200, {"kind": None}))
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])
        self.server.live = unittest.mock.Mock(active=lambda: False)
        self.server._announce_due()
        self.assertEqual(len(self.server.speech.calls), 1)
