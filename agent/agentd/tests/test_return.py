"""The one performance on the user's return from an absence: its row by the time away and the agent work that ended
meanwhile, played as chooser clips through Spatial's admission."""
import datetime
import json
from pathlib import Path
import shutil
import tempfile
import time
import unittest
from unittest import mock

import support
import test_spatial

from character.gate import Gate  # noqa: E402
from character.returning import Return  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from observation import spatial  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402

WAVE, CROSSFADE = 2.0, 0.25  # the demo pack's wave clip and its crossfade


def greeting_pack(root):
    """The demo pack with wave mapped to the greet intent and nod to acknowledge, under root."""
    pack = Path(root) / "greeting"
    shutil.copytree(test_spatial.PACK, pack)
    path = pack / "animation" / "intent-motion-map.json"
    table = json.loads(path.read_text(encoding="utf-8"))
    table["clips"]["wave"]["intents"] = ["greet"]
    table["clips"]["nod"]["intents"] = ["acknowledge"]
    path.write_text(json.dumps(table), encoding="utf-8")
    return pack


INTRO = {"intro_start": 1.5, "intro_loop": 2.0, "intro_end": 1.0}  # the introduction chain's clips and lengths


def introduction_pack(root):
    """The greeting pack with the greet intent on an introduction chain instead of wave: its start clip, a loop held
    4 s and its end clip, which is also the start's and the loop's exit."""
    pack = greeting_pack(root)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        m["clips"]["wave"]["intents"] = []
        del m["events"]["user.greet"]  # the welcome is the greet intent's chain
        m["clips"].update(intro_start={"next": "intro_loop", "exit": "intro_end", "intents": ["greet"]},
                          intro_loop={"hold_seconds": 4, "next": "intro_end", "exit": "intro_end",
                                      "interruptible": True},
                          intro_end={"next": None})
    clips = [{"name": name, "length": length, "loop": name == "intro_loop"} for name, length in INTRO.items()]
    edit("actor/manifest.json", lambda d: d["clips"].extend(clips))
    edit("animation/palette-contract.json",
         lambda d: d["clips"].extend({"name": c["name"], "loop": c["loop"]} for c in clips))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json",
         lambda d: d["clips"].update({name: {"stance_start": "stand", "stance_end": "stand"} for name in INTRO}))
    return pack


class ReturnCase(test_spatial.SpatialCase):
    """A chooser on a Spatial whose renderer can face; the user leaves and comes back on its clock."""
    pack = None  # the character directory; None: greeting_pack

    def setUp(self):
        super().setUp()
        self.stage, self.greet = "normal", True
        self.spatial.stage = lambda: self.stage
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.at = {}  # behavior_id -> clock time the fake renderer got it
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.spatial.use_motion(MotionChooser(self.pack or greeting_pack(tmp.name)))
        self.spatial.set_capabilities("aster", {"face": None})
        self.returning = Return(self.spatial, lambda: self.greet, clock=lambda: self.now)
        self.spatial.consumed.seen = self.returning.ended
        self.run_clock(1)
        self.absences = 0
        self.greets = []  # clock times each return's welcome counted as a greeting

    def greeted(self):
        self.greets.append(self.now)

    def flush(self):
        super().flush()
        for message in self.sent:
            self.at.setdefault(message["behavior_id"], self.now)

    def run_clock(self, seconds):
        """The motion clock's wakes over `seconds`."""
        for _ in range(round(seconds / spatial.MOTION_WAKE)):
            self.now += spatial.MOTION_WAKE
            self.spatial.motion_step()
            self.flush()

    def jump(self, to):
        """The clock jumps to `to`; the fake renderer expires what ran out meanwhile."""
        self.now = to
        for behavior_id, message in list(self.unity.items()):
            if message["expires_at_ms"] <= self.now * 1000:
                self.receipt(behavior_id, "expired")

    def leave(self):
        self.stage = "offstage"
        self.left = self.now
        self.run_clock(1)

    def done(self, run):
        """A role run's done while she is away."""
        self.jump(self.now + 5)
        self.registry.set_role_focus({**test_spatial.role("done"), "run_id": run}, generation=self.generation)
        self.flush()

    def back(self, away_s, stage="engaged"):
        """The user comes back away_s after leaving; returns what the return sent, as (type, clip), from then until
        the clock ran 10 s."""
        self.jump(self.left + away_s)
        self.stage = stage
        self.absences += 1
        mark = len(self.sent)
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": f"a-{self.absences}", "away_s": away_s}}, self.greeted)
        self.flush()
        self.run_clock(10)
        self.played = [m for m in self.sent[mark:] if m["trigger"]["source"] == "user"]
        return [(m["type"], (m.get("clip") or {}).get("id")) for m in self.played]

    def last(self):
        return self.spatial.diag()["return"]


