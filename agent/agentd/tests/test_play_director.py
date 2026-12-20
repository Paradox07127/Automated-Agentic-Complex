"""The card table's director: each game step's events to her C1 expression, gaze and table actions, BEAT apart, each
command traced; nobody deals, she raises a hand at her draws and stands, and every table goes out with a null deal and
each card's enhancement; a newer step drops what an older one still had to play."""
import random
import threading
import unittest
from unittest.mock import patch

import support
from api import play as play_api
from daemon.agentd_server import AgentdServer
from play import blackjack as bj
from play.blackjack import CHARACTER, USER
from play.director import Director, table
from play.table import Table
from test_blackjack import Rigged
from test_plugin_routes import request
from test_relics import give


def start(server):
    """POST /play/blackjack/start and the shell's ok receipt of the table's open it sent, on which the game begins; the
    start's status and the game as GET /play/blackjack then has it."""
    status, body = request(server, "POST", "/play/blackjack/start")
    if status != 200:
        return status, body
    opens = [item["data"] for item in server.feed.since(0) if item["event"] == "room" and "open" in item["data"]]
    if opens:
        request(server, "POST", "/play/blackjack/receipts", {"request_id": opens[-1]["request_id"], "seq": opens[-1]["seq"],
                                                             "ok": True})
    return status, request(server, "GET", "/play/blackjack")[1]


class Timers:
    """threading.Timer's shape: each made timer waits until run()."""
    def __init__(self):
        self.made = []

    def __call__(self, interval, fn, args=()):
        timer = _Timer(interval, fn, args)
        self.made.append(timer)
        return timer

    def run(self):
        for timer in sorted(self.made, key=lambda t: t.interval):
            if timer.started and not timer.cancelled:
                timer.fn(*timer.args)


class _Timer:
    def __init__(self, interval, fn, args):
        self.interval, self.fn, self.args = interval, fn, args
        self.started = self.cancelled = False

    def start(self):
        self.started = True

    def cancel(self):
        self.cancelled = True


def card(rank, suit, enh=None):
    return {"rank": rank, "suit": suit, "face_up": True, "enh": enh, "temp": False}


def draw(side, c, forced=False):
    return {"type": "draw", "side": side, "card": c, "forced": forced}


def game(events, busted=False, her=(), user=(), her_pile=None, user_pile=None, her_gone=(), user_gone=()):
    """A step's snapshot: each seat holds ten cards unless its pile (the enhancements of its backs from the bottom) says
    otherwise; her_gone, user_gone: each seat's cards discarded this round. The cards' uids run over her pile from its
    bottom, her discards and hand, then the user's pile, discards and hand from its last card, so the backs number in
    that order."""
    sides, uid = {}, 0
    for side, hand, backs, gone in ((CHARACTER, list(her), her_pile, list(her_gone)),
                                    (USER, list(user), user_pile, list(user_gone))):
        backs = [None] * (10 - len(hand) - len(gone)) if backs is None else list(backs)
        uids = list(range(uid, uid + len(backs)))
        uid += len(backs)
        for c in gone + (hand if side == CHARACTER else hand[::-1]):
            c["uid"], uid = uid, uid + 1
        sides[side] = {"busted": busted and side == CHARACTER, "hand": hand, "deck_backs": backs, "deck_uids": uids,
                       "discards": gone, "deck": hand + gone + [card(2, "clubs")] * len(backs)}
    return {"events": events, "sides": sides}


