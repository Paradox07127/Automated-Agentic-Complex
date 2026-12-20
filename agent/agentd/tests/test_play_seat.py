"""Her seat at the card table: a started game opens the table room over /feed, each step sends the whole table as C1
`cards` with a null deal, and leaving or the game's end closes the room; nothing goes out while card_game is off or she is
hidden. Her package keeps its deal rows, which the table no longer plays."""
import json
from pathlib import Path
import random
import shutil
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support
import c1
from api import play as play_api
from daemon.agentd_server import AgentdServer
from infra import plugins
from infra.secrets import MemorySecrets
from infra.store import open_store
from motion.chooser import MotionChooser
from motion.performer import Performer
from motion.settings import MotionSettings
from observation import spatial
from play.blackjack import CHOICE_S
from play.director import RAISE_HAND
from play.seat import Seat
from play.table import Table
from test_play_director import Timers
from test_play_raise_hand import CLIP, package
from test_plugin_routes import request
from test_spatial import PACK, SpatialCase
from traces.trace_format import validate_event
from traces.trace_store import TraceStore

OPEN = {"open": "cardtable", "station": "cards", "stage": "band"}
DEALS = ("playcard_deal_self", "playcard_deal_out")  # her package's deal rows


def next_step(game):
    """(path, body) of the user's next step: stand from 15, finish shopping, a choice's default."""
    if game["phase"] == "shop" and game["pending"] is None:
        return "/play/blackjack/shop", {"action": "finish"}
    if game["pending"] is not None:
        kind = game["pending"]["kind"]
        return "/play/blackjack/shop", {"action": "pick", "choice": {"rewind": "keep", "peek": 0, "suit": "hearts"}.get(kind)}
    action = "stand" if "stand" in game["legal_actions"] and game["sides"]["user"]["points"] >= 15 \
        else game["legal_actions"][0]
    return "/play/blackjack/act", {"action": action}


