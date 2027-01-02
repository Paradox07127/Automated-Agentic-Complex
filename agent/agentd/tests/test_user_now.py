import datetime
from pathlib import Path
import math
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.gate import Gate  # noqa: E402
from character.moment import TIMED, moment  # noqa: E402
from observation.user_now import UserNow, judge  # noqa: E402
from traces.motion_lane import MotionLane  # noqa: E402


def window(kind, wid=1, since=0.0):
    return {"window": ["x.app", wid], "kind": kind, "since": since}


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

    def test_a_listener_that_fails_stops_neither_the_clock_nor_the_other_listeners(self):
        def broken(event):
            raise OSError("disk I/O error")
        now, seen = UserNow(clock=lambda: self.ts), []
        now.subscribe(broken)
        now.subscribe(seen.append)
        with self.assertLogs("observation.user_now", "ERROR"):
            now.coarse({"ts": self.ts, "idle_s": 0})
            now.tick(self.ts + 60)
        self.assertEqual(now.snapshot()["presence"], "unknown")
        self.assertIn("user.enter.unknown", [e["name"] for e in seen])

    def test_what_two_threads_find_is_told_in_the_order_it_happened(self):
        now, seen, waits = UserNow(clock=lambda: self.ts), [], []

        def slow(event):
            if event["name"] == "user.enter.present":
                other = threading.Thread(target=now.coarse, args=({"ts": self.ts + 1, "idle_s": 0, "edge": "lock"},))
                other.start()
                other.join(5)
                waits.append(other.is_alive())  # a failed assertion in here would only be logged
            seen.append((event["revision"], event["name"]))
        now.subscribe(slow)
        now.coarse({"ts": self.ts, "idle_s": 0})
        self.assertEqual(waits, [False])
        self.assertEqual(seen, sorted(seen, key=lambda event: event[0]))
        self.assertIn("user.enter.locked", [name for _, name in seen])

    def test_input_ends_a_sleep_whose_wake_was_missed(self):
        self.beat(edge="sleep", asleep=True)
        self.assertEqual(self.beat(4, idle_s=10, asleep=True)["presence"], "asleep")
        self.assertEqual([self.beat(1, idle_s=0, asleep=True)["presence"] for _ in range(3)], ["present"] * 3)
        self.assertEqual(self.beat(1, edge="sleep", asleep=True)["presence"], "asleep")

    def test_without_beats_only_what_an_edge_told_still_holds(self):
        self.beat(edge="lock", locked=True)
        self.assertEqual(self.beat(1, locked=True, asleep=True)["presence"], "asleep")
        self.assertEqual(self.tick(60)["presence"], "locked")

    def test_the_trace_keeps_what_the_user_does_and_not_each_pause_of_the_keyboard(self):
        kept = []
        now = UserNow(clock=lambda: self.ts, lane=MotionLane(lambda kind, trace_id, attrs, **_: kept.append((attrs["key"], attrs["value"])) if kind == "signal.changed" else None))
        active = []
        for idle in (0, 4, 0, 4, 200):
            self.ts += 1
            now.coarse({"ts": self.ts, "idle_s": idle, "edge": "lock" if idle == 200 else None})
            active.append(now.snapshot()["input_active"])
        self.assertEqual(active, [True, False, True, False, False])
        self.assertEqual(kept, [("presence", "present"), ("presence", "locked"), ("doing", "away"), ("absent", True)])

    def test_a_refusal_the_trace_did_not_take_is_written_when_it_comes_again(self):
        told, ids = [], iter((None, "e2", "e3", "e4"))
        lane = MotionLane(lambda kind, trace_id, **fields: told.append((kind, fields["causation_id"])) or next(ids))
        refused = {"behavior_type": "perform", "trigger_event": "idle", "reason": "busy"}
        for _ in range(3):
            lane.write("behavior.refused", "t", "e0", refused)
        lane.write("input.received", "t2", None, {}, input=True)
        self.assertEqual(told, [("behavior.refused", "e0")] * 2 + [("behavior.refused_repeats", "e2"), ("input.received", None)])

    def returns(self):
        return [e["data"] for e in self.events if e["name"] == "user.return"]

    def test_idle_sharing_keeps_timed_reminders_silent(self):
        gate = Gate()
        gate.user = self.now.snapshot
        for fields in ({"screen_captured": True}, {"screen_mode": "presentation"}):
            with self.subTest(fields=fields):
                for second in range(184):
                    state = self.beat(1, idle_s=second, **fields)
                self.assertEqual((state["doing"], gate.check("reminder", TIMED)), ("sharing", "meeting"))
                self.beats(4, idle_s=190)
                self.assertIsNone(gate.check("reminder", TIMED))

    def test_browser_sound_counts_when_video_is_unavailable(self):
        for video, doing in ((None, "watching"), (False, "reading")):
            with self.subTest(video=video):
                self.assertEqual(self.seen(8, window("browsing"), fullscreen=True, front_audio_out=True,
                                           front_video=video, input={"key_idle_s": 30}), doing)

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

    def test_who_watched_without_a_key_is_away_from_the_end_of_it(self):
        for film, fields in ((True, {}), (False, {"front_video": True})):
            self.setUp()
            self.now.film = lambda: film
            for second in range(3600):
                self.beat(1, idle_s=float(second), **fields)
            end, film = self.ts, False
            for second in range(3600, 3610):
                state = self.beat(1, idle_s=float(second))
            self.assertEqual((state["presence"], state["absence"]["since"]), ("away", end), fields)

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
        self.now.look(self.ts, window("reading"))
        self.assertEqual([self.beat(1)["doing"] for _ in range(4)], ["other"] * 4)
        self.assertEqual(self.beat(1, mic_active=True)["doing"], "meeting")

    def seen(self, seconds, front, **fields):
        """seconds of beats with front in front."""
        for _ in range(seconds):
            self.beat(1, **fields)
            self.now.look(self.ts, front)
        return self.now.snapshot()["doing"]

    def test_a_wrong_judgement_does_not_outlive_its_window_by_more_than_the_hold(self):
        busy = {"fullscreen": True, "front_gpu": 0.9}
        self.assertEqual(self.seen(8, window("other"), **busy), "gaming")  # an unknown full-screen app that is no game
        self.assertEqual(self.seen(3, window("coding", wid=2), **busy), "gaming")
        self.assertEqual(self.seen(1, window("coding", wid=2), **busy), "coding")
        self.assertEqual(self.seen(8, window("reading", wid=3), **busy), "reading")

    def test_a_video_or_a_game_in_an_excluded_app_keeps_her_quiet_and_is_not_named(self):
        for fields, untold in (({"front_video": True}, ()), ({"front_video": True, "fullscreen": True}, ("fullscreen",)),
                               ({"fullscreen": True, "front_gpu": 0.9}, ("fullscreen",))):
            with self.subTest(fields=fields):
                self.setUp()
                self.assertEqual(self.seen(8, window(None), **fields), "other")
                self.assertEqual(self.now.snapshot()["stage"], "quiet")
                self.assertEqual(moment(TIMED, self.now.snapshot()).why, untold)

    def test_a_correction_counts_at_once_for_its_window_until_it_ends_and_leaves_being_away(self):
        self.seen(8, window("video"))
        self.assertEqual(self.now.snapshot()["stage"], "quiet")
        self.now.correct("coding", self.ts + 60)
        state = self.now.snapshot()
        self.assertEqual((state["doing"], state["why"]), ("coding", "user"))
        self.assertEqual(self.seen(8, window("video")), "coding")
        self.assertEqual(self.now.snapshot()["stage"], "normal")
        self.assertEqual(self.seen(1, window("reading", wid=2)), "reading")
        self.assertEqual(self.seen(1, window("video")), "coding")
        self.assertEqual(self.seen(1, window("video"), locked=True), "away")
        self.assertEqual(self.seen(60, window("video")), "watching")

    def test_the_judgement_names_what_shows_it(self):
        beat = {"idle_s": 0}
        for front, fields, expected in (
                (window("spreadsheet"), {"screen_mode": "presentation"}, ("sharing", "screen")),
                (window("other"), {"screen_mode": "exclusive"}, ("gaming", "graphics")),
                (window("coding"), {"screen_mode": "exclusive"}, ("coding", "app")),
                (window("game"), {}, ("gaming", "app")),
                (window("media"), {"front_audio_out": True, "input": {"key_idle_s": 30}}, ("watching", "sound")),
                (window("browsing", since=90), {}, ("other", None)),
                (window("browsing", since=70), {}, ("reading", "page")),
                (window("browsing", since=70), {"input": {"key_idle_s": 1}}, ("other", None)),
                (window(None), {}, ("other", "withheld")),
                (window(None), {"front_video": True}, ("other", "withheld")),
                (window(None), {"screen_mode": "exclusive"}, ("other", "withheld")),
                (None, {"camera_active": True}, ("meeting", "camera"))):
            with self.subTest(expected=expected, fields=fields):
                self.assertEqual(judge("present", False, {**beat, **fields}, False, front, None, 100), expected)
        self.assertEqual(judge("present", True, beat, False, window("chat"), None, 100), ("typing", "keys"))
        self.assertEqual(judge("present", True, beat, False, window(None), None, 100), ("other", "withheld"))
        correction = {"activity": "coding", "window": None, "until": 200}
        for front, fields, expected in ((window("video"), {"screen_captured": True}, ("sharing", "screen")),
                                        (window("video"), {"mic_active": True}, ("meeting", "microphone")),
                                        (window(None), {}, ("other", "withheld")), (window("video"), {}, ("coding", "user"))):
            with self.subTest("corrected", expected=expected):
                self.assertEqual(judge("present", False, {**beat, **fields}, False, front, correction, 100), expected)
