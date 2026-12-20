"""The twenty-one table at the HTTP boundary: one game in memory, answered only while card_game is on; the table keeps a
turn's and the shop's time and her shop steps, and every step, a route's or the table's own, goes out on /feed as a
`blackjack` event carrying the new snapshot; a relic of the cap family she buys gets one line of hers."""
import random
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support
from api import play as play_api
from daemon.agentd_server import AgentdServer
from infra import plugins
from play.blackjack import CHARACTER, CHOICE_S, SETTLE_COUNT_S
from play.shop import SHOP_S, card
from play.table import LONE_TURN_S, SETTLE_S, Table
from test_play_director import Timers, start
from test_play_seat import Handler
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

    def test_her_lone_turns_go_on_by_themselves_and_a_step_by_hand_cancels_the_wait(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        her = self.server.card_table.game._seats["character"]
        her.hand, her.deck = [card(2, "clubs")], [card(2, "hearts"), card(3, "hearts"), card(9, "hearts"), card(10, "hearts")]
        _, body = self.call("POST", "/play/blackjack/act", {"action": "stand"})
        self.assertEqual(body["game"]["phase"], "play")
        while body["game"]["phase"] == "play":
            self.assertEqual(self.armed(), [LONE_TURN_S])
            turn = body["game"]["turn"]
            self.expire()
            body = self.call("GET", "/play/blackjack")[1]
            self.assertEqual(body["game"]["turn"], turn + 1)
        self.assertEqual(body["game"]["phase"], "round_over")
        self.assertEqual(self.waits(), [SETTLE_S])
        self.assertEqual(set(self.causes()[2:]), {"turn"})
        self.expire()
        self.call("POST", "/play/blackjack/shop", {"action": "finish"})
        self.assertEqual(self.armed(), [CHOICE_S])
        stale = [t for t in self.turns.made if t.started and not t.cancelled]
        self.call("POST", "/play/blackjack/act", {"action": "hit"})
        self.assertTrue(all(t.cancelled for t in stale))

    def test_the_shop_keeps_its_time_her_steps_come_on_their_own_and_its_end_starts_the_next_round(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        table = self.server.card_table
        while table.game.phase == "play":
            self.expire() if self.armed() else self.call("POST", "/play/blackjack/act", {"action": "stand"})
        self.expire()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertEqual((game["phase"], game["shop_left_s"], game["choice_left_s"]), ("shop", float(SHOP_S), None))
        first = table.game.next_step_s()
        self.assertEqual(self.waits(), sorted([SHOP_S, first]))
        self.now += 0.5
        _, body = self.call("POST", "/play/blackjack/shop", {"action": "lock", "slot": 0})
        self.assertEqual(body["game"]["shop_left_s"], SHOP_S - 0.5)
        self.assertEqual(self.waits(), sorted([SHOP_S - 0.5, round(first - 0.5, 3)]))  # a user's step moves no deadline
        while not table.game._seats[CHARACTER].visit.ready:
            [her] = [t for t in self.turns.made if t.started and not t.cancelled and t.args[1] == "her"]
            her.cancelled = True
            her.fn(*her.args)
        self.assertEqual(self.causes()[-1], "turn")
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertEqual((game["phase"], game["sides"]["character"]["ready"]), ("shop", True))
        self.assertEqual(self.waits(), [SHOP_S - 0.5])
        self.expire()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertEqual((game["phase"], game["round"], game["shop_left_s"]), ("play", 2, None))
        self.assertEqual(self.causes()[-1], "timeout")
        self.assertEqual(self.armed(), [CHOICE_S])

    def test_a_settled_round_s_summary_counts_down_and_the_shop_opens_by_itself(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        while self.server.card_table.game.phase == "play":
            self.call("POST", "/play/blackjack/act", {"action": "stand"}) if not self.armed() or self.armed() == [CHOICE_S] \
                else self.expire()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertEqual((game["phase"], game["legal_actions"], game["settle_left_s"], game["settle_count_s"]),
                         ("round_over", [], SETTLE_S, SETTLE_COUNT_S))
        self.assertEqual(self.waits(), [SETTLE_S])
        self.now += 2.5
        self.assertEqual(self.call("GET", "/play/blackjack")[1]["game"]["settle_left_s"], SETTLE_S - 2.5)
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "advance"}), (409, {"error": "illegal_action"}))
        self.assertEqual(self.waits(), [SETTLE_S])  # a refused step moves no deadline
        self.expire()
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertEqual((game["phase"], game["settle_left_s"], game["shop_left_s"]), ("shop", None, float(SHOP_S)))
        self.assertEqual(game["events"][0], {"type": "shop_start", "round": 1})
        self.assertEqual(self.causes()[-1], "turn")

    def test_the_last_round_s_summary_counts_down_to_the_game_s_result(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        game = self.server.card_table.game
        user, her = game._seats["user"], game._seats[CHARACTER]
        user.hp, user.hand = 1, [card(2, "clubs")]
        her.hand, her.deck = [card(10, "clubs"), card(9, "clubs")], [card(1, "hearts"), card(1, "spades")]  # she ends on 19 to 21
        while game.phase == "play":
            self.call("POST", "/play/blackjack/act", {"action": "stand"}) if not self.armed() or self.armed() == [CHOICE_S] \
                else self.expire()
        body = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertEqual((body["phase"], body["settle_left_s"]), ("game_over", SETTLE_S))
        self.expire()
        body = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertEqual((body["phase"], body["settle_left_s"], body["events"]), ("game_over", None, []))
        self.assertEqual(self.armed(), [])
        self.assertEqual(self.feed()[-1], {"cause": "turn", "game": body})

    def test_a_shop_step_is_checked_and_a_refused_one_changes_nothing(self):
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("POST", "/play/blackjack/shop", {"action": "finish"}), (409, {"error": "no_game"}))
        _, started = start(self.server)
        for body, answer in (({"action": "finish"}, (409, {"error": "illegal_action"})),
                             ({"action": "pick", "choice": 0}, (409, {"error": "illegal_action"})),
                             ({"action": "buy"}, (400, {"error": "invalid_payload"})),
                             ({"action": "buy", "slot": "0"}, (400, {"error": "invalid_payload"})),
                             ({"action": "refresh", "slot": 1}, (400, {"error": "invalid_payload"})),
                             ({"action": "pick"}, (400, {"error": "invalid_payload"})),
                             ({"action": "sell", "slot": 1}, (400, {"error": "invalid_payload"})),
                             ({"action": []}, (400, {"error": "invalid_payload"})),
                             ({"action": {}}, (400, {"error": "invalid_payload"})),
                             (None, (400, {"error": "invalid_payload"}))):
            with self.subTest(body=body):
                self.assertEqual(self.call("POST", "/play/blackjack/shop", body), answer)
                self.assertEqual(self.call("GET", "/play/blackjack"), (200, started))

    def test_she_says_one_line_when_she_buys_a_relic_of_the_cap_family(self):
        support.enable_plugins(self, "card_game")
        lines = []
        self.server.claim_line = lambda line_id, text, recheck=None, reason=None, **kw: lines.append((text, reason)) or True
        self.server.user_title = lambda: "you"
        self.server.character = "her"
        start(self.server)
        for relic in ("R35", "R91"):
            self.server.card_table.bought(relic)
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0][1], {"code": "card_game"})
        self.assertNotIn("R35", lines[0][0])
        self.server.muted = True
        self.server.card_table.bought("R32")
        self.assertEqual(len(lines), 1)

    def bought_lines(self, *relics):
        """The (text, recheck) of each line she is given for buying relics."""
        lines = []
        self.server.claim_line = lambda line_id, text, recheck=None, reason=None, **kw: lines.append((text, recheck)) or True
        self.server.user_title = lambda: "you"
        self.server.character = "her"
        for relic in relics:
            self.server.card_table.bought(relic)
        return lines

    def test_only_a_relic_that_raises_her_cap_when_bought_gets_a_line(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        self.assertEqual(self.bought_lines("R33", "R37"), [])
        self.assertEqual(len(self.bought_lines("R35")), 1)

    def test_her_relic_line_is_an_event_cue(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        [(text, _)] = self.bought_lines("R35")
        self.assertTrue(text.startswith("<event "), text)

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

    def test_a_start_replaced_before_it_begins_leaves_the_new_game_alone(self):
        support.enable_plugins(self, "card_game")
        table = self.server.card_table
        # her table is already open, and another start lands between this one's answer and its begin
        self.server.card_seat = SimpleNamespace(open_table=lambda *_: table.start(begin=False) is None)
        self.assertEqual(self.call("POST", "/play/blackjack/start")[0], 200)
        self.server.card_seat = SimpleNamespace(open_table=lambda *_: False)

        class Answered(Handler):  # another start lands as soon as this one has answered
            def _json(h, status, body):
                super()._json(status, body)
                table.start(begin=False)
        play_api.route(Answered(self.server), "POST", "/play/blackjack/start")
        self.assertEqual((self.causes(), self.armed()), ([], []))  # neither newer game was begun by an older start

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

    def test_an_illegal_action_is_refused_and_changes_nothing(self):
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "hit"}), (409, {"error": "no_game"}))
        self.assertEqual(self.call("GET", "/play/blackjack"), (200, {"game": None}))
        _, started = start(self.server)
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
        start(self.server)
        self.call("POST", "/play/blackjack/act", {"action": "hit"})
        status, body = start(self.server)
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