class SeatTest(unittest.TestCase):
    def setUp(self):
        self.sent, self.traced, self.on, self.shown = [], [], True, True
        self.seat = Seat(self.sent.append, self.traced.append, lambda: self.shown, enabled=lambda: self.on)

    def test_it_opens_once_and_closes_once(self):
        self.seat.open_table()
        self.seat.open_table()
        self.seat.close_table("leave")
        self.seat.close_table("leave")
        self.assertEqual([{k: v for k, v in data.items() if k != "request_id"} for data in self.sent], [OPEN, {"close": True}])
        self.assertEqual([(a["room"], a["station"], a["reason"]) for a in self.traced],
                         [("cardtable", "cards", "start"), (None, None, "leave")])
        self.assertEqual([a["request_id"] for a in self.traced], [data["request_id"] for data in self.sent])

    def test_only_an_ok_receipt_seats_her_and_a_failed_open_leaves_it_closed(self):
        self.seat.open_table()
        opened = self.sent[-1]["request_id"]
        self.assertFalse(self.seat.seated())
        self.assertTrue(self.seat.receipt({"request_id": opened, "seq": 1, "ok": True}))
        self.assertTrue(self.seat.seated())
        self.assertFalse(self.seat.receipt({"request_id": opened, "seq": 1, "ok": True}))
        self.seat.close_table("game_end")
        self.assertFalse(self.seat.seated())
        self.seat.open_table()
        self.assertTrue(self.seat.receipt({"request_id": self.sent[-1]["request_id"], "seq": 3, "ok": False,
                                           "reason": "no_capability"}))
        self.seat.close_table("leave")
        self.assertEqual(len(self.sent), 3)

    def test_the_table_holds_her_body_from_its_opening_until_it_closes_or_fails(self):
        held = []
        seat = Seat(self.sent.append, self.traced.append, lambda: True, enabled=lambda: True, hold=held.append)
        seat.open_table()
        seat.open_table()
        seat.receipt({"request_id": self.sent[-1]["request_id"], "seq": 1, "ok": True})
        seat.close_table("game_end")
        seat.close_table("leave")
        seat.open_table()
        seat.receipt({"request_id": self.sent[-1]["request_id"], "seq": 3, "ok": False, "reason": "busy"})
        self.assertEqual(held, [True, False, True, False])

    def test_hiding_her_closes_at_once(self):
        self.seat.open_table()
        self.seat.close_table("hidden")
        self.assertEqual((self.sent[-1]["close"], self.traced[-1]["reason"]), (True, "hidden"))

    def test_nothing_opens_with_the_plugin_off_or_while_she_is_hidden(self):
        self.on = False
        self.seat.open_table()
        self.on, self.shown = True, False
        self.seat.open_table()
        self.seat.close_table("leave")
        self.assertEqual((self.sent, self.traced), ([], []))

    def test_on_open_hears_the_open_s_receipt_or_a_close_before_it_once(self):
        heard = []
        self.assertTrue(self.seat.open_table(heard.append))
        self.assertTrue(self.seat.open_table(heard.append))  # the open still waits for its receipt
        self.seat.receipt({"request_id": self.sent[-1]["request_id"], "seq": 1, "ok": True})
        self.assertFalse(self.seat.open_table(heard.append))
        self.seat.close_table("leave")
        self.seat.open_table(heard.append)
        self.seat.receipt({"request_id": self.sent[-1]["request_id"], "seq": 3, "ok": False, "reason": "timeout"})
        self.seat.open_table(heard.append)
        self.seat.close_table("hidden")
        self.seat.receipt({"request_id": self.sent[-2]["request_id"], "seq": 5, "ok": True})
        self.assertEqual(heard, [True, False, False])
        self.on = False
        self.assertFalse(self.seat.open_table())

    def test_an_open_never_answered_closes_at_its_deadline(self):
        timers, heard, held = Timers(), [], []
        seat = Seat(self.sent.append, self.traced.append, lambda: True, enabled=lambda: True, hold=held.append,
                    timer=timers)
        seat.open_table(heard.append)
        [deadline] = timers.made
        deadline.fn(*deadline.args)
        self.assertEqual((self.sent[-1].get("close"), self.traced[-1]["reason"]), (True, "timeout"))
        self.assertEqual((heard, held, seat.seated()), ([False], [True, False], False))

    def test_a_receipt_before_the_deadline_keeps_the_table_open(self):
        timers, heard, held = Timers(), [], []
        seat = Seat(self.sent.append, self.traced.append, lambda: True, enabled=lambda: True, hold=held.append,
                    timer=timers)
        seat.open_table(heard.append)
        seat.receipt({"request_id": self.sent[-1]["request_id"], "seq": 1, "ok": True})
        [deadline] = timers.made
        deadline.fn(*deadline.args)
        self.assertEqual((len(self.sent), heard, held, seat.seated()), (1, [True], [True], True))


class SeatRouteTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI, tick_interval=3600)
        server.server_port = 48810
        self.turns = Timers()  # the table's turn timers
        server.card_table = Table(random.Random(7), timer=self.turns)
        self.server = server
        self.addCleanup(server.server_close)
        db = Path(tempfile.mkdtemp()) / "trace.sqlite3"
        self.addCleanup(shutil.rmtree, db.parent)
        server.trace = TraceStore(open_store(db), producer_epoch=server.registry.epoch)
        self.addCleanup(server.trace.db.close)
        self.timers = Timers()
        play_api.director(server, timer=self.timers)
        self.opens = Timers()  # the deadlines of the table's opens
        play_api.seat(server, timer=self.opens)
        self.played = []

    def call(self, method, path, body=None):
        return request(self.server, method, path, body)

    def rooms(self):
        return [item["data"] for item in self.server.feed.since(0) if item["event"] == "room"]

    def cards(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "cards"]

    def traced(self, *kinds):
        rows = self.server.trace.db.execute("SELECT event FROM trace_events ORDER BY id").fetchall()
        return [e for e in (json.loads(row[0]) for row in rows) if e["kind"] in kinds]

    def motion(self, *rows):
        self.server.motion = SimpleNamespace(motions=lambda: [{"id": row} for row in rows],
                                             play_action=lambda action, **_: self.played.append(action))

    def step(self, path, body=None):
        status, answer = self.call("POST", path, body)
        self.assertEqual(status, 200, answer)
        self.timers.run()
        self.timers.made.clear()
        return answer["game"]

    def summary_ends(self):
        """The table's timer of the settled round's summary fires; the director's beats it starts are run."""
        [timer] = [t for t in self.turns.made if t.started and not t.cancelled]
        timer.cancelled = True
        timer.fn(*timer.args)
        self.timers.run()
        self.timers.made.clear()
        return self.call("GET", "/play/blackjack")[1]["game"]

    def receipt(self, ok=True):
        """The shell's receipt of the table's open; the director's beats it starts are run."""
        opened = self.rooms()[0]
        answer = self.call("POST", "/play/blackjack/receipts", {"request_id": opened["request_id"], "seq": opened["seq"],
                                                                 "ok": ok, **({} if ok else {"reason": "timeout"})})
        self.timers.run()
        self.timers.made.clear()
        return answer

    def causes(self):
        return [item["data"]["cause"] for item in self.server.feed.since(0) if item["event"] == "blackjack"]

    def armed(self):
        return [t.interval for t in self.turns.made if t.started and not t.cancelled]

    def test_the_first_round_starts_once_the_open_s_receipt_says_she_sits(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start")
        self.assertEqual(len(self.rooms()), 1)
        self.assertEqual((self.cards(), self.traced("table.cards"), self.causes(), self.armed()), ([], [], [], []))
        self.assertEqual(self.receipt(), (200, {"applied": True}))
        self.assertEqual(len(self.cards()), 3)  # the round's start and each side's forced card
        self.assertEqual(self.causes(), ["start"])
        self.assertEqual(self.armed(), [CHOICE_S])

    def test_a_failed_open_leaves_the_game(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start")
        self.assertEqual(self.receipt(ok=False), (200, {"applied": True}))
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))
        self.assertEqual((self.causes(), self.cards(), self.armed()), (["leave"], [], []))
        self.assertEqual(len(self.rooms()), 1)  # the table never opened, nothing to close

    def test_a_scripted_game_opens_the_table_sends_each_step_s_cards_and_closes_it(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start")
        self.assertEqual(len(self.rooms()), 1)
        self.assertEqual({k: v for k, v in self.rooms()[0].items() if k not in ("seq", "request_id")}, OPEN)
        self.receipt()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        start = self.cards()
        self.assertEqual(len(start), 3)  # the round's start and each side's forced card
        self.assertEqual(({row["place"] for row in start[0]["cards"]}, start[0]["deal"]), ({"deck_her", "deck_user"}, None))
        # Every draw and discard of the game, in order: each sends one table.
        drawn = [(e["type"], e["side"], e["card"]) for e in game["events"] if e["type"] in ("draw", "discard")]
        while game["phase"] != "game_over":
            game = self.summary_ends() if game["phase"] == "round_over" else self.step(*next_step(game))
            drawn += [(e["type"], e["side"], e["card"]) for e in game["events"] if e["type"] in ("draw", "discard")]
        sent = self.cards()
        for item in sent:
            self.assertEqual(c1.check_message(item), [], item)
            self.assertLessEqual(len(item["cards"]), 64)
            self.assertIsNone(item["deal"])
        self.assertEqual(len(sent), len(drawn) + 2 * game["round"])  # each draw or discard, and each round's start and end
        tables = iter(item for item in sent if {r["place"] for r in item["cards"]} != {"deck_her", "deck_user"})
        for kind, side, card in drawn:  # each draw's table has the card at its side's place
            places = {row["id"]: row["place"] for row in next(tables)["cards"]}
            if kind == "discard":
                continue
            if side == "character":
                self.assertEqual(places[card["suit"][0] + str(card["rank"])], "hand_her")
            else:
                self.assertIn("hand_user", places.values())
        for item in sent:  # her cards on the table are her hand in order, face up
            her = sorted((row for row in item["cards"] if row["place"] == "hand_her"), key=lambda row: row["order"])
            self.assertEqual([row["order"] for row in her], list(range(len(her))))
            self.assertTrue(all(row["face"] == "up" for row in her))
        rooms = self.rooms()
        self.assertEqual((len(rooms), {k: v for k, v in rooms[-1].items() if k not in ("seq", "request_id")}),
                         (2, {"close": True}))
        self.assertEqual([(e["attrs"]["room"], e["attrs"]["reason"]) for e in self.traced("scene.room")],
                         [("cardtable", "start"), (None, "game_end")])
        self.assertEqual(len(self.traced("table.cards")), len(sent))
        self.assertEqual(self.server.trace_errors, 0)

    def test_leave_closes_the_table_and_the_receipt_seats_her_for_her_raise_of_a_hand(self):
        support.enable_plugins(self, "card_game")
        self.motion(*DEALS, RAISE_HAND)
        self.step("/play/blackjack/start")
        self.assertEqual(self.played, [])  # the renderer has not confirmed the table yet
        self.assertEqual(self.receipt(), (200, {"applied": True}))
        self.assertEqual(self.receipt(), (200, {"applied": False}))
        self.assertEqual(self.call("POST", "/play/blackjack/receipts", {"request_id": "x"})[0], 400)
        self.step("/play/blackjack/act", {"action": "hit"})
        self.assertEqual(self.played, [RAISE_HAND, RAISE_HAND])  # her forced card and her first draw; no deal
        self.step("/play/blackjack/start")
        self.step("/play/blackjack/act", {"action": "hit"})
        self.assertEqual(self.played, [RAISE_HAND] * 4)  # a new game at the open table starts at once
        self.assertEqual(len(self.rooms()), 1)  # a new game at the open table opens nothing
        self.step("/play/blackjack/leave")
        self.assertEqual(self.rooms()[-1]["close"], True)
        self.assertEqual([e["attrs"]["reason"] for e in self.traced("scene.room")], ["start", "leave"])

    def test_a_character_without_the_raise_row_still_moves_the_cards(self):
        support.enable_plugins(self, "card_game")
        self.motion("wave")
        self.step("/play/blackjack/start")
        self.receipt()
        before = len(self.cards())
        self.step("/play/blackjack/act", {"action": "hit"})
        self.assertEqual(self.played, [])
        self.assertEqual([i["deal"] for i in self.cards()[before:]], [None, None])

    def test_card_game_off_publishes_and_schedules_nothing(self):
        with patch.dict(plugins.resolved, card_game=False):
            for path, body in (("/play/blackjack/start", None), ("/play/blackjack/act", {"action": "hit"}),
                               ("/play/blackjack/leave", None),
                               ("/play/blackjack/receipts", {"request_id": "0" * 16, "seq": 1, "ok": True})):
                self.assertEqual(self.call("POST", path, body), (409, {"error": "plugin_off", "plugin": "card_game"}))
        self.assertEqual((self.server.feed.since(0), self.server.registry.intents_since(0), self.timers.made), ([], [], []))
        self.assertEqual(self.traced("scene.room", "table.cards"), [])

    def test_a_hidden_character_gets_no_events(self):
        support.enable_plugins(self, "card_game")
        self.server.avatar["visible"] = False
        self.step("/play/blackjack/start")
        self.step("/play/blackjack/act", {"action": "hit"})
        self.assertEqual((self.rooms(), self.cards(), self.timers.made), ([], [], []))
        self.assertEqual(self.traced("scene.room", "table.cards"), [])

    def test_hiding_her_mid_game_closes_the_table(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start")
        self.server.set_avatar(False, "user")
        self.assertEqual([{k: v for k, v in data.items() if k not in ("seq", "request_id")} for data in self.rooms()],
                         [OPEN, {"close": True}])
        self.assertEqual((self.server.card_table.game, self.causes()), (None, ["leave"]))  # hidden before she sat

    def test_hiding_her_at_her_seat_leaves_the_game_and_its_pending_beats(self):
        support.enable_plugins(self, "card_game")
        self.motion(*DEALS, RAISE_HAND)
        self.step("/play/blackjack/start")
        self.receipt()
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "hit"})[0], 200)
        self.assertTrue(any(t.started and not t.cancelled for t in self.timers.made))  # beats still to come
        self.server.set_avatar(False, "user")
        sent = len(self.server.registry.intents_since(0))
        self.timers.run()
        self.assertEqual((self.server.card_table.game, self.causes()[-1], self.armed()), (None, "leave", []))
        self.assertEqual(len(self.server.registry.intents_since(0)), sent)

    def left_by_switch(self):
        """The game is gone, its leave went out once and the table room was closed."""
        self.assertEqual((self.server.card_table.game, self.causes(), self.armed()), (None, ["start", "leave"], []))
        self.assertEqual([{k: v for k, v in data.items() if k not in ("seq", "request_id")} for data in self.rooms()],
                         [OPEN, {"close": True}])
        self.assertEqual([e["attrs"]["reason"] for e in self.traced("scene.room")], ["start", "leave"])

    def test_switching_her_to_another_character_leaves_the_game(self):
        support.enable_plugins(self, "card_game")
        self.server.character = "aster"
        self.step("/play/blackjack/start")
        self.receipt()
        self.assertTrue(self.server.set_character("birch"))
        self.left_by_switch()

    def test_preparing_a_character_switch_leaves_the_game(self):
        support.enable_plugins(self, "card_game")
        self.server.character = "aster"
        self.step("/play/blackjack/start")
        self.receipt()
        status, opened = self.server.prepare_switch("birch")
        self.assertEqual(status, 200, opened)
        self.left_by_switch()
        self.assertEqual(self.server.commit_switch(opened["switch_id"])[0], 200)
        self.assertEqual(self.causes(), ["start", "leave"])

    def test_a_game_started_while_a_switch_is_open_is_left_at_its_commit(self):
        support.enable_plugins(self, "card_game")
        self.server.character = "aster"
        status, opened = self.server.prepare_switch("birch")
        self.assertEqual(status, 200, opened)
        self.step("/play/blackjack/start")
        self.receipt()
        self.assertEqual(self.server.commit_switch(opened["switch_id"])[0], 200)
        self.left_by_switch()

    def test_a_receipt_that_lands_before_the_start_route_returns_begins_the_game(self):
        support.enable_plugins(self, "card_game")
        opened = Seat.open_table

        def answered_at_once(seat, *args):  # the shell's receipt is handled as soon as the seat lets go of its lock
            waiting = opened(seat, *args)
            room = self.rooms()[-1]
            seat.receipt({"request_id": room["request_id"], "seq": room["seq"], "ok": True})
            return waiting
        with patch.object(Seat, "open_table", answered_at_once):
            self.step("/play/blackjack/start")
        self.assertEqual((self.causes(), self.armed()), (["start"], [CHOICE_S]))

    def test_an_open_the_shell_never_answers_leaves_the_game_at_its_deadline(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start")
        [deadline] = self.opens.made
        deadline.fn(*deadline.args)
        self.assertEqual((self.server.card_table.game, self.causes()), (None, ["leave"]))
        self.assertEqual([{k: v for k, v in data.items() if k not in ("seq", "request_id")} for data in self.rooms()],
                         [OPEN, {"close": True}])
        rooms = self.traced("scene.room")
        self.assertEqual([e["attrs"]["reason"] for e in rooms], ["start", "timeout"])
        self.assertEqual([validate_event(e) for e in rooms], [[], []])
        self.assertEqual(self.server.trace_errors, 0)

    def test_a_step_older_than_the_last_one_published_is_dropped(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start")
        self.receipt()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        play_api._stepped(self.server, {"game": game}, "turn", 1000)
        play_api._stepped(self.server, {"game": {**game, "phase": "game_over"}}, "turn", 999)
        self.assertEqual(self.causes(), ["start", "turn"])
        self.assertEqual((self.server.card_seat.seated(), len(self.rooms())), (True, 1))


class Handler:
    """The route's view of one request."""
    def __init__(self, server, body=None):
        self.server, self.body, self.answer = server, body, None

    def _json(self, status, body):
        self.answer = (status, body)

    def body_or_none(self):
        return self.body


class SeatedBodyTest(SpatialCase):
    """A game at the open table: her body plays the table's own actions and nothing of the desktop's motion chooser, whose
    loop the renderer's station replaces as it seats her; once the table closes the chooser has her body again."""

    def setUp(self):
        super().setUp()
        support.enable_plugins(self, "card_game")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        state = Path(tmp.name)
        pkg = package(state / "pkg", [{"id": row, "section": "react", "clips": [CLIP], "default_enabled": False}
                                      for row in (*DEALS, RAISE_HAND)])
        self.rooms, self.timers, self.turns, self.opened = [], Timers(), Timers(), None
        self.server = SimpleNamespace(
            card_table=Table(random.Random(7), timer=self.turns), spatial=self.spatial, avatar={"visible": True}, character=None,
            registry=self.registry, feed=SimpleNamespace(publish=lambda event, data: event == "room" and self.rooms.append(data)),
            turn_generation=self.generation,
            _trace=lambda kind, trace_id, attrs=None, **_: None,
            motion=Performer(MotionSettings(state, MemorySecrets()), self.registry.publish_event, lambda: pkg, state / "cache",
                             offer=self.spatial.offer, trace=lambda kind, trace_id, **fields: None))
        play_api.director(self.server, timer=self.timers)
        self.spatial.use_motion(MotionChooser(PACK))

    def flush(self):
        SpatialCase.flush(self)
        if self.opened is None:
            return
        # the renderer's station plays her seat over any clip of agentd's, as it did over her standing dialog loop
        for behavior_id in [i for i, m in self.unity.items() if "clip" in m]:
            if behavior_id in self.unity:  # a receipt's own flush may have ended it
                self.receipt(behavior_id, "cancelled", "replaced")

    def run_clock(self, seconds):
        for _ in range(round(seconds / spatial.MOTION_WAKE)):
            self.now += spatial.MOTION_WAKE
            self.spatial.motion_step()
            self.flush()

    def post(self, path, body=None):
        h = Handler(self.server, body)
        play_api.route(h, "POST", path)
        self.assertEqual(h.answer[0], 200, h.answer)
        self.beats()
        return h.answer[1]

    def summary_ends(self):
        """The table's timer of the settled round's summary fires."""
        [timer] = [t for t in self.turns.made if t.started and not t.cancelled]
        timer.cancelled = True
        timer.fn(*timer.args)
        self.beats()
        return self.server.card_table.view()

    def beats(self):
        self.flush()
        for timer in sorted(self.timers.made, key=lambda t: t.interval):  # each later beat a second apart
            self.run_clock(1)
            if timer.started and not timer.cancelled:
                timer.fn(*timer.args)
            self.flush()
        self.timers.made.clear()

    def test_a_game_in_progress_plays_only_the_table_s_own_actions(self):
        self.run_clock(5)
        self.assertTrue([m for m in self.sent if "clip" in m], "her desktop loop plays before the game")
        game = self.post("/play/blackjack/start")["game"]
        self.opened = len(self.sent)
        [room] = self.rooms
        self.post("/play/blackjack/receipts", {"request_id": room["request_id"], "seq": 1, "ok": True})
        while game["phase"] != "game_over":
            self.run_clock(4)
            game = (self.summary_ends() if game["phase"] == "round_over" else self.post(*next_step(game)))["game"]
        seated, closed, self.opened = self.sent[self.opened:], len(self.sent), None
        self.assertEqual(self.rooms[-1]["close"], True)
        table =[m for m in seated if m["type"] == "perform" and "action" in m]
        self.assertEqual([m for m in seated if m not in table], [], "nothing of the desktop's goes out at the table")
        self.assertEqual({m["action"]["id"] for m in table}, {RAISE_HAND})
        for behavior_id in [i for i, m in self.unity.items() if "action" in m]:  # the renderer plays the last raise out
            self.receipt(behavior_id, "completed")
        self.run_clock(5)
        self.assertTrue([m for m in self.sent[closed:] if "clip" in m], "the chooser's loop plays again after the table")
        self.assertValid()


if __name__ == "__main__":
    unittest.main()