class RowTest(ReturnCase):
    def test_under_two_minutes_nothing(self):
        self.leave()
        self.assertEqual(self.back(110), [])
        self.assertEqual(self.last(), {"row": None, "away_s": 110, "ended": 0, "played": [], "why": "short"})

    def test_two_to_ten_minutes_without_work_ended_looks_at_the_user_and_welcomes_a_little(self):
        self.leave()
        self.assertEqual(self.back(300), [("face", None), ("perform", "nod")])
        face, nod = self.played
        self.assertEqual((face["facing_yaw"], face["trigger"]["event"]), (0.0, "user_return"))
        self.assertEqual((nod["layer"], nod["priority"]), ("base", spatial.RETURN_PRIORITY))
        self.assertGreater(spatial.RETURN_PRIORITY, 0)  # the chooser's idle tiers send at 0
        self.assertEqual(self.last(), {"row": "look_welcome", "away_s": 300, "ended": 0,
                                       "played": ["face", "welcome"], "why": None})
        self.assertValid()

    def test_two_to_ten_minutes_with_work_ended_looks_at_the_user_and_reports(self):
        self.leave()
        self.done("r1")
        self.assertEqual(self.back(300), [("face", None), ("perform", "point")])
        self.assertEqual(self.last(), {"row": "look_report", "away_s": 300, "ended": 1,
                                       "played": ["face", "report"], "why": None})
        self.assertValid()

    def test_ten_minutes_or_more_without_work_ended_welcomes_fully(self):
        self.leave()
        self.assertEqual(self.back(600), [("perform", "wave")])
        self.assertEqual(self.last()["row"], "welcome")
        self.assertValid()

    def test_ten_minutes_or_more_with_work_ended_welcomes_then_reports_once_the_welcome_played(self):
        self.leave()
        self.done("r1")
        self.assertEqual(self.back(1800), [("perform", "wave"), ("perform", "point")])
        wave, point = self.played
        self.assertGreaterEqual(self.at[point["behavior_id"]] - self.at[wave["behavior_id"]], WAVE - CROSSFADE - 0.01)
        self.assertEqual(point["replaces"], wave["behavior_id"])
        self.assertEqual(self.last(), {"row": "welcome_report", "away_s": 1800, "ended": 1,
                                       "played": ["welcome", "report"], "why": None})
        mark = len(self.sent)
        self.run_clock(30)  # over: her own clips again, idle tiers too
        events = [m["trigger"]["event"] for m in self.sent[mark:] if m["type"] == "perform"]
        self.assertIn("idle.t1", events)
        self.assertValid()

    def test_a_terminal_before_the_absence_is_not_work_ended_meanwhile(self):
        self.jump(self.now + 5)
        self.registry.set_role_focus(test_spatial.role("done"), generation=self.generation)
        self.flush()
        self.run_clock(60)
        self.leave()
        self.assertEqual(self.back(900), [("perform", "wave")])
        self.assertEqual(self.last()["ended"], 0)


class OneWelcomeTest(ReturnCase):
    pack = None  # set in setUp: the greeting pack without the acknowledge intent

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)
        self.pack = greeting_pack(self.tmp)
        path = self.pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["clips"]["nod"]["intents"] = []
        path.write_text(json.dumps(table), encoding="utf-8")
        super().setUp()

    def test_the_small_welcome_is_the_one_the_pack_has(self):
        self.leave()
        self.assertEqual(self.back(300), [("face", None), ("perform", "wave")])
        self.assertValid()


