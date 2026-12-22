"""The user's own play from the character page comes first: her body behaviors give way to it, nothing takes her body
while it plays, and what held before comes back once it is over (POST /behavior/user_play)."""
import unittest
import unittest.mock

import support

from character import routine  # noqa: E402
from character.interactions import PRESETS  # noqa: E402
from observation import spatial  # noqa: E402
from test_server import EVENTS, HOOK, FakeMouth, FakeRelay, FeedServerCase  # noqa: E402
from test_spatial import BODY, ServerCase, SpatialCase, local  # noqa: E402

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
    def sits(self):
        return [m for m in self.sent if m["type"] == "sit"]

    @staticmethod
    def holding(behaviors):
        return [b["behavior_id"] for b in behaviors if spatial._holds_body(b)]

    def sit(self):
        """Her rest on a quiet desk the user left, running."""
        self.now = local(14)
        self.user_now()
        self.step(0, idle_s=0.0, absence={"id": "1-1", "since": self.now})
        self.step(routine.SLEEP_AFTER, idle_s=routine.SLEEP_AFTER)
        [sit] = self.sits()
        self.assertEqual(self.receipts(sit["behavior_id"])[-1], ("running", None))
        return sit

    def test_her_sit_gives_way_to_the_user_play_and_nothing_takes_her_body_until_it_is_over(self):
        sit = self.sit()
        self.spatial.user_play(True)
        self.flush()
        self.spatial.motion_state({**USER_ENDED, "phase": "started", "busy": True})  # the renderer plays it
        self.assertIn((sit["behavior_id"], "replaced", None), self.cancels())
        self.assertEqual(self.receipts(sit["behavior_id"])[-1], ("cancelled", None))
        for _ in range(5):
            self.step(5)
        self.assertEqual(self.holding(self.sent), [sit["behavior_id"]], "no sit, walk or hold while the user's action plays")
        self.assertEqual(self.holding(self.spatial.running()), [])
        s = self.spatial.observe()
        for spec in (self.spatial.director._posture(s, self.now), spatial._spec("short_walk", None, "tick", None, 0, ("full_body",),
                                                                        ("user_drag",), 0.3, 20.0)):
            self.assertEqual(self.spatial.admit(spec, s, self.now), (False, "user_play"))
        self.assertValid()

    def test_once_the_user_play_is_over_her_sit_comes_back_and_nothing_stays_held(self):
        sit = self.sit()
        self.spatial.user_play(True)
        self.step(5)
        self.spatial.user_play(False)
        self.step(1)
        [_, again] = self.sits()
        self.assertEqual((again["trigger"], again["replaces"]), (sit["trigger"], None))
        self.assertEqual(self.holding(self.spatial.running()), [again["behavior_id"]])
        self.assertFalse(self.spatial._user_play)
        self.assertValid()

    def test_user_play_over_existing_table_hold_keeps_its_own_stale_hold_window(self):
        self.spatial.table({"card_deal"})
        self.now += spatial.LOCAL_BUSY_MAX + 5.0
        self.spatial.user_play(True)
        self.now += 1.0
        self.assertFalse(self.spatial.release_stale_hold(spatial.LOCAL_BUSY_MAX + 6.0))
        self.assertTrue(self.spatial._user_play)
        self.now += spatial.LOCAL_BUSY_MAX
        self.assertTrue(self.spatial.release_stale_hold(spatial.LOCAL_BUSY_MAX * 2 + 6.0))
        self.assertFalse(self.spatial._user_play)

    def test_the_renderer_that_plays_it_reporting_its_capabilities_again_ends_no_user_play(self):
        for clip, again in ((DANCE, STAGE_BOX), (DANCE, CAPS), ("wave", STAGE_BOX)):
            with self.subTest(clip=clip, again=again):
                self.setUp()
                self.spatial.set_capabilities("aster", CAPS)
                start_play(self.spatial, clip)
                self.spatial.body_report({**BODY, "rev": 1, "holder": "user", "blocks": ["user_plays"]})
                self.now += 0.05
                self.spatial.set_capabilities("aster", again)
                self.assertEqual((self.spatial._user_play, self.spatial.dancing()), (True, clip == DANCE))
                self.spatial.body_report({**BODY, "rev": 2, "holder": "user", "blocks": ["user_plays"]})
                self.assertEqual((self.spatial._user_play, self.spatial.dancing()), (True, clip == DANCE))
                self.now += spatial.LOCAL_BUSY_MAX - 1.0
                self.assertFalse(self.spatial.release_stale_hold(spatial.LOCAL_BUSY_MAX - 1.0))
                end_play(self.spatial, clip)
                self.assertEqual((self.spatial._user_play, self.spatial.dancing()), (False, False))

    def test_a_capability_report_before_the_renderer_said_the_user_holds_her_ends_no_user_play(self):
        before = {**BODY, "rev": 1, "holder": None, "blocks": []}  # the body_state the shell holds when the dance starts
        self.spatial.set_capabilities("aster", CAPS)
        self.spatial.body_report(before)
        start_play(self.spatial, DANCE)
        self.now += 0.05
        self.spatial.set_capabilities("aster", STAGE_BOX)
        self.spatial.body_report(before)  # the shell sends what it holds again after the report
        self.assertTrue(self.spatial.dancing())
        self.spatial.body_report({**BODY, "rev": 2, "holder": "user", "blocks": ["user_plays"]})
        self.assertTrue(self.spatial.dancing())
        end_play(self.spatial, DANCE)
        self.assertFalse(self.spatial.dancing())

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


