"""The one performance on the user's return from an absence: its row by the time away and the agent work that ended
meanwhile, played as chooser clips through Spatial's admission."""
import json
from pathlib import Path
import shutil
import tempfile
import time
import unittest

import support
import test_spatial

from character.returning import Return  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from observation import spatial  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402

WAVE, CROSSFADE = 2.0, 0.25  # the demo pack's wave clip and its crossfade


def greeting_pack(root):
    """The demo pack with wave mapped to the greet intent and nod to acknowledge, under root."""
    pack = Path(root) / "greeting"
    shutil.copytree(test_spatial.PACK, pack)

    def motion_map(m):
        m["clips"]["wave"]["intents"] = ["greet"]
        m["clips"]["nod"]["intents"] = ["acknowledge"]
    test_spatial.edit(pack, "animation/intent-motion-map.json", motion_map)
    return pack


class RowTest(test_spatial.SpatialCase):
    """A chooser on a Spatial whose renderer can face; the user leaves and comes back on its clock."""

    def setUp(self):
        super().setUp()
        self.stage, self.greet = "normal", True
        self.spatial.stage = lambda: self.stage
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.at = {}  # behavior_id -> clock time the fake renderer got it
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.spatial.use_motion(MotionChooser(greeting_pack(tmp.name)))
        self.connect("aster", {"face": None})
        self.returning = Return(self.spatial, lambda: self.greet, clock=lambda: self.now)
        self.spatial.consumed.seen = self.returning.ended
        self.run_clock(1)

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
    def test_ten_minutes_or_more_with_work_ended_welcomes_then_reports_once_the_welcome_played(self):
        self.stage = "offstage"
        self.run_clock(1)
        self.registry.set_role_focus(test_spatial.role("done"), generation=self.generation)  # a run ends while they are away
        self.step(1800)
        self.stage, mark = "normal", len(self.sent)
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": "a-1", "away_s": 1800}}, lambda: None)
        self.flush()
        self.run_clock(10)
        wave, point = [m for m in self.sent[mark:] if m["trigger"]["source"] == "user"]
        self.assertEqual([(m["type"], m["clip"]["id"]) for m in (wave, point)], [("perform", "wave"), ("perform", "point")])
        self.assertGreaterEqual(self.at[point["behavior_id"]] - self.at[wave["behavior_id"]], WAVE - CROSSFADE - 0.01)
        self.assertEqual(point["replaces"], wave["behavior_id"])
        self.assertValid()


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
        self.server.spatial.body_report(test_spatial.BODY)
        self.server.spatial.stage = lambda: "normal"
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


class GreetingTest(ServerCase):
    request = support.request

    def test_the_end_of_the_first_run_guide_has_her_wave_without_a_model(self):
        since = self.server.registry.intent_seq
        self.assertEqual(self.request("POST", "/character/greeting", {}), (200, {"ok": True}))
        self.server.spatial.motion_step()
        self.assertEqual([m["clip"]["id"] for m in self.server.registry.intents_since(since)], ["wave"])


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
        self.server.gate.enabled = True
        shown = lambda visible: self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]  # noqa: E731
        self.assertEqual(shown(False), 200)
        self.assertEqual((self.server.user_now.snapshot()["stage"], self.server.registry.quiet), ("offstage", True))
        self.assertEqual(self.server.gate.admit("back", "P2"), (False, "offstage"))
        record = self.back()
        self.assertEqual((record["row"], record["why"], record["played"]), ("welcome", "stage", []))
        self.assertEqual(shown(True), 200)
        self.assertNotEqual(self.server.user_now.snapshot()["stage"], "offstage")
        self.assertNotEqual(self.server.gate.admit("back", "P2")[1], "offstage")
        self.assertEqual(self.back(ts=time.time() + 1)["played"], ["welcome"])


if __name__ == "__main__":
    unittest.main()