class IntroductionTest(ReturnCase):
    pack = None  # set in setUp: introduction_pack

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)
        self.pack = introduction_pack(self.tmp)
        super().setUp()

    def test_the_intent_after_the_return_lets_the_start_clip_play_out_before_the_end_clip(self):
        self.registry.set_quiet(True)
        self.leave()
        self.jump(self.left + 900)
        self.stage = "engaged"
        mark = len(self.sent)
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": "a-1", "away_s": 900}}, self.greeted)
        self.registry.set_quiet(False)  # stage.engaged follows user.return: the focus intent goes out again
        self.flush()
        self.run_clock(10)
        sent = {m["clip"]["id"]: m for m in self.sent[mark:] if m["type"] == "perform"}
        start, end = sent["intro_start"], sent["intro_end"]
        self.assertEqual(end["replaces"], start["behavior_id"])
        # the renderer starts an after_exit perform once the one-shot it follows has played out
        began = self.at[start["behavior_id"]] + INTRO["intro_start"] if end.get("start") == "after_exit" \
            else self.at[end["behavior_id"]]
        self.assertGreaterEqual(began - self.at[start["behavior_id"]], INTRO["intro_start"] - CROSSFADE - 0.01)
        after = next(m for m in self.sent if m["seq"] > end["seq"] and m["type"] == "perform")  # her base again
        self.assertGreaterEqual(self.at[after["behavior_id"]] - began, INTRO["intro_end"] - CROSSFADE - 0.01)
        self.assertGreater(end["expires_at_ms"] / 1000, began + INTRO["intro_end"])
        self.assertValid()


class EntranceTest(ReturnCase):
    pack = None  # set in setUp: the greeting pack with a character.enter pool

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)
        self.pack = greeting_pack(self.tmp)
        path = self.pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["events"]["character.enter"] = {"pool": [{"clip": "shrug"}], "interrupt": "mid"}
        path.write_text(json.dumps(table), encoding="utf-8")
        super().setUp()

    def entrances(self):
        return [m for m in self.sent if m["type"] == "perform" and m["trigger"]["event"] == "character.enter"]

    def test_a_return_that_plays_while_her_entrance_waits_takes_its_place(self):
        self.assertEqual(len(self.entrances()), 1)  # on launch
        self.leave()
        self.spatial.use_motion(MotionChooser(self.pack))  # a switch commits while she is away: her entrance waits
        self.run_clock(1)
        self.assertEqual(self.back(600), [("perform", "wave")])
        self.run_clock(5)
        self.assertEqual(len(self.entrances()), 1)
        self.assertValid()


class GreetPoolTest(ReturnCase):
    pack = None  # set in setUp: the greeting pack whose user.greet pool is shrug

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)
        self.pack = greeting_pack(self.tmp)
        path = self.pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["events"]["user.greet"] = {"pool": [{"clip": "shrug"}], "interrupt": "mid"}
        path.write_text(json.dumps(table), encoding="utf-8")
        super().setUp()

    def test_the_full_welcome_plays_the_user_greet_pool_and_the_small_one_the_acknowledge_intent(self):
        self.leave()
        self.assertEqual(self.back(900), [("perform", "shrug")])
        self.assertEqual(self.played[0]["trigger"]["event"], "user.greet")
        self.run_clock(60)
        self.leave()
        self.assertEqual(self.back(300), [("face", None), ("perform", "nod")])
        self.assertValid()

    def test_a_pool_that_cannot_start_now_gives_way_to_the_greet_intent_and_does_not_start_later(self):
        self.leave()
        chooser = self.spatial.chooser
        self.jump(self.left + 900)
        chooser._one_shot_playing = lambda: True  # the pool would wait for a one-shot to end
        self.left = self.now - 900
        self.assertEqual(self.back(900), [("perform", "wave")])
        del chooser._one_shot_playing
        self.run_clock(60)
        self.assertNotIn("shrug", [(m.get("clip") or {}).get("id") for m in self.sent])


class NoWelcomeTest(ReturnCase):
    """The plain demo pack maps no greet or acknowledge intent: she only looks at the user."""
    pack = test_spatial.PACK

    def test_a_pack_without_welcome_intents_looks_at_the_user_only(self):
        self.leave()
        self.assertEqual(self.back(300), [("face", None)])
        self.assertEqual((self.last()["played"], self.last()["why"]), (["face"], "no_clip"))


