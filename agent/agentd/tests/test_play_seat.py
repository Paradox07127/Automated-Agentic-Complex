"""Her seat at the card table: a game opens the table room, sends each step's cards and closes it, also when the shell never
answers."""
import random
import unittest
from unittest.mock import patch

import support
import c1_files
from api import play as play_api
from daemon.agentd_server import AgentdServer
from play.table import Table
from test_play_director import Timers
from support import KernelLines, fetch

OPEN = {"open": True}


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


class SeatRouteTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI, tick_interval=3600)
        server.server_port = 48810
        self.turns = Timers()  # the table's turn timers
        server.card_table = Table(random.Random(7), timer=self.turns)
        self.server = server
        support.give_stores(self, server)
        server.character_agent = KernelLines(server)
        self.addCleanup(server.server_close)
        self.timers = Timers()
        play_api.director(server, timer=self.timers)
        self.opens = Timers()  # the deadlines of the table's opens
        play_api.seat(server, timer=self.opens)

    def call(self, method, path, body=None):
        return fetch(self.server, method, path, body)

    def rooms(self):
        return [item["data"] for item in self.server.feed.since(0) if item["event"] == "room"]

    def cards(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "cards"]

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

    def test_a_scripted_game_opens_the_table_sends_each_step_s_cards_and_closes_it(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start", {"players": 2, "level": "easy"})
        self.assertEqual(len(self.rooms()), 1)
        self.assertEqual({k: v for k, v in self.rooms()[0].items() if k not in ("seq", "request_id")}, OPEN)
        opened = self.rooms()[0]  # the shell's receipt of the open starts the game
        self.call("POST", "/play/blackjack/receipts", {"request_id": opened["request_id"], "seq": opened["seq"], "ok": True})
        self.timers.run()
        self.timers.made.clear()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        start = self.cards()
        self.assertEqual(len(start), 3)  # the round's start and each side's forced card
        self.assertEqual({row["place"] for row in start[0]["cards"]}, {"deck_her", "deck_user"})
        # A bust also sends the table so the seat's rail changes colour.
        def changes(game):
            return [(e["type"], e["side"], e.get("card")) for e in game["events"] if e["type"] in ("draw", "discard", "bust")]

        drawn = changes(game)
        while game["phase"] != "game_over":
            game = self.summary_ends() if game["phase"] == "round_over" else self.step(*next_step(game))
            drawn += changes(game)
        sent = self.cards()
        for item in sent:
            self.assertEqual(c1_files.check_message(item), [], item)
            self.assertLessEqual(len(item["cards"]), 64)
        self.assertEqual(len(sent), len(drawn) + 2 * game["round"])
        tables = iter(item for item in sent if {r["place"] for r in item["cards"]} != {"deck_her", "deck_user"})
        for kind, side, card in drawn:  # each draw's table has the card at its side's place
            state = next(tables)
            if kind == "bust":
                self.assertTrue(state["busted"]["her" if side == "character" else "user"])
                continue
            places = {row["id"]: row["place"] for row in state["cards"]}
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
        self.assertIn(0, [game["sides"][s]["hp"] for s in ("user", "character")])

    def test_an_open_the_shell_never_answers_leaves_the_game_at_its_deadline(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start", {"players": 2, "level": "easy"})
        [deadline] = self.opens.made
        deadline.fn(*deadline.args)
        self.assertIsNone(self.server.card_table.game)
        self.assertEqual([{k: v for k, v in data.items() if k not in ("seq", "request_id")} for data in self.rooms()],
                         [OPEN, {"close": True}])
