"""The twenty-one table at the HTTP boundary: a whole game, a step that a leave overtakes, and the plug-in off."""
import random
import unittest
from unittest.mock import patch

import support
from api import play as play_api
from daemon.agentd_server import AgentdServer
from infra import plugins
from play.shop import SHOP_S
from play.table import SETTLE_S, Table
from test_play_director import Timers, start
from test_plugin_routes import request

ROUTES = (("GET", "/play/blackjack"), ("POST", "/play/blackjack/start"), ("POST", "/play/blackjack/act"),
          ("POST", "/play/blackjack/shop"), ("POST", "/play/blackjack/leave"), ("POST", "/play/blackjack/receipts"))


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

    def feed(self):
        return [{k: v for k, v in item["data"].items() if k != "seq"} for item in self.server.feed.since(0)
                if item["event"] == "blackjack"]

    def causes(self):
        return [data["cause"] for data in self.feed()]

    def armed(self):
        """The intervals of the table's turn timers still waiting."""
        return [t.interval for t in self.turns.made if t.started and not t.cancelled]

    def waits(self):
        return sorted(round(interval, 3) for interval in self.armed())

    def expire(self):
        [timer] = [t for t in self.turns.made if t.started and not t.cancelled]
        timer.cancelled = True
        timer.fn(*timer.args)

    def test_a_game_runs_from_start_to_game_over(self):
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))
        status, body = start(self.server)
        self.assertEqual(status, 200)
        game = body["game"]
        self.assertEqual((game["round"], game["phase"], game["choice_s"], game["choice_left_s"]), (1, "play", 20, 20.0))
        self.assertEqual((game["shop_s"], game["shop_left_s"]), (SHOP_S, None))
        self.assertEqual([len(game["sides"][s]["hand"]) for s in ("user", "character")], [1, 1])
        causes = ["start"]
        for _ in range(2000):
            if game["phase"] == "game_over":
                break
            if game["phase"] == "round_over":  # the table ends the summary in its time
                self.expire()
                game = self.call("GET", "/play/blackjack")[1]["game"]
                causes.append("turn")
                continue
            if game["phase"] == "shop" or game["pending"] is not None:
                path, body = "/play/blackjack/shop", {"action": "finish"} if game["pending"] is None else \
                    {"action": "pick", "choice": None if game["pending"]["kind"] in ("pack", "change") else
                     "keep" if game["pending"]["kind"] == "rewind" else 0}
            else:
                action = "stand" if "stand" in game["legal_actions"] and game["sides"]["user"]["points"] >= 15 \
                    else game["legal_actions"][0]
                path, body = "/play/blackjack/act", {"action": action}
            status, body = self.call("POST", path, body)
            self.assertEqual(status, 200, body)
            game = body["game"]
            causes.append("act" if path.endswith("/act") else "shop")
            self.assertEqual(game["choice_left_s"], 20.0 if "hit" in game["legal_actions"] or "stand" in game["legal_actions"]
                             else None)
        self.assertEqual(game["phase"], "game_over")
        self.assertIn(0, [game["sides"][s]["hp"] for s in ("user", "character")])
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": game}))
        self.assertEqual(self.causes(), causes)
        self.assertEqual(self.feed()[-1], {"cause": causes[-1], "game": game})
        self.assertEqual(self.waits(), [SETTLE_S])  # the last round's summary

    def test_a_timer_step_taken_before_a_leave_is_not_published_after_it(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        table, left = self.server.card_table, []
        stepped = table.stepped

        def late(body, cause, rev):  # the timer's thread, after Table._expire let go of its lock
            left.append(self.call("POST", "/play/blackjack/leave"))
            stepped(body, cause, rev)
        table.stepped = late
        self.expire()
        self.assertEqual(left, [(200, {"game": None})])
        self.assertEqual(self.causes(), ["start", "leave"])
        self.assertEqual(self.feed()[-1]["game"], None)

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