class ReceiptTest(ReturnCase):
    def test_a_welcome_the_renderer_rejects_did_not_play_and_says_why(self):
        self.busy = {"wave"}
        self.leave()
        self.assertEqual(self.back(900), [("perform", "wave")])
        self.assertEqual((self.last()["played"], self.last()["why"]), ([], "busy"))
        self.assertFalse(self.returning.welcomed_on(datetime.date.fromtimestamp(self.now)))
        self.assertEqual(self.greets, [])

    def test_a_welcome_counts_one_greeting_once_the_renderer_runs_it(self):
        self.leave()
        self.done("r1")
        self.assertEqual(self.back(1800), [("perform", "wave"), ("perform", "point")])
        [wave] = [m for m in self.played if m["clip"]["id"] == "wave"]
        self.assertEqual(self.greets, [self.at[wave["behavior_id"]]])
        self.assertEqual(self.last()["played"], ["welcome", "report"])
        self.assertTrue(self.returning.welcomed_on(datetime.date.fromtimestamp(self.now)))

    def test_a_bridge_toward_the_welcome_that_runs_is_not_the_welcome(self):
        chooser = self.spatial.chooser
        send = chooser.send

        def bridged(item):  # the chooser reaches the welcome's clip through a bridge
            choices = send(item)
            if item.get("key") == "user.greet" and choices:
                wave = choices[0]
                return [{**wave, "clip": "shrug", "kind": "bridge", "toward": wave["clip"], "plan": None}] + choices
            return choices
        chooser.send = bridged
        self.busy = {"wave"}
        self.leave()
        self.assertEqual(self.back(900), [("perform", "shrug"), ("perform", "wave")])
        self.assertEqual((self.last()["played"], self.last()["why"]), ([], "busy"))
        self.assertEqual(self.greets, [])


class NoPerformanceTest(ReturnCase):
    def test_offstage_at_the_return_plays_nothing(self):
        self.leave()
        self.assertEqual(self.back(900, stage="offstage"), [])
        self.assertEqual((self.last()["row"], self.last()["why"]), ("welcome", "stage"))

    def test_do_not_disturb_at_the_return_still_welcomes_with_her_body(self):
        self.leave()
        self.assertEqual(self.back(900, stage="quiet"), [("perform", "wave")])
        self.assertEqual((self.last()["played"], self.last()["why"]), (["welcome"], None))
        self.assertValid()

    def test_greet_on_resume_off_plays_nothing(self):
        self.greet = False
        self.leave()
        self.assertEqual(self.back(300), [])
        self.assertEqual((self.last()["row"], self.last()["why"]), ("look_welcome", "greet_off"))


class NotReadyTest(ReturnCase):
    """The chooser is not ready when the user comes back: a session loop or a pending change holds her body."""

    def returned_not_ready(self):
        self.leave()
        self.ready, self.spatial.chooser.ready = self.spatial.chooser.ready, lambda: False
        self.jump(self.left + 600)
        self.stage = "engaged"
        self.mark = len(self.sent)
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": "a-1", "away_s": 600}}, self.greeted)
        self.flush()

    def played(self):
        return [(m["type"], m["clip"]["id"]) for m in self.sent[self.mark:] if m["trigger"]["source"] == "user"]

    def test_the_welcome_plays_once_the_chooser_is_ready(self):
        self.returned_not_ready()
        self.run_clock(1)
        self.assertEqual(self.played(), [])
        self.spatial.chooser.ready = self.ready
        self.run_clock(5)
        self.assertEqual(self.played(), [("perform", "wave")])
        self.assertEqual(self.last(), {"row": "welcome", "away_s": 600, "ended": 0, "played": ["welcome"], "why": None})
        self.assertValid()

    def test_a_chooser_never_ready_ends_the_return_not_ready_after_5_s(self):
        written = test_spatial.traced(self.spatial)
        self.returned_not_ready()
        self.run_clock(4.9)
        self.assertEqual(self.last()["why"], None)
        self.run_clock(0.2)
        self.assertEqual(self.last()["why"], "not_ready")
        self.spatial.chooser.ready = self.ready
        self.run_clock(10)
        self.assertEqual(self.played(), [])
        self.assertEqual([e["attrs"] for e in written if e["kind"] == "motion.returned"],
                         [{"row": "welcome", "played": [], "why": "not_ready"}])
        self.assertValid()

    def test_a_second_return_while_the_first_waits_ends_the_first_in_its_own_record(self):
        written = test_spatial.traced(self.spatial)
        self.returned_not_ready()
        first = self.spatial.last_return
        self.run_clock(1)
        second = self.spatial.perform_return({"row": None, "away_s": 30, "ended": 0, "why": "short"}, self.greeted)
        self.run_clock(10)
        self.assertEqual((first["why"], second["why"]), ("replaced", "short"))
        self.assertFalse(self.spatial.returning())
        self.assertEqual([e["attrs"] for e in written if e["kind"] == "motion.returned"],
                         [{"row": "welcome", "played": [], "why": "replaced"},
                          {"row": None, "played": [], "why": "short"}])


