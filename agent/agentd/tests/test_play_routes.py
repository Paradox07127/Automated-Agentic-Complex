"""The twenty-one table at the HTTP boundary: one game in memory, answered only while card_game is on; the table keeps a
turn's time, and every step, a route's or the table's own, goes out on /feed as a `blackjack` event."""
import random
import unittest
from unittest.mock import patch

import support
from api import play as play_api
from daemon.agentd_server import AgentdServer
from infra import plugins
from play.blackjack import CHOICE_S
from play.table import LONE_TURN_S, Table
from test_play_director import Timers
from test_plugin_routes import request

ROUTES = (("GET", "/play/blackjack"), ("POST", "/play/blackjack/start"), ("POST", "/play/blackjack/act"),
          ("POST", "/play/blackjack/leave"), ("POST", "/play/blackjack/receipts"))


class PlayRoutesTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        self.now = 100.0
        self.turns = Timers()  # the table's turn timers
        server.card_table = Table(random.Random(7), timer=self.turns, clock=lambda: self.now)
        self.server = server
        self.addCleanup(server.server_close)
        play_api.director(server, timer=Timers())

    def call(self, method, path, body=None):
        return request(self.server, method, path, body)

    def causes(self):
        return [item["data"]["cause"] for item in self.server.feed.since(0) if item["event"] == "blackjack"]

    def armed(self):
        """The intervals of the table's turn timers still waiting."""
        return [t.interval for t in self.turns.made if t.started and not t.cancelled]

    def expire(self):
        [timer] = [t for t in self.turns.made if t.started and not t.cancelled]
        timer.cancelled = True
        timer.fn(*timer.args)

    def test_a_game_runs_from_start_to_game_over(self):
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))
        status, body = self.call("POST", "/play/blackjack/start")
        self.assertEqual(status, 200)
        game = body["game"]
        self.assertEqual((game["round"], game["phase"], game["choice_s"], game["choice_left_s"]), (1, "play", 15, 15.0))
        self.assertEqual([len(game["sides"][s]["hand"]) for s in ("user", "character")], [1, 1])
        steps = 1
        for _ in range(500):
            if game["phase"] == "game_over":
                break
            action = "stand" if "stand" in game["legal_actions"] and game["sides"]["user"]["points"] >= 15 \
                else game["legal_actions"][0]
            status, body = self.call("POST", "/play/blackjack/act", {"action": action})
            self.assertEqual(status, 200, body)
            game = body["game"]
            steps += 1
            self.assertEqual(game["choice_left_s"], 15.0 if "hit" in game["legal_actions"] or "stand" in game["legal_actions"]
                             else None)
        self.assertEqual(game["phase"], "game_over")
        self.assertIn(0, [game["sides"][s]["hp"] for s in ("user", "character")])
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": game}))
        self.assertEqual(self.causes(), ["start"] + ["act"] * (steps - 1))
        self.assertEqual(self.armed(), [])

    def test_a_choice_not_made_in_time_stands_and_is_published(self):
        support.enable_plugins(self, "card_game")
        self.call("POST", "/play/blackjack/start")
        self.assertEqual(self.armed(), [CHOICE_S])
        self.now += 6
        self.assertEqual(self.call("GET", "/play/blackjack")[1]["game"]["choice_left_s"], 9.0)
        self.expire()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertIn({"type": "stand", "side": "user", "timeout": True}, game["events"])
        self.assertTrue(game["sides"]["user"]["stood"])
        self.assertEqual(self.causes(), ["start", "timeout"])
        self.assertEqual(game["choice_left_s"], None)

    def test_her_lone_turns_go_on_by_themselves_and_a_step_by_hand_cancels_the_wait(self):
        support.enable_plugins(self, "card_game")
        self.call("POST", "/play/blackjack/start")
        self.server.card_table.game._seats["character"].hand = [(2, "clubs")]  # two cards later she still draws
        _, body = self.call("POST", "/play/blackjack/act", {"action": "stand"})
        self.assertEqual(body["game"]["phase"], "play")
        while body["game"]["phase"] == "play":
            self.assertEqual(self.armed(), [LONE_TURN_S])
            turn = body["game"]["turn"]
            self.expire()
            body = self.call("GET", "/play/blackjack")[1]
            self.assertEqual(body["game"]["turn"], turn + 1)
        self.assertEqual(body["game"]["phase"], "round_over")
        self.assertEqual(self.armed(), [])
        self.assertEqual(set(self.causes()[2:]), {"turn"})
        self.call("POST", "/play/blackjack/act", {"action": "advance"})
        self.assertEqual(self.armed(), [CHOICE_S])
        stale = [t for t in self.turns.made if t.started and not t.cancelled]
        self.call("POST", "/play/blackjack/act", {"action": "hit"})
        self.assertTrue(all(t.cancelled for t in stale))

    def test_a_timer_of_a_game_left_does_nothing(self):
        support.enable_plugins(self, "card_game")
        self.call("POST", "/play/blackjack/start")
        [timer] = self.turns.made
        self.assertEqual(self.call("POST", "/play/blackjack/leave"), (200, {"game": None}))
        self.assertTrue(timer.cancelled)
        timer.fn(*timer.args)
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))
        self.assertEqual(self.causes(), ["start", "leave"])

    def test_an_illegal_action_is_refused_and_changes_nothing(self):
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "hit"}), (409, {"error": "no_game"}))
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))
        _, started = self.call("POST", "/play/blackjack/start")
        for body, answer in (({"action": "advance"}, (409, {"error": "illegal_action"})),
                             ({"action": "fold"}, (400, {"error": "invalid_payload"})),
                             ({}, (400, {"error": "invalid_payload"})),
                             (None, (400, {"error": "invalid_payload"}))):
            with self.subTest(body=body):
                self.assertEqual(self.call("POST", "/play/blackjack/act", body), answer)
                self.assertEqual(self.call("GET", "/play/blackjack"), (200, started))
        self.assertEqual(self.armed(), [CHOICE_S])

    def test_start_replaces_the_game_and_leave_clears_it(self):
        support.enable_plugins(self, "card_game")
        self.call("POST", "/play/blackjack/start")
        self.call("POST", "/play/blackjack/act", {"action": "hit"})
        status, body = self.call("POST", "/play/blackjack/start")
        self.assertEqual((status, body["game"]["round"], body["game"]["turn"]), (200, 1, 1))
        self.assertEqual(self.call("POST", "/play/blackjack/leave"), (200, {"game": None}))
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))

    def test_every_route_answers_plugin_off_and_starts_no_game(self):
        with patch.dict(plugins.resolved, card_game=False):
            for method, path in ROUTES:
                with self.subTest(path=path):
                    body = {"action": "hit"} if path.endswith("/act") else None
                    self.assertEqual(self.call(method, path, body), (409, {"error": "plugin_off", "plugin": "card_game"}))
        self.assertIsNone(self.server.card_table.game)
        self.assertEqual((self.causes(), self.turns.made), ([], []))


if __name__ == "__main__":
    unittest.main()
