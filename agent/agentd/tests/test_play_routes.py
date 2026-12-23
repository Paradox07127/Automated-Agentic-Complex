"""The twenty-one table at the HTTP boundary: a step that a leave overtakes, and the plug-in off."""
import random
import unittest
from unittest.mock import patch

import support
from api import play as play_api
from daemon.agentd_server import AgentdServer
from infra import plugins
from play.table import Table
from test_play_director import Timers, start
from test_plugin_routes import request

ROUTES = (("GET", "/play/blackjack"), ("POST", "/play/blackjack/start"), ("POST", "/play/blackjack/act"),
          ("POST", "/play/blackjack/shop"), ("POST", "/play/blackjack/leave"), ("POST", "/play/blackjack/receipts"))


class PlayRoutesTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        self.turns = Timers()  # the table's turn timers
        server.card_table = Table(random.Random(7), timer=self.turns)
        self.server = server
        self.addCleanup(server.server_close)
        play_api.director(server, timer=Timers())

    def call(self, method, path, body=None):
        return request(self.server, method, path, body)

    def feed(self):
        """(cause, whether a game is on) of each step sent."""
        return [(item["data"]["cause"], item["data"]["game"] is not None) for item in self.server.feed.since(0)
                if item["event"] == "blackjack"]

    def test_a_timer_step_taken_before_a_leave_is_not_published_after_it(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        table, left = self.server.card_table, []
        stepped = table.stepped

        def late(body, cause, rev):  # the timer's thread, after Table._expire let go of its lock
            left.append(self.call("POST", "/play/blackjack/leave"))
            stepped(body, cause, rev)
        table.stepped = late
        [timer] = [t for t in self.turns.made if t.started and not t.cancelled]
        timer.cancelled = True
        timer.fn(*timer.args)
        self.assertEqual(left, [(200, {"game": None})])
        self.assertEqual(self.feed(), [("start", True), ("leave", False)])

    def test_every_route_answers_plugin_off_and_starts_no_game(self):
        with patch.dict(plugins.resolved, card_game=False):
            for method, path in ROUTES:
                with self.subTest(path=path):
                    body = {"action": "hit"} if path.endswith("/act") else None
                    self.assertEqual(self.call(method, path, body), (409, {"error": "plugin_off", "plugin": "card_game"}))
        self.assertIsNone(self.server.card_table.game)
        self.assertEqual((self.feed(), self.turns.made), ([], []))


if __name__ == "__main__":
    unittest.main()
