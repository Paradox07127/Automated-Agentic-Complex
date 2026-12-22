"""The renderer's body_state and body_action (POST /behavior/body_state, /behavior/body_action): agentd keeps the latest
body_state until the renderer is lost, traces each new one as an input and each body_action as received, and a receipt's
detail stays with its receipt."""
import json
from pathlib import Path
import shutil
import tempfile
import unittest

import support  # noqa: F401

from infra.store import open_store  # noqa: E402
from test_server import EVENTS, HOOK  # noqa: E402
from test_spatial import ServerCase  # noqa: E402

WALK = {"left_pt": 40, "right_pt": 1470.5, "free_left": 312, "free_right": 96.25}
PLACES = {"floor_seat": True,
          "window_tops": [{"window_id": 7, "generation": 2, "sit": True, "climb": False, "why": None},
                          {"window_id": 9, "generation": 1, "sit": False, "climb": False, "why": "out_of_reach"}],
          "edges": [{"window_id": 7, "generation": 2, "side": "left", "reach": True, "why": None}],
          "walk": WALK}
STATE = {"rev": 1, "at_ms": 1763700000000, "holder": None, "blocks": [], "places": PLACES}
ACTION = {"at_ms": 1763700000010, "kind": "walk", "phase": "started", "behavior_id": None, "window_id": None,
          "reason": None, "from_x": 600, "to_x": 420.5}


class BodyStateServerTest(ServerCase):
    def setUp(self):
        super().setUp()
        from traces.trace_store import TraceStore
        db = Path(tempfile.mkdtemp()) / "trace.sqlite3"
        self.addCleanup(shutil.rmtree, db.parent)
        self.server.trace = TraceStore(open_store(db), producer_epoch=self.server.registry.epoch)
        self.addCleanup(self.server.trace.db.close)

    def events(self, *kinds):
        rows = self.server.trace.db.execute("SELECT event FROM trace_events ORDER BY id").fetchall()
        return [e for e in map(lambda row: json.loads(row[0]), rows) if not kinds or e["kind"] in kinds]

    def test_a_lost_renderer_makes_the_body_state_unknown(self):
        self.request("POST", "/behavior/body_state", STATE)
        lost = {"behavior_id": "b-unknown-1", "phase": "cancelled", "reason": "connection_lost",
                "at_ms": STATE["at_ms"] + 1, "turn_generation": self.server.turn_generation}
        self.assertEqual(self.request("POST", "/behavior/receipts", lost), (200, {"applied": False, "why": "unknown_behavior"}))
        self.assertFalse(self.server.body_state.known)
        self.request("POST", "/behavior/body_state", dict(STATE, rev=2))
        self.assertTrue(self.server.body_state.known)
        self.assertEqual(len(self.events("body.state")), 2)

    def test_her_own_way_over_the_ground_says_nothing_new_but_is_kept(self):
        stage = {"x_m": 0.4, "depth_m": 0, "near_m": -0.6, "far_m": 4.9, "width_m": 3.8, "z0_m": 3.1, "least_m": 0.1}
        for rev, depth in ((1, 0), (2, 1.5)):
            state = dict(STATE, rev=rev, places=dict(PLACES, stage=dict(stage, depth_m=depth)))
            self.request("POST", "/behavior/body_state", state)
        self.assertEqual(len(self.events("body.state")), 1)
        self.assertEqual(self.server.spatial.motion_stage(),
                         {"x": 0.4, "depth": 1.5, "near": -0.6, "far": 4.9, "width": 3.8, "z0": 3.1, "least": 0.1})

    def test_a_loss_seen_before_the_latest_body_state_leaves_it(self):
        self.request("POST", "/behavior/body_state", dict(STATE, at_ms=5000, holder="drag", blocks=["dragging"]))
        late = {"behavior_id": "b-unknown-1", "phase": "cancelled", "reason": "connection_lost", "at_ms": 4000,
                "turn_generation": self.server.turn_generation}
        self.request("POST", "/behavior/receipts", late)
        self.assertEqual(self.server.body_state.holder, "drag")
        self.request("POST", "/behavior/receipts", dict(late, at_ms=6000))
        self.assertFalse(self.server.body_state.known)

    def test_a_character_switch_makes_the_body_state_unknown(self):
        self.request("POST", "/behavior/body_state", dict(STATE, holder="drag", blocks=["dragging"]))
        self.server.spatial.cancel_all("character_switch")
        self.assertFalse(self.server.body_state.known)

    def test_the_user_s_play_is_over_once_the_body_state_gives_her_body_to_another_holder(self):
        self.assertEqual(self.request("POST", "/behavior/user_play", {"playing": True})[0], 204)
        self.request("POST", "/behavior/body_state", dict(STATE, holder="user", blocks=["user_plays"]))
        self.assertTrue(self.server.spatial.body_taken())
        self.request("POST", "/behavior/body_state", dict(STATE, rev=2, holder=None))  # its ended state got lost
        self.assertFalse(self.server.spatial.body_taken())

    def test_bad_bodies_are_400_and_other_tokens_401_and_change_nothing(self):
        bad_states = [{}, [STATE], dict(STATE, rev=-1), dict(STATE, rev=True), dict(STATE, holder="nobody"),
                      dict(STATE, blocks=["tired"]), dict(STATE, blocks="dragging"), dict(STATE, extra=1),
                      {k: v for k, v in STATE.items() if k != "rev"},
                      dict(STATE, places={k: v for k, v in PLACES.items() if k != "walk"}),
                      dict(STATE, places=dict(PLACES, walk=dict(WALK, free_left="9"))),
                      dict(STATE, places=dict(PLACES, window_tops=[dict(PLACES["window_tops"][0], why="")])),
                      dict(STATE, places=dict(PLACES, edges=[dict(PLACES["edges"][0], side="top")])),
                      dict(STATE, facing_yaw="90"), dict(STATE, facing_yaw=True), dict(STATE, facing_yaw=None)]
        for body in bad_states:
            with self.subTest(body=body):
                status, reply = self.request("POST", "/behavior/body_state", body)
                # the route's schema refuses a wrong shape, the route the bounds it cannot say
                self.assertEqual((status, reply["error"] in ("invalid_payload", "invalid_body_state")), (400, True), reply)
        bad_actions = [{}, dict(ACTION, kind="fly"), dict(ACTION, phase="running"), dict(ACTION, behavior_id=""),
                       dict(ACTION, window_id="7"), dict(ACTION, from_x="1"), dict(ACTION, extra=1),
                       {k: v for k, v in ACTION.items() if k != "to_x"}]
        for body in bad_actions:
            with self.subTest(body=body):
                status, reply = self.request("POST", "/behavior/body_action", body)
                # the route's schema refuses a wrong shape, the route the bounds it cannot say
                self.assertEqual((status, reply["error"] in ("invalid_payload", "invalid_body_action")), (400, True), reply)
        for token in (None, HOOK, EVENTS):
            self.assertEqual(self.request("POST", "/behavior/body_state", STATE, token=token)[0], 401)
            self.assertEqual(self.request("POST", "/behavior/body_action", ACTION, token=token)[0], 401)
        self.assertFalse(self.server.body_state.known)
        self.assertEqual(self.events("body.state", "motion.core"), [])


if __name__ == "__main__":
    unittest.main()
