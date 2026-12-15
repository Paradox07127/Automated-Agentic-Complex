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
        return [e["name"] for e in self.now.events() if e["name"].startswith(prefix)]

    def returns(self):
        return [e["data"] for e in self.now.events() if e["name"] == "user.return"]

    def test_away_and_one_return_from_the_backdated_start(self):
        start = self.ts
        self.beat()
        for idle in range(1, 183):
            self.assertEqual(self.beat(1, idle_s=idle)["presence"], "present")
        away = self.beat(1, idle_s=183)  # 180 s idle, then the 3 s enter hold
        self.assertEqual(away["presence"], "away")
        self.assertIsInstance(away["absence"]["id"], str)
        self.assertEqual(away["absence"]["since"], start)
        for idle in range(184, 300):
            self.assertEqual(self.beat(1, idle_s=idle)["absence"], away["absence"])
        self.assertEqual(self.beat(1)["presence"], "away")
        back = self.beats(5)  # away leaves after 5 s of input
        self.assertEqual((back["presence"], back["absence"]), ("present", None))
        self.assertEqual(self.returns(), [{"absence_id": away["absence"]["id"], "away_s": self.ts - start}])
        self.beats(10)
        self.assertEqual(len(self.returns()), 1)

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

    def test_a_turn_the_user_starts_keeps_them_present_while_it_runs_and_a_while_after_it(self):
        live = [True]
        self.beat()
        self.now.user_turn(lambda: live[0])
        for idle in range(1, 300):
            state = self.beat(1, idle_s=idle)
        self.assertEqual((state["presence"], state["stage"]), ("present", "normal"))
        live[0] = False
        ended = self.ts + 1
        while self.ts < ended + user_now.TURN_PRESENT:
            state = self.beat(1, idle_s=self.ts - ended + 300)
            self.assertEqual(state["presence"], "present", self.ts - ended)
        state = self.beats(4, idle_s=400)
        self.assertEqual((state["presence"], state["stage"]), ("away", "offstage"))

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

    def test_the_absence_after_a_turn_starts_no_earlier_than_the_turn_held_them_present(self):
        start = self.ts
        for idle in range(0, AWAY):
            first = self.beat(1, idle_s=idle)
        self.assertEqual(first["absence"]["since"], start + 1)
        live = [True]
        self.now.user_turn(lambda: live[0])
        while self.ts < start + 340:
            self.beat(1, idle_s=self.ts - start)
        live[0] = False
        ended = self.ts + 1
        while self.ts < ended + user_now.TURN_PRESENT + 10:
            state = self.beat(1, idle_s=self.ts - start)
        self.assertEqual(state["presence"], "away")
        self.assertNotEqual(state["absence"]["id"], first["absence"]["id"])
        self.assertGreaterEqual(state["absence"]["since"], ended + user_now.TURN_PRESENT)

    def test_ten_second_lock_is_one_short_absence(self):
        self.beat(edge="lock")
        self.beats(9, locked=True)
        self.beat(1, edge="unlock")
        self.assertEqual([r["away_s"] for r in self.returns()], [10])

    def test_a_beat_gap_is_unknown_not_away(self):
        self.beat()
        self.assertEqual(self.tick(5)["presence"], "present")
        gap = self.tick(2)
        self.assertEqual((gap["presence"], gap["absence"], gap["stage"]), ("unknown", None, "normal"))
        self.assertEqual(self.beat(1)["presence"], "present")
        self.assertEqual(self.returns(), [])
        self.assertIn("user.enter.unknown", self.names())

    def test_a_gap_after_a_lock_edge_stays_locked(self):
        self.beat(edge="lock")
        self.assertEqual(self.tick(7)["presence"], "locked")
        self.now = UserNow(clock=lambda: self.ts)
        self.beat(locked=True)  # locked without an edge
        self.assertEqual(self.tick(7)["presence"], "unknown")

    def test_input_after_a_sleep_edge_wakes_her_whatever_the_beats_say(self):
        # the shell missed the display's wake: its beats go on saying asleep, but the user unlocked with the keyboard
        self.beat(idle_s=0)
        self.assertEqual(self.beat(1, idle_s=1, edge="sleep", asleep=True)["presence"], "asleep")
        self.assertEqual(self.beat(600, idle_s=601, edge="lock", asleep=True)["presence"], "asleep")  # no input since
        woke = self.beat(30, idle_s=0, edge="unlock", asleep=True)
        self.assertEqual((woke["presence"], woke["stage"], woke["absence"]), ("present", "engaged", None))
        self.assertEqual(self.tick(10)["presence"], "unknown")  # then no beats: no sleep edge holds any more
        self.assertNotEqual(self.now.snapshot()["stage"], "offstage")

    def test_a_beat_without_an_idle_reading_is_no_input(self):
        self.beat(idle_s=0)
        self.beat(1, idle_s=1, edge="sleep", asleep=True)
        for _ in range(3):  # the helper could not read the last input: she sleeps on
            self.assertEqual(self.beat(1, idle_s=None, asleep=True)["presence"], "asleep")
        self.assertEqual(self.beat(1, idle_s=0.5, asleep=True)["presence"], "present")
        start = self.ts - 0.5
        for _ in range(AWAY):  # without readings the last input known ages as it would
            state = self.beat(1, idle_s=None)
        self.assertEqual((state["presence"], state["input_active"]), ("away", False))
        self.assertEqual(state["absence"]["since"], start)

    def test_voice_only_meeting_and_sharing(self):
        meeting = self.beat(mic_active=True)
        self.assertEqual((meeting["doing"], meeting["stage"]), ("meeting", "quiet"))
        self.assertEqual(self.beat(1, camera_active=True)["doing"], "meeting")
        shared = self.beat(1, mic_active=True, screen_captured=True)
        self.assertEqual((shared["doing"], shared["stage"]), ("sharing", "offstage"))
        self.assertEqual(self.names("stage."), ["stage.quiet", "stage.offstage"])

    def test_fullscreen_game_by_gpu_beats(self):
        for load in (.6, .1, .6, .1):
            self.assertEqual(self.beat(1, front_gpu=load, fullscreen=True)["doing"], "idle")
        self.beat(1, front_gpu=.6, fullscreen=True)  # 3 busy of the last 5: the enter hold starts
        self.assertEqual(self.beats(2, front_gpu=.6, fullscreen=True)["doing"], "idle")
        game = self.beat(1, front_gpu=.6, fullscreen=True)
        self.assertEqual(game["doing"], "gaming")
        self.assertEqual(self.beats(5, front_gpu=.6)["doing"], "gaming")  # not fullscreen: leaves after 5 s
        self.assertEqual(self.beat(1, front_gpu=.6)["doing"], "idle")
        self.assertEqual(self.beats(10, front_gpu=.1, fullscreen=True)["doing"], "idle")

    def test_presentation_mode_is_sharing(self):
        shared = self.beat(screen_mode="presentation")
        self.assertEqual((shared["doing"], shared["stage"]), ("sharing", "offstage"))
        self.assertEqual(self.beats(6, screen_mode="windowed")["doing"], "idle")

    def test_an_exclusive_fullscreen_program_is_gaming_with_hold(self):
        self.assertEqual(self.beats(2, screen_mode="exclusive", fullscreen=True)["doing"], "idle")
        self.assertEqual(self.beats(2, screen_mode="exclusive", fullscreen=True)["doing"], "gaming")  # 3 s enter hold
        self.assertEqual(self.beats(3, screen_mode="exclusive", fullscreen=True)["stage"], "quiet")
        for second in range(300):  # a game needs no input for a while: not away
            state = self.beat(1, idle_s=float(second), screen_mode="exclusive", fullscreen=True)
        self.assertEqual((state["presence"], state["doing"]), ("present", "gaming"))

    def test_a_plain_fullscreen_app_or_an_exclusive_player_is_no_game(self):
        self.assertEqual(self.beats(10, screen_mode="fullscreen", fullscreen=True)["doing"], "idle")
        self.assertEqual(self.beats(10, screen_mode="exclusive", fullscreen=True, front_video=True)["doing"], "watching")
        self.setUp()
        for _ in range(10):  # a player or a browser the activity concluded on
            self.now.activity(self.ts + 1, "watching")
            state = self.beat(1, screen_mode="exclusive", fullscreen=True, front_video=None)
        self.assertEqual(state["doing"], "watching")

    def test_a_fullscreen_video_that_loads_the_gpu_is_watching(self):
        state = self.beats(10, front_gpu=.3, fullscreen=True, front_video=True)
        self.assertEqual(state["doing"], "watching")

    def test_gpu_load_under_a_watching_conclusion_stays_watching(self):
        """Windows gives no front_video: a fullscreen browser playing video loads the GPU as a game does."""
        self.now.activity(self.ts, "watching")
        for _ in range(8):
            self.now.activity(self.ts + 1, "watching")
            state = self.beat(1, fullscreen=True, front_gpu=0.3, front_video=None)
        self.assertEqual(state["doing"], "watching")

    def test_a_game_app_in_front_is_gaming_with_hold(self):
        self.beat()
        for _ in range(6):
            self.now.content(self.ts, "game")
            state = self.beat(1)
        self.assertEqual((state["doing"], state["stage"]), ("gaming", "normal"))

    def test_doing_is_the_activity_conclusions_with_hold_until_it_goes_stale(self):
        self.beat()
        for doing in ("reading", "browsing", "typing", "idle"):
            with self.subTest(doing=doing):
                for _ in range(6):
                    self.now.activity(self.ts, doing)
                    state = self.beat(1)
                self.assertEqual((state["doing"], state["stage"]), (doing, "normal"))
        self.now.activity(self.ts, "reading")
        self.assertEqual(self.beats(4)["doing"], "reading")
        # No conclusion for longer than a beat gap, then the leave hold.
        self.assertEqual(self.beats(user_now.GAP + 1 + user_now.HOLD["default"][1])["doing"], "idle")

    def test_the_beats_own_meeting_comes_before_the_activity_conclusion(self):
        self.beat()
        self.now.activity(self.ts, "reading")
        self.assertEqual(self.beat(1, mic_active=True)["doing"], "meeting")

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

    def test_typing_with_key_counts(self):
        self.assertFalse(self.beat()["typing"])
        self.assertTrue(self.beat(1, input=COUNTS)["typing"])
        self.assertTrue(self.beat(1, input={**COUNTS, "keys_10s": 2, "key_idle_s": 4})["typing"])
        self.assertFalse(self.beat(1, input={**COUNTS, "keys_10s": 0, "key_idle_s": 5})["typing"])
        self.assertFalse(self.beat(1)["typing"])

    def test_typing_that_starts_is_one_user_typing_event_while_it_lasts(self):
        self.beat()
        self.beats(5, input=COUNTS)
        self.assertEqual(self.names("user.typing"), ["user.typing"], "typing that stays on is no new start")
        self.beat(1, input={**COUNTS, "keys_10s": 0, "key_idle_s": 5})
        self.beat(1, input=COUNTS)
        self.assertEqual(self.names("user.typing"), ["user.typing", "user.typing"])

    def test_sustained_input_without_counts_ends_after_the_typing_rest(self):
        self.assertTrue(self.beats(61, idle_s=1)["typing"])
        for idle in (2.5, 3.5, 4.5, 1, 4.9):  # pauses shorter than TYPING_REST, as typing with key counts
            self.assertTrue(self.beat(1, idle_s=idle)["typing"], idle)
        self.assertFalse(self.beat(1, idle_s=5.5)["typing"])

    def test_input_active_uses_idle_seconds(self):
        self.assertTrue(self.beat(idle_s=2)["input_active"])
        self.assertFalse(self.beat(1, idle_s=3)["input_active"])

    def test_focused_needs_switch_counts_and_the_same_activity(self):
        self.assertIsNone(self.beat()["flags"]["focused"])
        calm = {**COUNTS, "keys_10s": 0, "switches_60s": 0}
        self.assertFalse(self.beats(600, step=5, input=calm)["flags"]["focused"])
        focused = self.beat(5, input=calm)  # 600 s after the first calm beat
        self.assertTrue(focused["flags"]["focused"])
        self.assertEqual(self.beat(5, input=calm)["stage"], "quiet")
        self.assertTrue(self.beats(60, step=5, input={**calm, "switches_60s": 3})["flags"]["focused"])
        self.assertFalse(self.beat(5, input={**calm, "switches_60s": 3})["flags"]["focused"])
        self.assertIsNone(self.beat(5)["flags"]["focused"])
        self.beats(300, step=5, input=calm)
        self.beat(5, input=calm, camera_active=True)  # another activity starts the 600 s again
        self.assertFalse(self.beats(595, step=5, input=calm, camera_active=True)["flags"]["focused"])
        self.assertTrue(self.beat(5, input=calm, camera_active=True)["flags"]["focused"])

    def test_flags(self):
        state = self.beat(fullscreen=True, front_audio_out=True, user_speaking=True)
        self.assertEqual(state["flags"], {"fullscreen": True, "music": True, "late_night": False,
                                          "user_speaking": True, "focused": None})
        self.assertFalse(self.beat(1, front_audio_out=True, front_video=True)["flags"]["music"])
        self.ts = datetime.datetime(2026, 11, 21, 23, 30).timestamp()
        self.assertTrue(self.beat()["flags"]["late_night"])

    def test_stage_table_first_row_wins(self):
        def fresh():
            self.now = UserNow(clock=lambda: self.ts)
            self.beat()

        def away():
            self.beat(idle_s=200)
            return self.beats(3, idle_s=200)

        def returned_while_sharing():
            self.beat(edge="lock")
            return self.beat(1, edge="unlock", screen_captured=True)

        def returned_while_typing():
            self.beat(edge="lock")
            return self.beat(1, edge="unlock", input=COUNTS)

        def returned():
            self.beat(edge="lock")
            return self.beat(1, edge="unlock")

        def manual_meeting():
            self.now.set_overrides(meeting_manual=True)
            return self.now.snapshot()

        def dnd():
            self.now.set_overrides(dnd_until=self.ts + 600)
            return self.now.snapshot()

        def sustained(seconds):
            return self.beats(seconds, idle_s=1)

        def content(doing):
            for _ in range(4):
                self.now.activity(self.ts, doing)
                state = self.beat(1)
            return state

        rows = [
            ("sharing", lambda: self.beat(screen_captured=True), "offstage"),
            ("returned while sharing", returned_while_sharing, "offstage"),
            ("away", away, "offstage"),
            ("locked", lambda: self.beat(1, edge="lock"), "offstage"),
            ("asleep", lambda: self.beat(1, edge="sleep"), "offstage"),
            ("fullscreen video", lambda: self.beats(7, front_video=True, fullscreen=True), "quiet"),
            ("meeting", lambda: self.beat(mic_active=True), "quiet"),
            ("manual meeting", manual_meeting, "quiet"),
            ("dnd", dnd, "quiet"),
            ("typing", lambda: self.beat(1, input=COUNTS), "normal"),
            ("sustained input without counts", lambda: sustained(70), "normal"),
            ("windowed video", lambda: self.beats(7, front_video=True), "quiet"),
            ("returned while typing", returned_while_typing, "engaged"),
            ("returned", returned, "engaged"),
            ("unknown", lambda: self.tick(7), "normal"),
            ("reading", lambda: content("reading"), "normal"),
            ("browsing", lambda: content("browsing"), "normal"),
            ("idle", lambda: self.beat(1), "normal"),
            ("fullscreen work app", lambda: self.beats(4, fullscreen=True), "normal"),
        ]
        for name, steps, stage in rows:
            with self.subTest(row=name):
                fresh()
                self.assertEqual(steps()["stage"], stage)

    def test_a_two_second_flicker_into_quiet_keeps_the_stage_and_three_seconds_change_it(self):
        def game(seconds, **fields):
            for _ in range(seconds):
                self.now.content(self.ts, "game")
                state = self.beat(1, **fields)
            return state

        self.assertEqual(game(5)["doing"], "gaming")
        self.assertEqual(game(3, fullscreen=True)["stage"], "normal")  # its first beat to its last: 2 s
        self.assertEqual(game(5)["stage"], "normal")
        self.assertEqual(game(3, fullscreen=True)["stage"], "normal")
        self.assertEqual(game(1, fullscreen=True)["stage"], "quiet")
        self.assertEqual(game(5)["stage"], "quiet")  # leaving quiet holds 5 s
        self.assertEqual(game(1)["stage"], "normal")

    def test_meeting_and_dnd_change_the_stage_at_once_both_ways(self):
        self.beat()
        self.assertEqual(self.beat(1, mic_active=True)["stage"], "quiet")
        self.assertEqual(self.beat(1)["stage"], "normal")
        self.now.set_overrides(dnd_until=self.ts + 60)
        self.assertEqual(self.now.snapshot()["stage"], "quiet")
        self.now.set_overrides(dnd_until=None)
        self.assertEqual(self.now.snapshot()["stage"], "normal")

    def test_typing_alone_never_makes_the_stage_quiet(self):
        self.assertEqual(self.beats(120, input=COUNTS)["stage"], "normal")
        self.setUp()
        state = self.beats(120, idle_s=1)
        self.assertEqual((state["typing"], state["stage"]), (True, "normal"))

    def test_typing_without_key_counts_is_a_minute_of_input_and_ends_after_five_idle_seconds(self):
        self.assertFalse(self.beats(60, idle_s=1)["typing"])
        self.assertTrue(self.beat(1, idle_s=1)["typing"])
        self.assertTrue(self.beat(1, idle_s=4.9)["typing"])
        self.assertFalse(self.beat(1, idle_s=5)["typing"])
        self.assertFalse(self.beats(59, idle_s=1)["typing"])  # a new run counts its minute from the start

    def test_fullscreen_video_and_game_are_quiet_not_offstage(self):
        self.beat()
        self.assertEqual(self.beats(7, front_video=True, fullscreen=True)["stage"], "quiet")
        self.setUp()
        self.beat()
        self.assertEqual(self.beats(10, front_gpu=.6, fullscreen=True)["stage"], "quiet")
        self.assertNotIn("stage.offstage", self.names("stage."))

    def test_a_return_expires_after_a_minute(self):
        self.beat()
        self.beat(edge="lock")
        self.assertEqual(self.beat(1, edge="unlock")["stage"], "engaged")
        self.assertEqual(self.beats(63, idle_s=3)["stage"], "engaged")  # a minute, then the 3 s hold
        self.assertEqual(self.beat(1, idle_s=3)["stage"], "normal")

    def test_manual_meeting_is_an_override_not_a_pause(self):
        self.beat()
        self.now.set_overrides(meeting_manual=True)
        state = self.now.snapshot()
        self.assertEqual((state["doing"], state["stage"], state["paused"]), ("meeting", "quiet", False))
        self.assertTrue(state["overrides"]["meeting_manual"])
        self.assertEqual(self.beat(1, edge="lock")["presence"], "locked")
        self.beat(1, edge="unlock")
        for _ in range(5):  # the content path is paused during a manual meeting
            self.now.activity(self.ts, "reading")
            self.beat(1)
        self.now.set_overrides(meeting_manual=False)
        self.assertEqual(self.beat(1)["doing"], "idle")

    def test_hidden_is_offstage_over_every_row_and_shown_gives_the_stage_back_to_them(self):
        written = []
        self.now = UserNow(clock=lambda: self.ts, lane=MotionLane(
            lambda kind, trace_id, causation_id=None, attrs=None: written.append((kind, attrs)) or str(len(written))))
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

    def test_dnd_is_quiet_until_it_ends(self):
        self.beat()
        self.now.set_overrides(dnd_until=self.ts + 60)
        state = self.now.snapshot()
        self.assertEqual((state["stage"], state["paused"], state["overrides"]["dnd_until"]),
                         ("quiet", False, self.ts + 60))
        self.assertTrue(self.beat(1, fullscreen=True)["flags"]["fullscreen"])
        self.assertEqual(self.beats(58, idle_s=3)["stage"], "quiet")
        ended = self.beat(1, idle_s=3)
        self.assertEqual((ended["stage"], ended["overrides"]["dnd_until"]), ("normal", None))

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

    def test_reading_never_judges(self):
        state = self.beat(idle_s=170)
        events = self.now.events()
        self.ts += 120
        self.assertEqual(self.now.snapshot(), state)
        self.assertEqual(self.now.events(), events)
        self.assertEqual(self.tick(0)["presence"], "unknown")

    def test_revision_events_and_subscribers(self):
        seen = []

        def subscriber(event):
            free = self.now._lock.acquire(blocking=False)
            if free:
                self.now._lock.release()
            seen.append((event, free))

        self.now.subscribe(subscriber)
        state = self.beat(mic_active=True)
        self.assertEqual(state["revision"], 1)
        self.assertEqual([e for e, _ in seen], self.now.events())
        self.assertTrue(all(free for _, free in seen))
        self.assertEqual([e["name"] for e, _ in seen],
                         ["user.leave.unknown", "user.enter.present", "user.leave.idle", "user.enter.meeting",
                          "stage.quiet"])
        self.assertEqual({e["revision"] for e, _ in seen}, {1})
        self.assertEqual(set(seen[0][0]), {"revision", "ts", "name", "data"})
        self.assertEqual(self.beat(1, mic_active=True)["revision"], 1)
        with self.assertRaises(TypeError):
            state["stage"] = "normal"
        with self.assertRaises(TypeError):
            state["flags"]["fullscreen"] = True

    def test_each_committed_change_is_traced_once_and_the_stage_goes_on_in_its_last_signal_s_trace(self):
        written = []

        def emit(kind, trace_id, causation_id=None, attrs=None):
            written.append({"event_id": f"e{len(written) + 1}", "kind": kind, "trace_id": trace_id,
                            "causation_id": causation_id, "attrs": attrs})
            return written[-1]["event_id"]

        self.now = UserNow(clock=lambda: self.ts, lane=MotionLane(emit))
        self.beat(mic_active=True)
        signals = [(e["attrs"]["source"], e["attrs"]["key"], e["attrs"]["value"], e["attrs"]["revision"])
                   for e in written if e["kind"] == "signal.changed"]
        self.assertEqual(signals, [("coarse", "presence", "present", 1), ("coarse", "doing", "meeting", 1),
                                   ("coarse", "input_active", True, 1)])
        *_, last, stage = written
        self.assertEqual(stage["kind"], "stage.changed")
        self.assertEqual(stage["attrs"], {"from": "normal", "to": "quiet", "revision": 1})
        self.assertEqual((stage["trace_id"], stage["causation_id"]), (last["trace_id"], last["event_id"]))
        self.assertEqual(len({e["trace_id"] for e in written}), 3)  # each signal its own trace
        self.assertEqual({e["causation_id"] for e in written[:3]}, {None})
        self.assertEqual(self.now.lane.newest, (stage["trace_id"], stage["event_id"]))
        self.beat(1, mic_active=True, idle_s=1)  # a new sample, nothing judged differently
        self.assertEqual(len(written), 4)
        self.now.set_overrides(dnd_until=self.ts + 600)
        self.now.activity(self.ts, "reading")
        self.now.pause(self.ts + 60)
        self.assertEqual([(e["attrs"]["source"], e["attrs"]["key"], e["attrs"]["value"]) for e in written[4:]],
                         [("override", "dnd", True), ("pause", "paused", True)])

    def test_events_are_a_bounded_ring(self):
        for i in range(40):
            self.beat(1, mic_active=i % 2 == 0)
        self.assertEqual(len(self.now.events(100)), 20)
        self.assertEqual(len(self.now.events(3)), 3)
        self.assertEqual(self.now.events(0), [])
        self.assertEqual(self.now.events()[-1]["revision"], self.now.snapshot()["revision"])

    def test_absence_ids_are_unique_across_restarts(self):
        ids = []
        for _ in range(2):
            self.now = UserNow(clock=lambda: self.ts)
            for _ in range(2):
                ids.append(self.beat(1, edge="lock")["absence"]["id"])
                self.beat(1, edge="unlock")
        self.assertTrue(all(isinstance(i, str) for i in ids))
        self.assertEqual(len(set(ids)), 4)


if __name__ == "__main__":
    unittest.main()
