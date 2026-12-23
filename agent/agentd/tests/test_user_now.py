import math
import datetime
from pathlib import Path
import math
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.user_now import UserNow  # noqa: E402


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

    def test_a_meeting_changes_the_stage_at_once_both_ways(self):
        self.beat()
        self.assertEqual(self.beat(1, mic_active=True)["stage"], "quiet")
        self.assertEqual(self.beat(1)["stage"], "normal")

    def test_a_return_from_an_absence_is_told_and_leaves_the_stage_normal(self):
        self.beat()
        self.assertEqual(self.beats(200, idle_s=200)["stage"], "offstage")
        self.assertEqual(self.beats(10)["stage"], "normal")
        self.assertEqual(len(self.returns()), 1)

    def test_dnd_takes_no_conclusion_read_before_it_and_still_sees_a_call(self):
        self.beat()
        self.now.set_overrides(dnd_until=math.inf)
        self.now.activity(self.ts, "reading")
        self.assertEqual([self.beat(1)["doing"] for _ in range(4)], ["idle"] * 4)
        self.assertEqual(self.beat(1, mic_active=True)["doing"], "meeting")


if __name__ == "__main__":
    unittest.main()
