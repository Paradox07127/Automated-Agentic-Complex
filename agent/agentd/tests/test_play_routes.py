"""The twenty-one table at the HTTP boundary: one game in memory, answered only while card_game is on; the table keeps a
turn's and the shop's time and her shop steps, and every step, a route's or the table's own, goes out on /feed as a
`blackjack` event carrying the new snapshot; a relic of the cap family she buys gets one line of hers."""
import random
import unittest
from unittest.mock import patch

import support
from api import play as play_api
from daemon.agentd_server import AgentdServer
from infra import plugins
from play.blackjack import CHOICE_S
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

    def test_a_choice_not_made_in_time_stands_and_is_published(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        self.assertEqual(self.armed(), [CHOICE_S])
        self.now += 6
        self.assertEqual(self.call("GET", "/play/blackjack")[1]["game"]["choice_left_s"], 14.0)
        self.expire()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertIn({"type": "stand", "side": "user", "timeout": True}, game["events"])
        self.assertTrue(game["sides"]["user"]["stood"])
        self.assertEqual(self.causes(), ["start", "timeout"])
        self.assertEqual(game["choice_left_s"], None)

    def test_a_shop_step_is_checked_and_a_refused_one_changes_nothing(self):
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("POST", "/play/blackjack/shop", {"action": "finish"}), (409, {"error": "no_game"}))
        _, started = start(self.server)
        for body, answer in (({"action": "finish"}, (409, {"error": "illegal_action"})),
                             ({"action": "pick", "choice": 0}, (409, {"error": "illegal_action"})),
                             ({"action": "buy"}, (400, {"error": "invalid_payload", "path": "$"})),
                             ({"action": "buy", "slot": "0"}, (400, {"error": "invalid_payload", "path": "slot"})),
                             ({"action": "refresh", "slot": 1}, (400, {"error": "invalid_payload", "path": "action"})),
                             ({"action": "pick"}, (400, {"error": "invalid_payload", "path": "action"})),
                             ({"action": "sell", "slot": 1}, (400, {"error": "invalid_payload", "path": "action"})),
                             ({"action": []}, (400, {"error": "invalid_payload", "path": "action"})),
                             ({"action": {}}, (400, {"error": "invalid_payload", "path": "action"})),
                             (None, (400, {"error": "invalid_body_size"}))):
            with self.subTest(body=body):
                self.assertEqual(self.call("POST", "/play/blackjack/shop", body), answer)
                self.assertEqual(self.call("GET", "/play/blackjack"), (200, started))

    def bought_lines(self, *relics):
        """The (text, recheck) of each line she is given for buying relics."""
        lines = []
        self.server.claim_line = lambda line_id, text, recheck=None, reason=None, **kw: lines.append((text, recheck)) or True
        self.server.user_title = lambda: "you"
        self.server.character = "her"
        for relic in relics:
            self.server.card_table.bought(relic)
        return lines

    def test_her_relic_line_is_dropped_once_she_hides_or_the_game_is_left(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        [(_, recheck)] = self.bought_lines("R35")
        self.assertTrue(recheck())
        self.server.avatar["visible"] = False
        self.assertFalse(recheck())
        self.server.avatar["visible"] = True
        self.call("POST", "/play/blackjack/leave")
        self.assertFalse(recheck())

    def test_her_relic_line_is_written_by_the_model_so_the_game_says_it_uses_one(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        claimed = []
        self.server.claim_line = lambda line_id, text, recheck=None, reason=None, **kw: claimed.append(kw) or True
        self.server.user_title, self.server.character = lambda: "you", "her"
        self.server.card_table.bought("R35")
        self.assertIsNone(claimed[0].get("scripted"))  # no fixed words: the kernel writes it
        self.assertEqual(next(p for p in plugins.PLUGINS if p["id"] == "card_game")["cost"], "model_partial")

    def test_a_late_failed_open_of_a_replaced_game_leaves_the_new_one_in_place(self):
        support.enable_plugins(self, "card_game")
        table = self.server.card_table
        _, first = table.start(begin=False)
        table.start(begin=False)
        second = table.game
        play_api._opened(self.server, first, False)
        self.assertIsNone(table.begin(first))
        self.assertIsNotNone(table.leave(first)[0]["game"])
        self.assertIs(table.game, second)
        self.assertEqual(self.causes(), [])

    def test_a_timer_of_a_game_left_does_nothing(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        [timer] = self.turns.made
        self.assertEqual(self.call("POST", "/play/blackjack/leave"), (200, {"game": None}))
        self.assertTrue(timer.cancelled)
        timer.fn(*timer.args)
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))
        self.assertEqual(self.causes(), ["start", "leave"])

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
