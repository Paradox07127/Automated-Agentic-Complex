"""The user's own play from the character page comes first: her body behaviors give way to it, nothing takes her body
while it plays, and what held before comes back once it is over (POST /behavior/user_play)."""
import unittest
import unittest.mock

import support

from character import director, routine  # noqa: E402
from observation import spatial  # noqa: E402
from test_server import EVENTS, HOOK, FakeMouth, FakeRelay, FeedServerCase  # noqa: E402
from test_spatial import T0, ServerCase, SpatialCase, local  # noqa: E402

USER_ENDED = {"behavior_id": None, "origin": "user", "phase": "ended", "resting": True, "busy": False, "clip": "wave"}
DANCE = "imported_vmd_demo"  # an imported MMD dance's clip


def start_play(sp, clip):
    """The shell asks for the user's play and the renderer starts its clip."""
    sp.user_play(True)
    sp.motion_state({**USER_ENDED, "phase": "started", "resting": False, "busy": True, "clip": clip})


def end_play(sp, clip):
    sp.motion_state({**USER_ENDED, "clip": clip})


def overlay_perform(generation):
    """An overlay clip perform on her head and hands."""
    return {"behavior_id": "b-ov-0123456789abcdef", "type": "perform", "target": None,
            "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": generation, "priority": 1, "expires_at_ms": int((T0 + 60) * 1000), "intensity": 1.0,
            "channels": ["head", "left_hand", "right_hand"], "exit": [], "trace_id": "trace-1",
            "clip": {"id": "wave"}, "layer": "overlay", "start": "now", "blend_s": 0.2}


class UserPlayTest(SpatialCase):
    def setUp(self):
        super().setUp()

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

    def test_the_renderer_ending_the_user_play_also_gives_her_body_back(self):
        self.sit()
        self.spatial.user_play(True)
        self.step(5)
        self.spatial.motion_state(USER_ENDED)
        self.step(1)
        self.assertEqual(len(self.sits()), 2)
        self.assertFalse(self.spatial._user_play)
        self.assertValid()

    def test_in_place_behaviors_keep_running(self):
        self.do("idle")
        [idle] = [m for m in self.sent if m["type"] == "idle"]
        self.spatial.user_play(True)
        self.flush()
        self.assertEqual(self.cancels(), [])
        self.assertEqual([b["behavior_id"] for b in self.spatial.running()], [idle["behavior_id"]])
        self.assertValid()

    def on_her(self):
        """In-place behaviors and an overlay perform: none holds her body."""
        return [spatial._spec(kind, None, "agent", None, 0, ("head",), (), 0.3, 20.0)
                for kind in spatial.IN_PLACE] + [overlay_perform(self.generation)]

    def test_only_a_dance_refuses_what_puts_anything_on_her(self):
        for clip, dance in (("wave", False), (DANCE, True)):
            with self.subTest(clip=clip):
                start_play(self.spatial, clip)
                self.assertEqual(self.spatial.dancing(), dance)
                s = self.spatial.observe()
                for spec in self.on_her():
                    refused = self.spatial.admit(spec, s, self.now)[1] == "user_play"
                    self.assertEqual(refused, dance, spec["type"])
                end_play(self.spatial, clip)
                self.assertFalse(self.spatial.dancing())
                for spec in self.on_her():
                    self.assertNotEqual(self.spatial.admit(spec, s, self.now)[1], "user_play", spec["type"])

    def test_a_dance_ends_what_runs_on_her(self):
        self.do("idle")
        [idle] = [m for m in self.sent if m["type"] == "idle"]
        start_play(self.spatial, DANCE)
        self.flush()
        self.assertEqual(self.cancels(), [(idle["behavior_id"], "replaced", None)])
        self.assertEqual(self.spatial.running(), [])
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


class UserPlayServerTest(ServerCase):
    def test_post_user_play_reaches_spatial(self):
        with unittest.mock.patch.object(self.server.spatial, "user_play") as user_play:
            self.assertEqual(self.request("POST", "/behavior/user_play", {"playing": True}), (204, None))
            self.assertEqual(self.request("POST", "/behavior/user_play", {"playing": False}), (204, None))
        self.assertEqual(user_play.call_args_list, [unittest.mock.call(True), unittest.mock.call(False)])

    def test_bad_bodies_are_400_and_other_tokens_401_and_reach_nothing(self):
        with unittest.mock.patch.object(self.server.spatial, "user_play") as user_play:
            for body in [{}, {"playing": 1}, {"playing": None}, {"playing": True, "extra": 1}, [True], True]:
                with self.subTest(body=body):
                    self.assertEqual(self.request("POST", "/behavior/user_play", body), (400, {"error": "invalid_payload"}))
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

    def test_a_line_of_her_own_starts_during_another_user_play(self):
        start_play(self.server.spatial, "wave")
        self.assertTrue(self.server.claim_line("p-1", "（主动搭话）"))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))

    def test_announcements_wait_during_dance_and_live_and_tap_skips_during_live(self):
        self.server.gate.set_interaction(True, "balanced")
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
