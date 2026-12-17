"""Her seat at the card table: a started game opens the table room over /feed, each step sends the whole table as C1
`cards`, and leaving or the game's end closes the room; nothing goes out while card_game is off or she is hidden."""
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
from infra.store import open_store
from play.seat import Seat
from play.table import Table
from test_play_director import Timers
from test_plugin_routes import request
from traces.trace_store import TraceStore

OPEN = {"open": "cardtable", "station": "cards", "stage": "band"}
DEALS = ("playcard_deal_self", "playcard_deal_out")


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


class SeatRouteTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        server.card_table = Table(random.Random(7))
        self.server = server
        self.addCleanup(server.server_close)
        db = Path(tempfile.mkdtemp()) / "trace.sqlite3"
        self.addCleanup(shutil.rmtree, db.parent)
        server.trace = TraceStore(open_store(db), producer_epoch=server.registry.epoch)
        self.addCleanup(server.trace.db.close)
        self.timers = Timers()
        play_api.director(server, timer=self.timers)
        self.played = []

    def call(self, method, path, body=None):
        return request(self.server, method, path, body)

    def rooms(self):
        return [item["data"] for item in self.server.feed.since(0) if item["event"] == "room"]

    def cards(self):
        return [i for i in self.server.registry.intents_since(0) if i["event"] == "cards"]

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

    def test_a_scripted_game_opens_the_table_sends_each_step_s_cards_and_closes_it(self):
        support.enable_plugins(self, "card_game")
        game = self.step("/play/blackjack/start")
        self.assertEqual(len(self.rooms()), 1)
        self.assertEqual({k: v for k, v in self.rooms()[0].items() if k not in ("seq", "request_id")}, OPEN)
        start = self.cards()
        self.assertEqual(len(start), 1)
        self.assertEqual(({row["place"] for row in start[0]["cards"]}, start[0]["deal"]), ({"deck"}, None))
        dealt = []  # (side, card) of every deal of the game, in order
        while game["phase"] != "game_over":
            action = "stand" if "stand" in game["legal_actions"] and game["sides"]["user"]["points"] >= 15 \
                else game["legal_actions"][0]
            game = self.step("/play/blackjack/act", {"action": action})
            dealt += [(e["side"], e["card"]) for e in game["events"] if e["type"] == "deal"]
        sent = self.cards()
        for item in sent:
            self.assertEqual(c1.check_message(item), [], item)
            self.assertLessEqual(len(item["cards"]), 64)
        deals = [item["deal"] for item in sent if item["deal"] is not None]
        self.assertEqual(len(deals), len(dealt))
        for deal, (side, card) in zip(deals, dealt):
            if side == "character":
                self.assertEqual(deal, {"id": card["suit"][0] + str(card["rank"]), "action": "playcard_deal_self",
                                        "to": "her"})
            else:
                self.assertEqual((deal["id"][0], deal["action"], deal["to"]), ("u", "playcard_deal_out", "user"))
        for item in sent:  # her cards on the table are her hand in order, face up
            her = sorted((row for row in item["cards"] if row["place"] == "her"), key=lambda row: row["order"])
            self.assertEqual([row["order"] for row in her], list(range(len(her))))
            self.assertTrue(all(row["face"] == "up" for row in her))
        self.assertEqual(sum(item["deal"] is None and {r["place"] for r in item["cards"]} == {"deck"} for item in sent),
                         game["round"])  # each round starts with every card in the deck
        self.assertEqual(sum(any(r["place"] == "gone" for r in item["cards"]) for item in sent), game["round"])
        rooms = self.rooms()
        self.assertEqual((len(rooms), {k: v for k, v in rooms[-1].items() if k not in ("seq", "request_id")}),
                         (2, {"close": True}))
        self.assertEqual([(e["attrs"]["room"], e["attrs"]["reason"]) for e in self.traced("scene.room")],
                         [("cardtable", "start"), (None, "game_end")])
        self.assertEqual(len(self.traced("table.cards")), len(sent))
        self.assertEqual(self.server.trace_errors, 0)

    def test_leave_closes_the_table_and_the_receipt_seats_her_for_the_deal_actions(self):
        support.enable_plugins(self, "card_game")
        self.motion(*DEALS)
        self.step("/play/blackjack/start")
        self.step("/play/blackjack/act", {"action": "hit"})
        self.assertEqual(self.played, [])  # the renderer has not confirmed the table yet
        opened = self.rooms()[0]
        receipt = {"request_id": opened["request_id"], "seq": opened["seq"], "ok": True}
        self.assertEqual(self.call("POST", "/play/blackjack/receipts", receipt), (200, {"applied": True}))
        self.assertEqual(self.call("POST", "/play/blackjack/receipts", receipt), (200, {"applied": False}))
        self.assertEqual(self.call("POST", "/play/blackjack/receipts", {"request_id": "x"})[0], 400)
        self.step("/play/blackjack/start")
        self.step("/play/blackjack/act", {"action": "hit"})
        self.assertEqual(sorted(self.played), sorted(DEALS))
        self.assertEqual(len(self.rooms()), 1)  # a new game at the open table opens nothing
        self.step("/play/blackjack/leave")
        self.assertEqual(self.rooms()[-1]["close"], True)
        self.assertEqual([e["attrs"]["reason"] for e in self.traced("scene.room")], ["start", "leave"])

    def test_a_character_without_the_deal_rows_still_moves_the_cards(self):
        support.enable_plugins(self, "card_game")
        self.motion("wave")
        self.step("/play/blackjack/start")
        opened = self.rooms()[0]
        self.call("POST", "/play/blackjack/receipts", {"request_id": opened["request_id"], "seq": opened["seq"], "ok": True})
        self.step("/play/blackjack/act", {"action": "hit"})
        self.assertEqual(self.played, [])
        self.assertEqual(len([i for i in self.cards() if i["deal"] is not None]), 2)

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


if __name__ == "__main__":
    unittest.main()
