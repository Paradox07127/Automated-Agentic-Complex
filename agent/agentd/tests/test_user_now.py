import datetime
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation import user_now  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from traces.motion_lane import MotionLane  # noqa: E402

COUNTS = {"key_idle_s": 0, "pointer_idle_s": 0, "keys_10s": 12, "keys_60s": 60}
AWAY = int(user_now.AWAY_AFTER) + 4  # beats a second apart until away, its 3 s enter hold included


class UserNowTest(unittest.TestCase):
    def setUp(self):
        self.ts = datetime.datetime(2026, 11, 21, 12).timestamp()
        self.now = UserNow(clock=lambda: self.ts)
        self.events = []
        self.now.subscribe(self.events.append)

    def beat(self, step=0, idle_s=0, **fields):
        self.ts += step
        self.now.coarse({"ts": self.ts, "idle_s": idle_s, **fields})
        return self.now.snapshot()

    def beats(self, seconds, step=1, **fields):
        for _ in range(int(seconds / step)):
            state = self.beat(step, **fields)
        return state

    def tick(self, step):
        self.ts += step
        self.now.tick(self.ts)
        return self.now.snapshot()

    def names(self, prefix=""):
        return [e["name"] for e in self.events if e["name"].startswith(prefix)]

    def returns(self):
        return [e["data"] for e in self.events if e["name"] == "user.return"]

    def test_watching_a_meeting_or_a_fullscreen_game_without_input_is_not_away(self):
        for fields in ({"front_video": True}, {"camera_active": True}, {"mic_active": True},
                       {"fullscreen": True, "front_gpu": 0.9}):
            self.setUp()
            self.beats(10, idle_s=0, **fields)
            for second in range(300):
                state = self.beat(1, idle_s=float(second), **fields)
            self.assertEqual(state["presence"], "present", fields)
            self.assertIsNone(state["absence"], fields)
            self.beat(1, idle_s=0, **fields)
            self.assertEqual(self.returns(), [], fields)

    def test_lock_sleep_wake_unlock_is_one_absence(self):
        start = self.ts
        self.beat(idle_s=0)
        locked = self.beat(1, idle_s=1, edge="lock")
        self.assertEqual(locked["presence"], "locked")
        self.assertEqual(locked["absence"]["since"], start)
        asleep = self.beat(1, idle_s=2, edge="sleep")
        self.assertEqual((asleep["presence"], asleep["absence"]), ("asleep", locked["absence"]))
        self.assertEqual(self.tick(600)["presence"], "asleep")  # no beats while asleep: the edge holds
        woke = self.beat(1, idle_s=0, edge="wake")
        self.assertEqual((woke["presence"], woke["absence"]), ("locked", locked["absence"]))
        self.assertEqual(self.beats(3)["presence"], "locked")
        back = self.beat(1, edge="unlock")
        self.assertEqual((back["presence"], back["absence"]), ("present", None))
        self.assertEqual(self.returns(), [{"absence_id": locked["absence"]["id"], "away_s": self.ts - start}])

    def test_a_turn_the_user_starts_while_away_brings_them_back_at_once_but_not_out_of_a_lock_or_hiding(self):
        for idle in range(0, AWAY):
            state = self.beat(1, idle_s=idle)
        self.assertEqual((state["presence"], state["stage"]), ("away", "offstage"))
        self.now.user_turn(lambda: True)
        state = self.now.snapshot()
        self.assertEqual((state["presence"], state["absence"]), ("present", None))
        self.assertNotEqual(state["stage"], "offstage")
        self.assertEqual(len(self.returns()), 1)
        self.assertEqual(self.beat(1, idle_s=AWAY + 1)["presence"], "present")
        self.assertEqual(self.beat(1, idle_s=AWAY + 2, edge="lock")["stage"], "offstage")
        self.beat(1, edge="unlock")
        self.now.set_overrides(hidden=True)
        self.now.user_turn(lambda: True)
        self.assertEqual(self.now.snapshot()["stage"], "offstage")

    def test_a_beat_gap_is_unknown_not_away(self):
        self.beat()
        self.assertEqual(self.tick(5)["presence"], "present")
        gap = self.tick(2)
        self.assertEqual((gap["presence"], gap["absence"], gap["stage"]), ("unknown", None, "normal"))
        self.assertEqual(self.beat(1)["presence"], "present")
        self.assertEqual(self.returns(), [])
        self.assertIn("user.enter.unknown", self.names())

    def test_a_beat_while_observation_is_paused_judges_presence_alone(self):
        self.beat(mic_active=True, input=COUNTS, fullscreen=True)
        held = self.now.snapshot()
        self.now.activity(self.ts, "reading")
        self.now.pause(self.ts + 3600)
        for _ in range(5):
            self.ts += 1
            self.now.coarse({"ts": self.ts, "idle_s": 0, "screen_captured": True, "user_speaking": True})
        state = self.now.snapshot()
        self.assertEqual({k: state[k] for k in ("doing", "typing", "input_active")},
                         {k: held[k] for k in ("doing", "typing", "input_active")})
        self.assertEqual(state["flags"]["user_speaking"], False)
        self.ts += 1
        self.now.coarse({"ts": self.ts, "idle_s": 0, "edge": "lock"})
        self.assertEqual((self.now.snapshot()["presence"], self.now.snapshot()["stage"]), ("locked", "offstage"))
        self.ts += 1
        self.now.coarse({"ts": self.ts, "idle_s": 0, "edge": "unlock"})
        self.assertEqual(len(self.returns()), 1)  # the return greeting still comes

    def test_typing_that_starts_is_one_user_typing_event_while_it_lasts(self):
        self.beat()
        self.beats(5, input=COUNTS)
        self.assertEqual(self.names("user.typing"), ["user.typing"], "typing that stays on is no new start")
        self.beat(1, input={**COUNTS, "keys_10s": 0, "key_idle_s": 5})
        self.beat(1, input=COUNTS)
        self.assertEqual(self.names("user.typing"), ["user.typing", "user.typing"])

    def test_meeting_and_dnd_change_the_stage_at_once_both_ways(self):
        self.beat()
        self.assertEqual(self.beat(1, mic_active=True)["stage"], "quiet")
        self.assertEqual(self.beat(1)["stage"], "normal")
        self.now.set_overrides(dnd_until=self.ts + 60)
        self.assertEqual(self.now.snapshot()["stage"], "quiet")
        self.now.set_overrides(dnd_until=None)
        self.assertEqual(self.now.snapshot()["stage"], "normal")

    def test_hidden_is_offstage_over_every_row_and_shown_gives_the_stage_back_to_them(self):
        written = []
        self.now = UserNow(clock=lambda: self.ts, lane=MotionLane(
            lambda kind, trace_id, causation_id=None, attrs=None: written.append((kind, attrs)) or str(len(written))))
        self.now.subscribe(self.events.append)
        self.beat()
        self.now.set_overrides(meeting_manual=True)
        self.now.set_overrides(hidden=True)
        state = self.now.snapshot()
        self.assertEqual((state["stage"], state["paused"], state["overrides"]["hidden"]), ("offstage", False, True))
        self.assertIn(("signal.changed", {"source": "override", "key": "hidden", "value": True,
                                          "revision": state["revision"]}), written)
        self.assertEqual(self.beat(1, edge="lock")["presence"], "locked")  # observed on while she is hidden
        self.assertEqual(self.beat(1, edge="unlock")["stage"], "offstage")
        self.now.set_overrides(hidden=False)
        self.assertEqual((self.now.snapshot()["stage"], self.now.snapshot()["overrides"]["hidden"]), ("quiet", False))
        self.now.set_overrides(meeting_manual=False)
        self.assertEqual(self.now.snapshot()["stage"], "engaged")

    def test_pause_freezes_the_observed_state_but_presence(self):
        self.beat(mic_active=True)
        self.now.pause(self.ts + 60)
        frozen = dict(self.now.snapshot())
        self.assertTrue(frozen.pop("paused"))
        state = self.beat(1, edge="lock", screen_captured=True)
        self.assertEqual((state["presence"], state["stage"], state["doing"]), ("locked", "offstage", "meeting"))
        self.now.activity(self.ts, "reading")
        self.assertEqual(self.now.snapshot()["doing"], "meeting")
        self.assertEqual(self.tick(10)["presence"], "locked")  # a gap after the lock edge
        ended = self.tick(50)
        self.assertEqual((ended["paused"], ended["presence"], ended["doing"]), (False, "locked", "idle"))


if __name__ == "__main__":
    unittest.main()
