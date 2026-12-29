"""Her seat at the card table: a game opens the table room and sends each step's cards; only a leave closes it, and her body is
free once she has stood up, also when the shell never answers."""
import random
import unittest
from unittest.mock import patch

import support
import c1_files
from api import play as play_api
from daemon.agentd_server import AgentdServer
from infra import plugins
from play.table import Table
from test_play_director import Timers, end_reveal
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

    def receipt(self, room, ok=True):
        return self.call("POST", "/play/blackjack/receipts", {"request_id": room["request_id"], "seq": room["seq"], "ok": ok})

    def test_a_scripted_game_opens_the_table_sends_each_step_s_cards_and_keeps_it_for_the_results(self):
        support.enable_plugins(self, "card_game")
        felt = self.enterContext(patch.object(self.server.mood, "felt"))
        self.step("/play/blackjack/start", {"players": 2, "level": "easy"})
        self.assertEqual(len(self.rooms()), 1)
        self.assertEqual({k: v for k, v in self.rooms()[0].items() if k not in ("seq", "request_id")}, OPEN)
        opened = self.rooms()[0]  # the shell's receipt of the open starts the game
        self.call("POST", "/play/blackjack/receipts", {"request_id": opened["request_id"], "seq": opened["seq"], "ok": True})
        self.timers.run()
        self.timers.made.clear()
        reveal = len(self.cards())
        self.assertEqual(reveal, 3)  # the full decks, every deck open, gathered again
        end_reveal(self.server)
        self.timers.run()
        self.timers.made.clear()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        start = self.cards()[reveal:]
        piles, cut, joined, _ = start  # the full decks, their shuffle, then the first cards
        self.assertEqual({row["place"] for row in piles["cards"]}, {"deck_her", "deck_user"})
        self.assertEqual({row["place"] for row in cut["cards"]}, {"deck_her", "deck_user", "cut_her", "cut_user"})
        self.assertEqual(joined["cards"], piles["cards"])
        while game["phase"] != "game_over" or game["settle_left_s"] is not None:
            game = self.summary_ends() if game["settle_left_s"] is not None else self.step(*next_step(game))
            sent = self.cards()
            shown = sorted((row for row in sent[-1]["cards"] if row["place"].startswith("hand_")), key=lambda row: row["order"])
            for side, place in (("user", "hand_user"), ("character", "hand_her")):
                hand = game["sides"][side]["hand"]
                self.assertEqual([row["order"] for row in shown if row["place"] == place], list(range(len(hand))))
            for name, side in (("her", "character"), ("user", "user")):
                self.assertEqual(sent[-1]["lights"][name] == "bust", game["sides"][side]["busted"])
        for item in sent:
            self.assertEqual(c1_files.check_message(item), [], item)
            self.assertLessEqual(len(item["cards"]), 64)
        self.assertIn(0, [game["sides"][s]["hp"] for s in ("user", "character")])
        felt.assert_called_once_with("game")
        self.step("/play/table")
        self.assertEqual(self.cards()[-1]["cards"], [], "the choice of games clears the last game's cards")
        self.step("/play/landlord/start", {"level": "easy"})
        self.assertEqual([r for r in self.rooms() if "close" in r], [], "results, the lobby and the next game keep her seated")
        self.step("/play/blackjack/leave")
        self.assertEqual([k for r in self.rooms() for k in r if k in ("open", "close")], ["open", "close"])

    def test_the_lobby_says_when_she_sits(self):
        support.enable_plugins(self, "card_game")
        self.assertIs(self.step("/play/table")["seated"], False)
        self.assertEqual(self.receipt(self.rooms()[0]), (200, {"applied": True}))
        self.assertIs(self.call("GET", "/play/blackjack")[1]["game"]["seated"], True)

    def test_her_body_stays_the_table_s_until_she_has_stood_up(self):
        support.enable_plugins(self, "card_game")
        at_table = self.server.spatial.at_table
        for ends in ("receipt", "refused", "deadline", "plug-in off"):
            with self.subTest(ends):
                self.step("/play/table")
                self.receipt(self.rooms()[-1])
                self.opens.made.clear()
                self.step("/play/blackjack/leave")
                self.assertTrue(at_table(), "a standing clip would lift her off the chair before she leaves it")
                if ends == "deadline":
                    [deadline] = [t for t in self.opens.made if t.started and not t.cancelled]
                    deadline.fn(*deadline.args)
                elif ends == "plug-in off":
                    with patch.dict(plugins.resolved, card_game=False):
                        self.assertEqual(self.receipt(self.rooms()[-1]), (200, {"applied": True}))
                else:
                    self.receipt(self.rooms()[-1], ok=ends == "receipt")
                self.assertFalse(at_table())

    def test_a_table_opened_while_she_still_leaves_is_not_let_go_by_the_old_close(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/table")
        self.receipt(self.rooms()[0])
        self.step("/play/blackjack/leave")
        self.step("/play/table")
        _, close, reopened = self.rooms()
        self.receipt(close)
        self.assertTrue(self.server.spatial.at_table())
        self.receipt(reopened)
        self.assertTrue(play_api.seat(self.server).seated())

    def test_a_refused_open_leaves_her_body_to_the_close_still_under_way(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/table")
        self.receipt(self.rooms()[0])
        self.step("/play/blackjack/leave")
        self.step("/play/table")
        close, refused = self.rooms()[1:3]
        self.receipt(refused, ok=False)
        self.assertTrue(self.server.spatial.at_table())
        self.receipt(close)
        self.assertFalse(self.server.spatial.at_table())

    def test_an_open_the_shell_never_answers_leaves_the_game_at_its_deadline(self):
        support.enable_plugins(self, "card_game")
        self.step("/play/blackjack/start", {"players": 2, "level": "easy"})
        [deadline] = self.opens.made
        deadline.fn(*deadline.args)
        self.assertIsNone(self.server.card_table.game)
        self.assertEqual([{k: v for k, v in data.items() if k not in ("seq", "request_id")} for data in self.rooms()],
                         [OPEN, {"close": True}])
