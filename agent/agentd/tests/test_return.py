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
from test_server import EVENTS, HOOK, UI  # noqa: E402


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
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.wear(MotionChooser(greeting_pack(tmp.name)))
        self.connect("aster", {"face": True, "sit": True, "listen": True, "hold_window_edge": True})
        self.greeted = 0
        self.returning = Return(self.spatial, lambda: self.greet, clock=lambda: self.now)
        self.spatial.consumed.seen = self.returning.ended
        self.run_clock(1)

    def back(self, away_s):
        """What she does over ten seconds for the user who comes back after away_s."""
        def greeted():
            self.greeted += 1
        self.step(away_s)
        self.stage = "normal"
        mark = len(self.sent)
        self.returning.returned({"revision": 1, "ts": self.now, "name": "user.return",
                                 "data": {"absence_id": "a-1", "away_s": away_s}}, greeted)
        self.flush()
        self.run_clock(10)
        self.assertValid()
        return [m for m in self.sent[mark:] if m["trigger"]["source"] == "user"]

    def test_ten_minutes_or_more_with_work_ended_welcomes_then_reports_once_the_welcome_played(self):
        self.stage = "offstage"
        self.run_clock(1)
        self.registry.set_role_focus(test_spatial.role("done"), generation=self.generation)  # a run ends while they are away
        self.assertEqual([(m["type"], m["clip"]["id"]) for m in self.back(1800)], [("perform", "wave"), ("perform", "point")])
        shown = [(c, at) for at, c in self.figure.shown]
        [wave] = [at for c, at in shown if c == "wave"]
        self.assertGreaterEqual(next(at for c, at in shown if c == "point") - wave, 2.0)
        self.assertEqual(self.greeted, 1)

    def test_in_her_seat_she_looks_up_and_waves_and_at_a_window_s_edge_she_looks_up_and_both_stay(self):
        for act, kind, gestures in (("quiet_sit", "sit", ["wave"]), ("window_edge", "hold_window_edge", [])):
            with self.subTest(act):
                self.setUp()
                self.do(act)
                self.run_clock(3)
                [place] = [m["behavior_id"] for m in self.sent if m["type"] == kind]
                look, *waves = self.back(150)
                self.assertEqual((look["type"], look["target"]), ("listen", {"kind": "user"}))
                self.assertEqual([(m["clip"]["id"], m["layer"], m["within"]) for m in waves], [(c, "overlay", place) for c in gestures])
                self.assertIn(place, self.unity)
                self.assertEqual(self.greeted, len(waves))

    def test_on_a_seat_the_user_put_her_on_she_looks_up_and_waves_too(self):
        self.spatial.body_report({**test_spatial.BODY, "rev": 2, "holder": "window_seat"})
        self.run_clock(3)
        look, wave = self.back(150)
        self.assertEqual((look["type"], wave["clip"]["id"], wave["layer"]), ("listen", "wave", "overlay"))
        self.assertNotIn("within", wave)
        self.assertEqual(self.greeted, 1)

    def test_back_within_two_minutes_she_does_nothing(self):
        self.assertEqual(self.back(100), [])
        self.assertEqual(self.greeted, 0)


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
        run_sent(self.server, 0)
        self.config = Path(tmp.name) / "config.json"

    def back(self, away_s=900, ts=None, run=True):
        """The user comes back; run: the renderer runs what the return sent."""
        since = self.server.registry.intent_seq
        self.server.user_event({"revision": 1, "ts": time.time() if ts is None else ts, "name": "user.return",
                                "data": {"absence_id": "a-1", "away_s": away_s}})
        if run:
            self.server.spatial.motion_step()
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
            if "clip" in message:
                server.spatial.motion_state({"behavior_id": message["behavior_id"], "origin": "agent", "phase": "started",
                                             "clip": message["clip"]["id"], "resting": False, "busy": True})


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
        self.assertEqual(self.server.user_now.snapshot()["stage"], "offstage")
        self.assertEqual(self.server.gate.admit("back", "P2"), (False, "offstage"))
        record = self.back()
        self.assertEqual((record["row"], record["why"], record["played"]), ("welcome", "stage", []))
        self.assertEqual(shown(True), 200)
        self.assertNotEqual(self.server.user_now.snapshot()["stage"], "offstage")
        self.assertNotEqual(self.server.gate.admit("back", "P2")[1], "offstage")
        self.assertEqual(self.back(ts=time.time() + 1)["played"], ["welcome"])

    def test_her_body_takes_up_her_work_again_when_she_is_shown(self):
        self.server.registry.set_role_focus(test_spatial.role("thinking"), generation=self.server.turn_generation)
        shown = lambda visible: self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]  # noqa: E731
        self.assertEqual(shown(False), 200)
        asked = []
        self.server.registry.on_intent = lambda intent, withheld: asked.append(intent["state"])
        self.assertEqual(shown(True), 200)
        self.assertEqual(asked, ["thinking"])



if __name__ == "__main__":
    unittest.main()
