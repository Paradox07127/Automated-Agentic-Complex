"""The user's own play ends when the renderer that played it is gone; no line of hers starts and no announcement plays
during a dance."""
import unittest
import unittest.mock

import support

from character.interactions import PRESETS  # noqa: E402
from observation import spatial  # noqa: E402
from test_server import FakeMouth, FakeRelay, FeedServerCase  # noqa: E402
from test_spatial import BODY, SpatialCase  # noqa: E402

USER_ENDED = {"behavior_id": None, "origin": "user", "phase": "ended", "resting": True, "busy": False, "clip": "wave"}
DANCE = "imported_vmd_demo"  # an imported MMD dance's clip
CAPS = {"short_walk": None, "sit": None, "climb_window_top": None}
STAGE_BOX = {**CAPS, "climb_window_top": "stage_box"}  # the renderer's report once a dance plays centred on its stage


def start_play(sp, clip):
    """The shell asks for the user's play and the renderer starts its clip."""
    sp.user_play(True)
    sp.motion_state({**USER_ENDED, "phase": "started", "resting": False, "busy": True, "clip": clip})


def end_play(sp, clip):
    sp.motion_state({**USER_ENDED, "clip": clip})


class UserPlayTest(SpatialCase):
    def test_a_restarted_renderer_s_play_ends_at_the_shell_s_word_and_without_it_once_the_hold_is_stale(self):
        for told in (True, False):
            with self.subTest(told=told):
                self.setUp()
                self.spatial.set_capabilities("aster", CAPS)
                start_play(self.spatial, DANCE)
                self.spatial.body_report({**BODY, "rev": 1, "holder": "user", "blocks": ["user_plays"]})
                self.now += 0.5
                if told:  # the shell's lost link
                    self.spatial.user_play(False)
                self.spatial.set_capabilities("aster", CAPS)
                self.spatial.body_report({**BODY, "rev": 1, "at_ms": 2, "holder": None, "blocks": []})
                self.assertEqual(self.spatial.dancing(), not told)
                self.now += spatial.LOCAL_BUSY_MAX
                self.assertEqual(self.spatial.release_stale_hold(spatial.LOCAL_BUSY_MAX * 2), not told)
                self.assertEqual((self.spatial._user_play, self.spatial.dancing()), (False, False))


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
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "dispatch_done", "headline": "任务完成了",
                              "project": "/repo", "session_id": None, "detail": None})
        self.assertEqual(self.server.speech.calls, [])
        self.assertTrue(self.server._announce_slots)
        end_play(self.server.spatial, DANCE)
        self.server.live = unittest.mock.Mock(active=lambda: True)
        self.assertEqual(self.server.tap(), (200, {"kind": None}))
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])
        self.server.live = unittest.mock.Mock(active=lambda: False)
        self.server._announce_due()
        self.assertEqual(len(self.server.speech.calls), 1)


if __name__ == "__main__":
    unittest.main()