class EndedTest(ReturnCase):
    def test_a_done_resent_during_the_absence_counts_once(self):
        self.leave()
        self.done("r1")
        self.registry.set_quiet(True)  # the same terminal goes out again
        self.registry.set_quiet(False)
        self.assertEqual(self.back(900), [("perform", "wave"), ("perform", "point")])
        self.assertEqual(self.last()["ended"], 1)

    def test_each_run_that_ended_counts(self):
        self.leave()
        self.done("r1")
        self.done("r2")
        self.back(900)
        self.assertEqual(self.last()["ended"], 2)


class AbsenceTest(ReturnCase):
    def test_a_second_absence_later_performs_again(self):
        for _ in range(2):
            self.leave()
            self.done(f"r{self.absences}")
            self.assertEqual(self.back(900), [("perform", "wave"), ("perform", "point")])
            self.run_clock(60)

    def test_one_absence_of_lock_and_sleep_returns_once(self):
        user = UserNow(clock=lambda: self.now)
        user.subscribe(lambda event: event["name"] == "user.return" and self.returning.returned(event, self.greeted))
        self.spatial.stage = lambda: user.snapshot()["stage"]
        mark = len(self.sent)

        def beat(step, **fields):
            self.now += step
            user.coarse({"ts": self.now, "idle_s": 0, **fields})
            self.flush()

        for _ in range(10):
            beat(1)
        for _ in range(2):
            beat(1, edge="lock")
            beat(300, edge="sleep")
            beat(1200, edge="wake")
            beat(1, edge="unlock")
            for _ in range(10):
                beat(1)
            self.run_clock(10)
        returns = [e for e in user.events() if e["name"] == "user.return"]
        self.assertEqual(len(returns), 2)
        waves = [m for m in self.sent[mark:] if m["trigger"]["source"] == "user"]
        self.assertEqual([(m["type"], m["clip"]["id"]) for m in waves], [("perform", "wave")] * 2)


PLACE = {"window_id": 101, "rect": {"x": 20, "y": 30, "width": 40, "height": 20},
         "target": {"pid": 4, "window_id": 101}}  # a place on a window Guide asks her to point the user to


