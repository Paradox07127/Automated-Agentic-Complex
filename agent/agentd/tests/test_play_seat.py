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
from infra.store import open_store
from play.director import RAISE_HAND
from play.seat import Seat
from play.table import Table
from test_play_director import Timers
from test_plugin_routes import request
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
        self.seat = Seat(self.sent.append, self.traced.append, lambda: self.shown, enabled=lambda: self.on,
                         hold=lambda held: None)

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
        self.assertEqual([(e["attrs"]["room"], e["attrs"]["reason"]) for e in self.traced("cardtable.room")],
                         [("cardtable", "start"), (None, "game_end")])
        self.assertEqual(len(self.traced("table.cards")), len(sent))
        self.assertEqual(self.server.trace_errors, 0)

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
        self.assertEqual([e["attrs"]["reason"] for e in self.traced("cardtable.room")], ["start", "leave"])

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

    def test_an_open_the_shell_never_answers_leaves_the_game_at_its_deadline(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start")
        [deadline] = self.opens.made
        deadline.fn(*deadline.args)
        self.assertEqual((self.server.card_table.game, self.causes()), (None, ["leave"]))
        self.assertEqual([{k: v for k, v in data.items() if k not in ("seq", "request_id")} for data in self.rooms()],
                         [OPEN, {"close": True}])
        rooms = self.traced("cardtable.room")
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


if __name__ == "__main__":
    unittest.main()