class UserPlayServerTest(ServerCase):
    def test_bad_bodies_are_400_and_other_tokens_401_and_reach_nothing(self):
        with unittest.mock.patch.object(self.server.spatial, "user_play") as user_play:
            for body, path in [({}, "$"), ({"playing": 1}, "playing"), ({"playing": None}, "playing"),
                               ({"playing": True, "extra": 1}, "extra"), ([True], "$"), (True, "$")]:
                with self.subTest(body=body):
                    self.assertEqual(self.request("POST", "/behavior/user_play", body),
                                     (400, {"error": "invalid_payload", "path": path}))
            for token in (None, HOOK, EVENTS):
                self.assertEqual(self.request("POST", "/behavior/user_play", {"playing": True}, token=token)[0], 401)
        user_play.assert_not_called()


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

    def test_a_tap_during_a_dance_starts_no_line_and_is_recorded_and_one_after_it_is_answered(self):
        decided = []
        self.server.gate.on_decision = lambda kind, attrs, key: decided.append(attrs) if kind == "gate.decided" else None
        start_play(self.server.spatial, DANCE)
        self.assertEqual(self.server.tap(region="head"), (200, {"kind": None}))
        self.assertEqual(self.server._live_lines, set())
        self.assertTrue(self.server.spatial.dancing())
        self.assertEqual(decided, [{"kind": "tap", "level": "P1", "speak": False, "reason": "dancing"}])
        end_play(self.server.spatial, DANCE)
        status, body = self.server.tap(region="head")
        self.assertEqual((status, body["kind"]), (202, "tap"))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))

    def test_a_drag_during_a_dance_does_not_end_it_and_the_drop_hands_her_back_to_it(self):
        sp = self.server.spatial
        start_play(sp, DANCE)
        sp.body_report({**BODY, "rev": 1, "holder": "user", "blocks": ["user_plays"]})
        sp.body_report({**BODY, "rev": 2, "holder": "drag", "blocks": ["dragging", "user_plays"]})
        self.assertTrue(sp.dancing())
        sp.body_report({**BODY, "rev": 3, "holder": "user", "blocks": ["user_plays"]})
        self.assertTrue(sp.dancing())
        self.assertEqual(self.server.tap(), (200, {"kind": None}))
        self.assertIs(self.server.start_line("p-1", "（主动搭话）"), False)
        sp.body_report({**BODY, "rev": 4, "holder": "drag", "blocks": ["dragging"]})
        sp.body_report({**BODY, "rev": 5, "holder": None, "blocks": []})  # the dance ended under the drag
        self.assertFalse(sp.dancing())

    def test_a_tap_and_a_drag_after_the_dance_moved_to_the_stage_box_are_still_during_the_dance(self):
        decided = []
        self.server.gate.on_decision = lambda kind, attrs, key: decided.append(attrs) if kind == "gate.decided" else None
        sp = self.server.spatial
        sp.set_capabilities("aster", CAPS)
        start_play(sp, DANCE)
        sp.body_report({**BODY, "rev": 1, "holder": "user", "blocks": ["user_plays"]})
        sp.set_capabilities("aster", STAGE_BOX)
        self.assertEqual(self.server.tap(region="head"), (200, {"kind": None}))
        self.assertEqual(self.server._live_lines, set())
        self.assertEqual(decided, [{"kind": "tap", "level": "P1", "speak": False, "reason": "dancing"}])
        sp.body_report({**BODY, "rev": 2, "holder": "drag", "blocks": ["dragging", "user_plays"]})
        self.assertTrue(sp.dancing())
        sp.body_report({**BODY, "rev": 3, "holder": "user", "blocks": ["user_plays"]})
        self.assertTrue(sp.dancing())
        self.assertIs(self.server.start_line("p-1", "（主动搭话）"), False)
        end_play(sp, DANCE)
        status, body = self.server.tap(region="head")
        self.assertEqual((status, body["kind"]), (202, "tap"))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))


if __name__ == "__main__":
    unittest.main()
