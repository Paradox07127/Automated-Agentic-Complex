"""The one performance on the user's return from an absence: its row by the time away and the agent work that ended
meanwhile, played as chooser clips through Spatial's admission."""
import datetime
import json
from pathlib import Path
import shutil
import tempfile
import time
import unittest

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


class ReceiptTest(ReturnCase):
    def test_a_welcome_the_renderer_rejects_did_not_play_and_says_why(self):
        self.busy = {"wave"}
        self.leave()
        self.assertEqual(self.back(900), [("perform", "wave")])
        self.assertEqual((self.last()["played"], self.last()["why"]), ([], "busy"))
        self.assertFalse(self.returning.welcomed_on(datetime.date.fromtimestamp(self.now)))
        self.assertEqual(self.greets, [])


class AbsenceTest(ReturnCase):
    def test_one_absence_of_lock_and_sleep_returns_once(self):
        user = UserNow(clock=lambda: self.now)
        events = []
        user.subscribe(events.append)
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
        returns = [e for e in events if e["name"] == "user.return"]
        self.assertEqual(len(returns), 2)
        waves = [m for m in self.sent[mark:] if m["trigger"]["source"] == "user"]
        self.assertEqual([(m["type"], m["clip"]["id"]) for m in waves], [("perform", "wave")] * 2)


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


if __name__ == "__main__":
    unittest.main()