class PointingTest(ReturnCase):
    """A place the user asked her to point to: a return that has not begun does not begin, and one that plays ends at
    the end of the clip it plays, after which her guide level takes over at once."""

    def returned(self, away_s=1800):
        """The user comes back away_s after leaving, with a run that ended meanwhile: the welcome, then the report."""
        self.leave()
        self.done("r1")
        self.jump(self.left + away_s)
        self.stage = "engaged"
        self.mark = len(self.sent)
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": "a-1", "away_s": away_s}}, self.greeted)
        self.flush()

    def performs(self):
        """The return's performs since it came: the guide level's own are not its."""
        return [m for m in self.sent[self.mark:] if m["type"] == "perform" and m["trigger"]["source"] == "user"
                and m["trigger"]["event"] != "guide"]

    def test_a_pointing_before_the_return_keeps_it_from_starting(self):
        self.spatial.director.guided(dict(PLACE))
        self.returned()
        self.run_clock(10)
        self.assertEqual([m for m in self.sent[self.mark:] if m["trigger"]["event"] != "guide"
                          and m["trigger"]["source"] == "user"], [])
        self.assertEqual(self.last(), {"row": "welcome_report", "away_s": 1800, "ended": 1, "played": [],
                                       "why": "guide"})

    def test_a_pointing_while_the_welcome_plays_ends_the_return_once_it_played_out_and_the_guide_level_follows(self):
        woken = []
        self.spatial.wake = lambda: woken.append(self.now)
        self.returned()
        self.run_clock(0.5)
        self.spatial.director.guided(dict(PLACE))
        self.run_clock(WAVE)
        [wave] = self.performs()
        self.assertEqual(wave["clip"]["id"], "wave")
        self.assertEqual(len(woken), 1, "the return's end wakes her poll")
        self.assertGreaterEqual(woken[0] - self.at[wave["behavior_id"]], WAVE - CROSSFADE - 0.01)
        self.step(0)
        self.assertEqual(self.spatial.director.level, "guide")
        self.run_clock(10)
        self.assertEqual([m["clip"]["id"] for m in self.performs()], ["wave"], "no report after the welcome")
        after = next(m for m in self.sent if m["seq"] > wave["seq"] and m["type"] == "perform")
        self.assertGreaterEqual(self.at[after["behavior_id"]] - self.at[wave["behavior_id"]], WAVE - CROSSFADE - 0.01)
        self.assertEqual(self.last(), {"row": "welcome_report", "away_s": 1800, "ended": 1, "played": ["welcome"],
                                       "why": "guide"})
        self.assertValid()

    def test_a_return_that_waits_for_the_chooser_does_not_start_once_a_pointing_came(self):
        ready, self.spatial.chooser.ready = self.spatial.chooser.ready, lambda: False
        self.returned()
        self.run_clock(1)
        self.spatial.director.guided(dict(PLACE))
        self.spatial.chooser.ready = ready
        self.run_clock(5)
        self.assertEqual(self.performs(), [])
        self.assertEqual((self.last()["played"], self.last()["why"]), ([], "guide"))
        self.assertFalse(self.spatial.returning())


class ServerCase(unittest.TestCase):
    """agentd with the greeting pack's chooser, the user just back."""

    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, events_token=EVENTS)
        self.thread = support.serve_in_thread(self.server)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.server.spatial.observe = lambda: test_spatial.situation()
        self.server.spatial.use_motion(MotionChooser(greeting_pack(tmp.name)))
        self.server.spatial.stage = lambda: "engaged"
        self.server.spatial.motion_step()
        self.config = Path(tmp.name) / "config.json"

    def back(self, away_s=900, ts=None, run=True):
        """The user comes back; run: the renderer runs what the return sent."""
        since = self.server.registry.intent_seq
        self.server.user_event({"revision": 1, "ts": time.time() if ts is None else ts, "name": "user.return",
                                "data": {"absence_id": "a-1", "away_s": away_s}})
        if run:
            run_sent(self.server, since)
        return self.server.spatial.diag()["return"]


def run_sent(server, since):
    """The renderer runs each behavior agentd sent after intent seq since: its running receipt."""
    for message in server.registry.intents_since(since):
        if message.get("event") == "behavior":
            server.spatial.receipt({"behavior_id": message["behavior_id"], "phase": "running", "reason": None,
                                    "at_ms": int(time.time() * 1000), "turn_generation": message["turn_generation"]})


class GreetSettingTest(ServerCase):
    def test_the_saved_greet_on_resume_switch_decides(self):
        self.server.privacy_config = str(self.config)
        for saved, off in (({"greet_on_resume": False}, True), ({"greet_on_resume": True}, False), ({}, False)):
            with self.subTest(saved=saved):
                self.config.write_text(json.dumps(saved), encoding="utf-8")
                self.assertEqual(self.back()["why"] == "greet_off", off)

    def test_without_saved_settings_she_greets(self):
        self.assertEqual(self.back()["played"], ["welcome"])

    def test_a_welcome_that_plays_counts_as_a_greeting(self):
        self.server.desk = mock.Mock()
        self.server.privacy_config = str(self.config)
        self.config.write_text(json.dumps({"greet_on_resume": False}), encoding="utf-8")
        self.back()
        self.back(away_s=60)
        self.server.desk.count.assert_not_called()
        self.config.write_text("{}", encoding="utf-8")
        since = self.server.registry.intent_seq
        self.assertEqual(self.back(run=False)["played"], [])  # sent, not yet run
        self.server.desk.count.assert_not_called()
        run_sent(self.server, since)
        run_sent(self.server, since)  # a running receipt again
        self.server.desk.count.assert_called_once_with("greet")

    def test_a_terminal_while_away_picks_the_report_row(self):
        now = time.time()
        self.server.spatial.consumed.take("done-x")
        record = self.back(ts=now + 1)
        # the report follows on the motion clock, which this server does not run
        self.assertEqual((record["row"], record["ended"], record["played"]), ("welcome_report", 1, ["welcome"]))
        self.assertTrue(self.server.returning.welcomed_on(datetime.date.fromtimestamp(now + 1)))