class DirectorTest(unittest.TestCase):
    def setUp(self):
        self.sent, self.traced, self.performed, self.timers = [], [], [], Timers()
        self.dancing = False
        self.director = Director(lambda event, data: self.sent.append((event, data)),
                                 lambda kind, trace_id, attrs: self.traced.append((kind, attrs)),
                                 lambda action, trace_id: self.performed.append(action), lambda: 4, lambda: "t-1",
                                 lambda: self.dancing, self.timers)

    def faces(self):
        return [data["tag"] for event, data in self.sent if event == "expression"]

    def looks(self):
        return [data["target"] for event, data in self.sent if event == "gaze"]

    def cards(self):
        return [data for event, data in self.sent if event == "cards"]

    def test_during_a_dance_the_table_sends_her_no_face_or_gaze_but_still_its_cards(self):
        self.dancing = True
        self.director.step(game([{"type": "game_start"}, {"type": "round_start"}]), lambda: True)
        self.timers.run()
        self.assertEqual((self.faces(), self.looks()), ([], []))
        self.assertEqual(len(self.cards()), 1)
        self.assertEqual([kind for kind, _ in self.traced], ["table.cards"])

    def test_a_round_starts_with_both_decks_full_and_its_end_puts_each_hand_back_on_its_own_deck(self):
        self.director.step(game([{"type": "game_start"}, {"type": "round_start"}]), lambda: True)
        self.timers.run()
        her, user = [card(10, "diamonds"), card(9, "clubs")], [card(10, "hearts")]
        self.director.step(game([{"type": "stand", "side": USER, "timeout": False},
                                 {"type": "stand", "side": CHARACTER, "timeout": False},
                                 {"type": "round_end", "winner": CHARACTER}], her=her, user=user), lambda: True)
        self.timers.run()
        start, end = self.cards()
        deck = lambda data, place: [(row["id"], row["order"], row["face"]) for row in data["cards"] if row["place"] == place]
        self.assertEqual((start["deal"], {row["place"] for row in start["cards"]}), (None, {"deck_her", "deck_user"}))
        self.assertEqual((deck(start, "deck_her"), deck(start, "deck_user")),
                         ([(f"u{k}", k, "down") for k in range(10)], [(f"u{10 + k}", k, "down") for k in range(10)]))
        self.assertEqual(end["deal"], None)
        self.assertEqual(deck(end, "deck_her"), [(f"u{k}", k, "down") for k in range(8)] + [("d10", 8, "down"), ("c9", 9, "down")])
        self.assertEqual(deck(end, "deck_user"), [(f"u{10 + k}", k, "down") for k in range(10)])
        self.assertEqual({row["place"] for row in end["cards"]}, {"deck_her", "deck_user"})

    def test_her_discard_sends_the_table_without_the_discarded_card(self):
        her = [card(2, "spades"), card(3, "hearts"), card(4, "clubs"), card(5, "diamonds")]
        step = game([draw(CHARACTER, her[3]), {"type": "discard", "side": CHARACTER, "card": her[0], "at": 0}],
                    her=her[1:], her_gone=her[:1])
        self.director.step(step, lambda: True)
        self.timers.run()
        self.assertEqual([[row["id"] for row in data["cards"] if row["place"] == "hand_her"] for data in self.cards()],
                         [["s2", "h3", "c4", "d5"], ["h3", "c4", "d5"]])

    def test_the_user_s_cards_keep_their_ids_when_she_gains_a_card(self):
        played = bj.Game(Rigged([10], [2]))
        first = played.snapshot()
        give(played, CHARACTER, "R24")
        played.act(bj.HIT)
        second = played.snapshot()
        self.assertIn("R24", [e.get("relic") for e in second["events"]])
        users = lambda data: {row["id"] for row in data["cards"] if row["place"] in ("deck_user", "hand_user")}
        last = max(n for n, e in enumerate(first["events"]) if e["type"] == "draw")
        self.assertEqual(users(table(first, last)), users(table(second, 0)))

    def test_an_older_step_s_beat_is_never_published_after_a_newer_step_s(self):
        traces, sent = iter(("older", "newer")), []
        newer = game([{"type": "stand", "side": CHARACTER, "timeout": False}])
        racing = []

        def publish(event, data):
            if data["trace_id"] == "older" and data.get("tag") == "confident" and not racing:
                # a newer step comes in while the older one's later beat publishes
                racing.append(threading.Thread(target=director.step, args=(newer, lambda: False)))
                racing[0].start()
                racing[0].join(0.3)
            sent.append(data["trace_id"])

        director = Director(publish, lambda kind, trace_id, attrs: None, lambda action, trace_id: None, lambda: 4,
                            lambda: next(traces), lambda: False, self.timers)
        her = [card(3, "clubs")]
        director.step(game([draw(CHARACTER, her[0]), {"type": "stand", "side": CHARACTER, "timeout": False}], her=her),
                      lambda: False)
        self.timers.made[0].fn(*self.timers.made[0].args)
        racing[0].join()
        self.assertEqual(sent, sorted(sent, key=("older", "newer").index))
        self.assertEqual(sent[-1], "newer")


class DirectorRouteTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        server.card_table = Table(random.Random(7), timer=Timers(), clock=lambda: 100.0)
        self.server = server
        self.addCleanup(server.server_close)
        self.timers = Timers()
        play_api.director(server, timer=self.timers)
        support.enable_plugins(self, "card_game")

    def events(self):
        return [(i["event"], i) for i in self.server.registry.intents_since(0) if i.get("event") in ("expression", "gaze")]

    def test_a_hidden_character_gets_nothing_and_leave_drops_the_rest(self):
        self.server.avatar["visible"] = False
        request(self.server, "POST", "/play/blackjack/start")
        self.assertEqual(self.events(), [])
        self.server.avatar["visible"] = True
        start(self.server)
        request(self.server, "POST", "/play/blackjack/leave")
        self.timers.run()
        self.assertEqual([i.get("tag") for e, i in self.events()], ["happy", None])


if __name__ == "__main__":
    unittest.main()
