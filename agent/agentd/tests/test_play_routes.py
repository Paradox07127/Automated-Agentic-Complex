"""The twenty-one table at the HTTP boundary: one game in memory, answered only while card_game is on."""
import random
import unittest
from unittest.mock import patch

import support
from daemon.agentd_server import AgentdServer
from infra import plugins
from play.table import Table
from test_plugin_routes import request

ROUTES = (("GET", "/play/blackjack"), ("POST", "/play/blackjack/start"), ("POST", "/play/blackjack/act"),
          ("POST", "/play/blackjack/leave"), ("POST", "/play/blackjack/receipts"))


class PlayRoutesTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        server.card_table = Table(random.Random(7))
        self.server = server
        self.addCleanup(server.server_close)

    def call(self, method, path, body=None):
        return request(self.server, method, path, body)

    def test_a_game_runs_from_start_to_game_over(self):
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))
        status, body = self.call("POST", "/play/blackjack/start")
        self.assertEqual(status, 200)
        game = body["game"]
        self.assertEqual((game["round"], game["phase"]), (1, "play"))
        for _ in range(500):
            if game["phase"] == "game_over":
                break
            action = "stand" if "stand" in game["legal_actions"] and game["sides"]["user"]["points"] >= 15 \
                else game["legal_actions"][0]
            status, body = self.call("POST", "/play/blackjack/act", {"action": action})
            self.assertEqual(status, 200, body)
            game = body["game"]
        self.assertEqual(game["phase"], "game_over")
        self.assertIn(game["winner"], ("user", "character"))
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": game}))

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


if __name__ == "__main__":
    unittest.main()
