"""The twenty-one table at the HTTP boundary: a step that a leave overtakes, and the plug-in off."""
from functools import partial
import random
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support
from api import play as play_api
from character_agent.services.table_tool import CardTableTurn
from daemon.agentd_server import AgentdServer
from infra import plugins
from play import blackjack as bj
from play.landlord import Landlord
from play.table import Table
from test_blackjack import Rigged
from test_play_director import Timers, end_reveal, seated, start

ROUTES = (("POST", "/play/table"), ("POST", "/play/landlord/start"), ("POST", "/play/landlord/act"),
          ("GET", "/play/blackjack"), ("POST", "/play/blackjack/start"), ("POST", "/play/blackjack/act"),
          ("POST", "/play/blackjack/shop"), ("POST", "/play/blackjack/leave"))


class PlayRoutesTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        self.turns = Timers()  # the table's turn timers
        server.card_table = Table(random.Random(7), timer=self.turns)
        self.server = server
        self.call = partial(support.fetch, server)
        support.give_stores(self, server)
        server.character_agent = support.KernelLines(server)
        self.addCleanup(server.server_close)
        play_api.director(server, timer=Timers())

    def feed(self):
        """(cause, whether a game is on) of each step sent."""
        return [(item["data"]["cause"], item["data"]["game"] is not None) for item in self.server.feed.since(0)
                if item["event"] == "blackjack"]

    def test_a_timer_step_taken_before_a_leave_is_not_published_after_it(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        self.call("POST", "/play/blackjack/act", {"action": "stand"})  # she draws on alone
        table, left = self.server.card_table, []
        stepped = table.stepped

        def late(body, rev):  # the timer's thread, after Table._expire let go of its lock
            left.append(self.call("POST", "/play/blackjack/leave"))
            stepped(body, rev)
        table.stepped = late
        [timer] = [t for t in self.turns.made if t.started and not t.cancelled]
        timer.cancelled = True
        timer.fn(*timer.args)
        self.assertEqual(left, [(200, {"game": None})])
        self.assertEqual(self.feed(), [("start", True), ("turn", True), ("act", True), ("leave", False)])

    def test_her_leave_ends_the_game_it_was_said_at_and_not_one_dealt_meanwhile(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        turn = CardTableTurn(SimpleNamespace(server=self.server))
        turn.open(lambda: True)
        leave = play_api.leave_table

        def late(server, *args):  # the user deals again as she gets up
            self.call("POST", "/play/landlord/start", {"level": "easy"})
            return leave(server, *args)
        with patch.object(play_api, "leave_table", late):
            self.assertEqual(turn.call("card_table", {"action": "leave"}), {"left": True})
        self.assertIsInstance(self.server.card_table.game, Landlord)
        turn.call("card_table", {"action": "leave"})
        self.assertIsNone(self.server.card_table.game)

    def test_nothing_is_drawn_while_the_opening_shows_the_decks(self):
        support.enable_plugins(self, "card_game")
        self.call("POST", "/play/blackjack/start", {"players": 2, "level": "easy"})
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertEqual((game["legal_actions"], game["reveal_left_s"]), ([], 11.5))
        self.assertEqual([e["type"] for e in game["events"]], ["game_start"])
        self.assertEqual(self.turns.made, [], "it waits for her to sit")
        [room] = [i["data"] for i in self.server.feed.since(0) if i["event"] == "room"]
        self.call("POST", "/play/blackjack/receipts", {"request_id": room["request_id"], "seq": room["seq"], "ok": True})
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "stand"})[0], 409)
        end_reveal(self.server)
        game = self.call("GET", "/play/blackjack")[1]["game"]
        self.assertIsNone(game["reveal_left_s"])
        self.assertEqual([e["type"] for e in game["events"]][:3], ["round_start", "draw", "draw"])
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "stand"})[0], 200)

    def test_no_table_opens_while_she_is_hidden(self):
        support.enable_plugins(self, "card_game")
        self.server.avatar["visible"] = False
        for path, body in (("/play/table", None), ("/play/landlord/start", {"level": "easy"})):
            self.assertEqual(self.call("POST", path, body), (409, {"error": "character_hidden"}))
        self.assertIsNone(self.server.card_table.game)

    def test_the_deal_to_go_on_from_is_that_of_the_last_game_that_began(self):
        support.enable_plugins(self, "card_game")
        self.call("POST", "/play/blackjack/start", {"players": 3, "level": "hard"})
        self.server.avatar["visible"] = False
        self.assertEqual(self.call("POST", "/play/landlord/start", {"level": "easy"})[0], 409)
        self.assertEqual(self.server.card_dealt, {"game": "twenty_one", "level": "hard", "players": 3})
        self.server.avatar["visible"] = True
        self.call("POST", "/play/landlord/start", {"level": "easy"})
        self.assertEqual(self.server.card_dealt, {"game": "dou_dizhu", "level": "easy", "players": 3})

    def test_she_leaves_the_table_once_the_user_did_nothing_for_ten_minutes(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        table = self.server.card_table
        table.game = game = bj.Game(Rigged([2, 3, 4], [2, 3, 4]))
        now = [0.0]
        table._clock = lambda: now[0]
        waiting = lambda: [t for t in self.turns.made if t.started and not t.cancelled]
        table.begin(game)
        [first] = waiting()
        now[0] = 500.0
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "hit"})[0], 200)
        [second] = waiting()
        self.assertEqual((first.interval, second.interval), (600.0, 600.0))
        first.fn(*first.args)  # it had fired while the step ran
        self.assertIs(table.game, game)
        game.phase, game.summary = "round_over", True
        game.end_summary()
        table.begin(game)
        now[0] += 5.0
        her = next(t for t in waiting() if t.args[1] == "computers")
        her.fn(*her.args)
        away = next(t for t in waiting() if t.args[1] == "away")
        self.assertEqual(away.interval, 595.0)  # her shopping does not count
        away.fn(*away.args)
        self.assertIsNone(table.game)
        self.assertEqual(self.feed()[-1], ("leave", False))

    def test_she_leaves_the_results_too_once_the_user_did_nothing_for_ten_minutes(self):
        support.enable_plugins(self, "card_game")
        table = self.server.card_table
        for kind in (lambda rng: bj.Game(Rigged([2, 3, 4], [2, 3, 4])), lambda rng: Landlord(rng, "easy")):
            _, game = table.start(kind)
            game.phase, game.winner = "game_over", 1
            table.begin(game)
            [away] = [t for t in self.turns.made if t.started and not t.cancelled]
            self.assertAlmostEqual(away.interval, 600.0, places=6)
        self.assertEqual(away.args[1], "away")

    def test_switching_the_plug_in_off_ends_the_game_and_closes_the_table(self):
        support.enable_plugins(self, "card_game")
        start(self.server)
        self.server.on_switch["card_game"](False)
        self.assertIsNone(self.server.card_table.game)
        self.assertEqual(self.feed()[-1], ("leave", False))
        [room] = [i["data"] for i in self.server.feed.since(0) if i["event"] == "room" and i["data"].get("close")]
        self.assertTrue(room["close"])

    def test_a_game_is_remembered_once_when_it_ends_or_as_unfinished_when_it_is_left(self):
        support.enable_plugins(self, "card_game")
        told = lambda: self.server.together.told()[0]  # noqa: E731
        self.call("POST", "/play/table")
        self.call("POST", "/play/blackjack/leave")
        self.assertEqual(told(), "", "no game began")
        for leave in ("/play/blackjack/leave", "/play/table"):
            with self.subTest(leave=leave):
                self.server.together.reset()
                start(self.server)
                self.call("POST", leave)
                self.call("POST", "/play/blackjack/leave")
                self.assertEqual((told().count("twenty-one"), "left it unfinished in round 1" in told()), (1, True))
        self.server.together.reset()
        start(self.server)
        self.server.desk = SimpleNamespace(visible=lambda on: None)
        for visible in (False, True):
            self.server.set_avatar(visible, "user")
        self.assertIn("left it unfinished in round 1", told(), "hidden in the middle of it")
        self.server.together.reset()
        start(self.server)
        game = self.server.card_table.game
        game.phase, game.winner = "game_over", "user"
        for _ in range(2):
            play_api._stepped(self.server, self.server.card_table.view(), "act", self.server.card_rev + 1)
        self.call("POST", "/play/blackjack/leave")
        self.assertEqual((told().count("twenty-one"), "the user won in round 1 with 10 of 10 health left" in told()), (1, True))

    def test_landlord_at_the_same_table_keeps_the_other_hands_private_and_rejects_stale_moves(self):
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("POST", "/play/table")[1]["game"]["phase"], "lobby")
        status, deal = self.call("POST", "/play/landlord/start", {"level": "hard"})
        self.assertEqual((status, deal["game"]["level"]), (200, "hard"))
        seated(self.server)
        self.assertEqual(self.call("GET", "/play/blackjack")[1], deal)
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "hit"})[0], 409)
        for _ in range(150):
            game = self.call("GET", "/play/blackjack")[1]["game"]
            self.assertNotIn("hands", game)
            if game["phase"] == "game_over":
                self.assertEqual(game["counts"][game["winner"]], 0)
                break
            if game["phase"] == "bid":
                self.assertEqual((game["kitty"], game["counts"]), ([], [17] * 3))
            if game["turn"]:
                self.turns.run()
                continue
            body = {"revision": game["revision"], "action": "call" if game["phase"] == "bid" else "pass"}
            if game["hints"]:
                body.update(action="play", cards=game["hints"][0])
            self.assertEqual(self.call("POST", "/play/landlord/act", body)[0], 200)
            self.assertEqual(self.call("POST", "/play/landlord/act", body)[0], 409)
        else:
            self.fail("the table never finished")
        self.assertEqual(self.call("POST", "/play/blackjack/leave")[1], {"game": None})

    def test_seat_selection_excludes_the_host_and_fills_missing_seats(self):
        support.enable_plugins(self, "card_game")
        available = [e for e in self.server.characters.entries() if e[1] is not None and e[1].render_enabled]
        others = {row["id"] for row, _, _ in available} - {self.server.character}
        for n in (2, 3, 4):
            status, body = self.call("POST", "/play/blackjack/start", {"players": n, "level": "hard"})
            self.assertEqual(status, 200)
            game = body["game"]
            self.assertEqual(len(game["sides"]), n)
            guests = game.get("guests", [])
            self.assertEqual(len(guests), n - 2)
            invited = set(guests) - {None}
            self.assertTrue(invited <= others)
            self.assertEqual(len(invited), min(n - 2, len(others)))
            cards = [c["uid"] for s in game["sides"].values() for c in s["deck"]]
            self.assertEqual(len(set(cards)), 10 * n)
        look = [({"id": "robe", "worn_by": self.server.character}, SimpleNamespace(render_enabled=True), None)]
        for entries in ([], look):
            with patch.object(self.server.characters, "entries", return_value=entries):
                self.assertEqual(self.call("POST", "/play/landlord/start", {"level": "easy"})[1]["game"]["guests"], [None])
        with patch.object(self.server.characters, "entries", return_value=[]):
            self.assertEqual(self.call("POST", "/play/blackjack/start", {"players": 4, "level": "easy"})[1]["game"]["guests"], [None, None])
        self.call("POST", "/play/blackjack/leave")

    def test_every_route_answers_plugin_off_and_starts_no_game(self):
        with patch.dict(plugins.resolved, card_game=False):
            for method, path in ROUTES:
                with self.subTest(path=path):
                    body = {"action": "hit"} if path.endswith("/act") else None
                    if path == "/play/blackjack/start":
                        body = {"players": 2, "level": "easy"}
                    if path == "/play/landlord/start":
                        body = {"level": "easy"}
                    if path == "/play/landlord/act":
                        body = {"action": "pass", "revision": 1}
                    self.assertEqual(self.call(method, path, body), (409, {"error": "plugin_off", "plugin": "card_game"}))
        self.assertIsNone(self.server.card_table.game)
        self.assertEqual((self.feed(), self.turns.made), ([], []))
