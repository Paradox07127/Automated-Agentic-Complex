"""The renderer's body_state and body_action (POST /behavior/body_state, /behavior/body_action): agentd keeps the latest
body_state until the renderer is lost, traces each new one as an input and each body_action as received, and a receipt's
detail stays with its receipt."""
import json
from pathlib import Path
import shutil
import tempfile
import threading
import unittest

import support  # noqa: F401

import c1  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.body_state import BodyState  # noqa: E402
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


class BodyStateStoreTest(unittest.TestCase):
    def test_unknown_until_the_first_state_and_again_once_lost(self):
        body = BodyState()
        self.assertEqual((body.known, body.holder, body.blocks, body.places), (False, None, [], None))
        self.assertTrue(body.update(dict(STATE, holder="walk", blocks=["dragging"])))
        self.assertEqual((body.known, body.holder, body.blocks, body.places), (True, "walk", ["dragging"], PLACES))
        body.lost()
        self.assertEqual((body.known, body.holder, body.blocks, body.places), (False, None, [], None))

    def test_a_state_is_new_when_more_than_its_rev_and_time_changed(self):
        body = BodyState()
        self.assertTrue(body.update(STATE))
        self.assertFalse(body.update(dict(STATE, rev=2, at_ms=STATE["at_ms"] + 250)))
        self.assertTrue(body.update(dict(STATE, rev=3, holder="local")))
        self.assertTrue(body.update(dict(STATE, rev=4, holder="local", places=dict(PLACES, floor_seat=False))))
        body.lost()
        self.assertTrue(body.update(dict(STATE, rev=4, holder="local", places=dict(PLACES, floor_seat=False))))

    def test_walk_alone_is_no_new_state_but_is_kept(self):
        body = BodyState()
        self.assertTrue(body.update(STATE))
        swayed = dict(STATE, rev=2, places=dict(PLACES, walk=dict(WALK, free_left=313, right_pt=1469)))
        self.assertFalse(body.update(swayed))
        self.assertEqual(body.places["walk"], swayed["places"]["walk"])
        self.assertTrue(body.update(dict(STATE, rev=3, places=dict(PLACES, floor_seat=False, walk=WALK))))