class HiddenTest(ServerCase):
    request = support.request

    def test_hidden_she_admits_no_proactive_line_and_plays_no_return_until_shown(self):
        self.server.spatial.stage = lambda: self.server.user_now.snapshot()["stage"]  # as main() wires it
        self.server.gate = Gate(enabled=True)
        shown =lambda visible: self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]  # noqa: E731
        self.assertEqual(shown(False), 200)
        self.assertEqual((self.server.gate.stage, self.server.registry.quiet), ("offstage", True))
        self.assertEqual(self.server.gate.admit("back", "P2", commit=False), (False, "offstage"))
        record = self.back()
        self.assertEqual((record["row"], record["why"], record["played"]), ("welcome", "stage", []))
        self.assertEqual(shown(True), 200)
        self.assertNotEqual(self.server.gate.stage, "offstage")
        self.assertNotEqual(self.server.gate.admit("back", "P2", commit=False)[1], "offstage")
        self.assertEqual(self.back(ts=time.time() + 1)["played"], ["welcome"])


class ReviewTest(ReturnCase):
    """Real event orders and chooser states around a return."""

    def wave_ran(self, played):
        """Whether the wave the return sent ran its length before anything replaced it."""
        [wave] = [m for m in played if m.get("clip") == {"id": "wave"}]
        after = [m for m in self.sent if m.get("replaces") == wave["behavior_id"]]
        return not after or self.at[after[0]["behavior_id"]] - self.at[wave["behavior_id"]] >= WAVE - CROSSFADE - 0.01

    def test_the_stage_change_after_the_return_does_not_cut_the_welcome(self):
        self.registry.set_quiet(True)
        self.leave()
        self.jump(self.left + 600)
        self.stage = "engaged"
        mark = len(self.sent)
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": "a-1", "away_s": 600}}, self.greeted)
        seq = self.registry.intent_seq
        self.registry.set_quiet(False)  # stage.engaged follows user.return in one user_now commit
        self.assertGreater(self.registry.intent_seq, seq)
        self.flush()
        self.run_clock(10)
        self.assertTrue(self.wave_ran(self.sent[mark:]), self.sent[mark:])

    def returned_at(self, away_s):
        self.jump(self.left + away_s)
        self.stage = "engaged"
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": "a-1", "away_s": away_s}}, self.greeted)
        self.flush()

    def test_the_offstage_stage_mid_return_ends_it_without_the_report(self):
        self.leave()
        self.done("r1")
        mark = len(self.sent)
        self.returned_at(900)
        self.run_clock(0.2)
        self.stage = "offstage"
        self.spatial.stage_event("stage.offstage")
        self.run_clock(10)
        self.assertNotIn({"id": "point"}, [m.get("clip") for m in self.sent[mark:]])

    def test_a_return_while_a_session_loop_blends_in_plays_or_leaves_no_trace(self):
        self.leave()
        self.jump(self.left + 900)
        self.stage = "engaged"
        self.registry.set_role_focus(test_spatial.role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        mark = len(self.sent)
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": "a-1", "away_s": 900}}, self.greeted)
        self.run_clock(10)
        waves = [m for m in self.sent[mark:] if m.get("clip") == {"id": "wave"}]
        played = "welcome" in self.last()["played"]
        self.assertEqual([m["trigger"]["source"] for m in waves], ["user"] if played else [])
        self.assertNotEqual(self.spatial.chooser.semantic, "greet")


if __name__ == "__main__":
    unittest.main()