class ReceiptDetailTest(unittest.TestCase):
    RECEIPT = {"event": "receipt", "behavior_id": "b-1", "phase": "rejected", "reason": "busy", "at_ms": 1,
               "turn_generation": 0}

    def test_a_receipt_may_carry_a_non_empty_detail(self):
        self.assertEqual(c1.check_message(dict(self.RECEIPT, detail="local_holds")), [])
        self.assertEqual(c1.check_message(dict(self.RECEIPT, phase="blocked", reason="no_room", detail="hold_phase")), [])
        for detail in ("", None, 3):
            self.assertTrue(c1.check_message(dict(self.RECEIPT, detail=detail)), detail)

    def test_the_new_cancel_reasons_are_valid(self):
        for reason in ("attention", "user_touch", "point_at", "give_way", "replaced"):
            self.assertEqual(c1.check_message(dict(self.RECEIPT, phase="cancelled", reason=reason)), [], reason)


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

    def test_the_latest_body_state_is_kept_and_each_new_one_traced_as_an_input(self):
        self.assertFalse(self.server.body_state.known)
        self.assertEqual(self.request("POST", "/behavior/body_state", STATE), (204, None))
        self.assertEqual(self.request("POST", "/behavior/body_state", dict(STATE, rev=2, at_ms=9)), (204, None))
        held = dict(STATE, rev=3, holder="drag", blocks=["dragging"])
        self.assertEqual(self.request("POST", "/behavior/body_state", held), (204, None))
        body = self.server.body_state
        self.assertEqual((body.known, body.holder, body.blocks, body.places), (True, "drag", ["dragging"], PLACES))
        traced = self.events("body.state")
        self.assertEqual([e["attrs"] for e in traced], [STATE, held])
        self.assertEqual(self.server.motion_lane.newest, (traced[-1]["trace_id"], traced[-1]["event_id"]))
        self.assertEqual(self.server.trace_errors, 0)

    def test_her_facing_is_kept_and_a_turn_alone_is_no_new_input(self):
        self.assertEqual(self.request("POST", "/behavior/body_state", dict(STATE, facing_yaw=0)), (204, None))
        self.assertEqual(self.request("POST", "/behavior/body_state", dict(STATE, rev=2, facing_yaw=-135.5)), (204, None))
        self.assertEqual(self.server.body_state.facing_yaw, -135.5)
        self.assertEqual([e["attrs"]["facing_yaw"] for e in self.events("body.state")], [0])
        self.request("POST", "/behavior/body_state", dict(STATE, rev=3))
        self.assertIsNone(self.server.body_state.facing_yaw, "a renderer that reports none")

    def test_a_panel_fact_is_traced_with_why_she_did_not_look(self):
        panel = {"panel": "comm", "open": True, "side": "left"}
        self.assertEqual(self.request("POST", "/context/panel", panel), (204, None))
        self.request("POST", "/behavior/body_state", dict(STATE, facing_yaw=180))
        self.assertEqual(self.request("POST", "/context/panel", dict(panel, open=False)), (204, None))
        self.assertEqual([e["attrs"] for e in self.events("motion.panel")],
                         [{**panel, "facing_yaw": None, "look": None, "why": "no_facing"},
                          {**panel, "open": False, "facing_yaw": 180, "look": None, "why": "closed"}])
        for body in ({}, dict(panel, panel=""), dict(panel, open=1), dict(panel, side="above"), dict(panel, extra=1),
                     {k: v for k, v in panel.items() if k != "side"}):
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/context/panel", body), (400, {"error": "invalid_panel"}))
        for token in (None, HOOK, EVENTS):
            self.assertEqual(self.request("POST", "/context/panel", panel, token=token)[0], 401)
        self.assertEqual(len(self.events("motion.panel")), 2)

    def test_each_body_action_is_traced_as_received_and_is_no_input(self):
        self.assertEqual(self.request("POST", "/behavior/body_state", STATE), (204, None))
        newest = self.server.motion_lane.newest
        refused = dict(ACTION, kind="climb", phase="refused", window_id=9, reason="out_of_reach", from_x=None, to_x=None)
        for action in (ACTION, ACTION, refused):
            self.assertEqual(self.request("POST", "/behavior/body_action", action), (204, None))
        self.assertEqual([e["attrs"] for e in self.events("motion.core")], [ACTION, ACTION, refused])
        self.assertEqual(self.server.motion_lane.newest, newest)
        self.assertEqual(self.server.trace_errors, 0)

    def test_a_lost_renderer_makes_the_body_state_unknown(self):
        self.request("POST", "/behavior/body_state", STATE)
        lost = {"behavior_id": "b-unknown-1", "phase": "cancelled", "reason": "connection_lost",
                "at_ms": STATE["at_ms"] + 1, "turn_generation": self.server.turn_generation}
        self.assertEqual(self.request("POST", "/behavior/receipts", lost), (200, {"applied": False, "why": "unknown_behavior"}))
        self.assertFalse(self.server.body_state.known)
        self.request("POST", "/behavior/body_state", dict(STATE, rev=2))
        self.assertTrue(self.server.body_state.known)
        self.assertEqual(len(self.events("body.state")), 2)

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

    def test_a_body_state_waits_for_the_decision_that_holds_the_spatial_lock(self):
        done = []
        with self.server.spatial._lock:
            thread = threading.Thread(target=lambda: done.append(
                self.request("POST", "/behavior/body_state", dict(STATE, holder="drag", blocks=["dragging"]))))
            thread.start()
            thread.join(0.3)
            self.assertEqual((self.server.body_state.holder, self.events("body.state")), (None, []))
        thread.join(5)
        self.assertEqual((done, self.server.body_state.holder), ([(204, None)], "drag"))
        self.assertEqual(len(self.events("body.state")), 1)

    def test_a_receipt_keeps_its_detail(self):
        spatial = self.server.spatial
        spec = {"type": "sit", "target": None, "trigger": {"source": "tick", "event": None}, "display_session": None,
                "turn_id": None, "priority": 1, "channels": ["full_body"], "exit": ["user_drag"], "intensity": 0.5,
                "lifetime": 120}
        spatial._send(spec, self.server.spatial_situation(), spatial.clock())
        behavior_id = next(iter(spatial.active))
        receipt = {"behavior_id": behavior_id, "phase": "rejected", "reason": "busy", "detail": "body_locked:pose",
                   "at_ms": 1, "turn_generation": self.server.turn_generation}
        self.assertEqual(self.request("POST", "/behavior/receipts", receipt), (200, {"applied": True, "why": None}))
        self.assertEqual(spatial.last_receipt["detail"], "body_locked:pose")
        [traced] = self.events("behavior.receipt")
        self.assertEqual((traced["attrs"]["reason"], traced["attrs"]["detail"]), ("busy", "body_locked:pose"))
        self.assertEqual(self.request("POST", "/behavior/receipts", dict(receipt, detail="")),
                         (400, {"error": "invalid_receipt"}))

    def test_diag_shows_the_latest_body_state(self):
        self.assertIsNone(self.request("GET", "/diag/state")[1]["behavior"]["body_state"])
        self.request("POST", "/behavior/body_state", dict(STATE, holder="local", blocks=["local_holds"]))
        shown = self.request("GET", "/diag/state")[1]["behavior"]["body_state"]
        self.assertEqual(shown,
                         {"rev": 1, "holder": "local", "blocks": ["local_holds"], "floor_seat": True,
                          "window_tops": {"usable": 1, "total": 2}, "edges": {"usable": 1, "total": 1}})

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
                self.assertEqual(self.request("POST", "/behavior/body_state", body),
                                 (400, {"error": "invalid_body_state"}))
        bad_actions = [{}, dict(ACTION, kind="fly"), dict(ACTION, phase="running"), dict(ACTION, behavior_id=""),
                       dict(ACTION, window_id="7"), dict(ACTION, from_x="1"), dict(ACTION, extra=1),
                       {k: v for k, v in ACTION.items() if k != "to_x"}]
        for body in bad_actions:
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/behavior/body_action", body),
                                 (400, {"error": "invalid_body_action"}))
        for token in (None, HOOK, EVENTS):
            self.assertEqual(self.request("POST", "/behavior/body_state", STATE, token=token)[0], 401)
            self.assertEqual(self.request("POST", "/behavior/body_action", ACTION, token=token)[0], 401)
        self.assertFalse(self.server.body_state.known)
        self.assertEqual(self.events("body.state", "motion.core"), [])


if __name__ == "__main__":
    unittest.main()
