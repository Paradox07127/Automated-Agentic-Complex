"""The card table's director: each game step's events to her C1 expression, gaze and table actions, BEAT apart, each
command traced; nobody deals, she raises a hand at her draws and stands, and every table goes out with a null deal and
each card's enhancement; a newer step drops what an older one still had to play."""
import random
import threading
import unittest
from unittest.mock import patch

import support
import c1
from api import play as play_api
from daemon.agentd_server import AgentdServer
from play import blackjack as bj
from play.blackjack import CHARACTER, USER
from play.director import ACTIONS, BEAT, DECK, RAISE_HAND, USER_CARD, Director, beats, table
from play.table import Table
from test_blackjack import Rigged
from test_plugin_routes import request
from test_relics import give
from traces.trace_format import KINDS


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

    def test_the_table_maps_each_event_to_its_face_gaze_and_action(self):
        c = card(5, "clubs")
        self.assertEqual(beats({"type": "game_start"}, None), [("happy", {"kind": "user"}, None)])
        self.assertEqual(beats({"type": "round_start"}, None),
                         [("relaxed", {"kind": "user"}, None), (None, {"kind": "room_point", "point": DECK}, None)])
        self.assertEqual(beats(draw(CHARACTER, c), None), [("think", {"kind": "own_hand"}, RAISE_HAND)])
        self.assertEqual(beats(draw(CHARACTER, c, forced=True), None), [(None, {"kind": "own_hand"}, RAISE_HAND)])
        self.assertEqual(beats(draw(USER, c), None), [("puzzled", {"kind": "room_point", "point": USER_CARD}, None)])
        self.assertEqual(beats(draw(USER, c, forced=True), None), [(None, {"kind": "room_point", "point": USER_CARD}, None)])
        self.assertEqual(beats({"type": "stand", "side": CHARACTER, "timeout": False}, None),
                         [("confident", {"kind": "user"}, RAISE_HAND)])
        self.assertEqual(beats({"type": "stand", "side": USER, "timeout": True}, None), [])
        self.assertEqual(beats({"type": "bust", "side": CHARACTER}, None),
                         [("surprised", None, None), ("sad", {"kind": "own_hand"}, None)])
        self.assertEqual(beats({"type": "bust", "side": USER}, None), [("laugh", {"kind": "user"}, None)])
        self.assertEqual(beats({"type": "twenty_one", "side": CHARACTER}, None), [("confident", {"kind": "user"}, None)])
        self.assertEqual(beats({"type": "round_end", "winner": CHARACTER}, game([])), [("happy", {"kind": "user"}, None)])
        self.assertEqual([b[0] for b in beats({"type": "round_end", "winner": USER}, game([], busted=True))], ["sad"])
        self.assertEqual([b[0] for b in beats({"type": "round_end", "winner": USER}, game([]))], ["smug"])
        self.assertEqual(beats({"type": "round_end", "winner": None}, game([])), [("puzzled", None, None)])
        self.assertEqual([beats({"type": "game_end", "winner": w}, None)[0][0] for w in (USER, CHARACTER, None)],
                         ["sad", "happy", "puzzled"])

    def test_the_table_plays_only_her_raise_of_a_hand(self):
        self.assertEqual(ACTIONS, (RAISE_HAND,))

    def test_a_step_plays_its_first_beat_now_and_the_rest_beat_apart(self):
        her = [card(10, "spades"), card(6, "clubs"), card(9, "hearts")]
        step = game([draw(CHARACTER, her[2]), {"type": "bust", "side": CHARACTER, "points": 25}], her=her)
        self.director.step(step, lambda: True)
        self.assertEqual((self.faces(), self.looks(), self.performed), (["think"], [{"kind": "own_hand"}], [RAISE_HAND]))
        self.assertEqual([t.interval for t in self.timers.made], [BEAT, 2 * BEAT])
        self.timers.run()
        self.assertEqual(self.faces(), ["think", "surprised", "sad"])
        self.assertEqual(self.performed, [RAISE_HAND])
        for event, data in self.sent:
            self.assertEqual(c1.check_message({"event": event, "seq": 1, **data}), [], (event, data))
            self.assertEqual(data["turn_generation"], 4)

    def test_she_raises_a_hand_at_each_of_her_draws_and_stands_and_never_deals(self):
        her, user = [card(9, "hearts")], [card(3, "clubs")]
        step = game([draw(USER, user[0]), draw(CHARACTER, her[0]),
                     {"type": "stand", "side": USER, "timeout": False},
                     {"type": "stand", "side": CHARACTER, "timeout": False}], her=her, user=user)
        self.director.step(step, lambda: True)
        self.timers.run()
        self.assertEqual(self.performed, [RAISE_HAND, RAISE_HAND])
        self.assertEqual(self.faces(), ["puzzled", "think", "confident"])

    def test_during_a_dance_the_table_sends_her_no_face_or_gaze_but_still_its_cards(self):
        self.dancing = True
        self.director.step(game([{"type": "game_start"}, {"type": "round_start"}]), lambda: True)
        self.timers.run()
        self.assertEqual((self.faces(), self.looks()), ([], []))
        self.assertEqual(len(self.cards()), 1)
        self.assertEqual([kind for kind, _ in self.traced], ["table.cards"])

    def test_every_command_is_traced_in_its_kind(self):
        self.director.step(game([{"type": "game_start"}, {"type": "round_start"}]), lambda: True)
        self.timers.run()
        self.assertEqual([kind for kind, _ in self.traced],
                         ["face.expression", "gaze.target", "face.expression", "gaze.target", "table.cards",
                          "gaze.target"])
        self.assertEqual(len(self.traced), len(self.sent))
        for kind, attrs in self.traced:
            for key, ok in KINDS[kind].items():
                self.assertTrue(ok(attrs[key]), (kind, key, attrs))
        self.assertEqual(self.traced[-1][1]["event"], "round_start")

    def test_each_draw_flies_a_card_from_the_drawer_s_own_deck_with_a_null_deal(self):
        her = [card(7, "hearts"), card(12, "spades")]
        user = [card(2, "diamonds") for _ in range(4)] + [card(3, "clubs")]
        step = game([draw(CHARACTER, her[1]), draw(USER, user[4])], her=her, user=user)
        self.director.step(step, lambda: True)
        self.timers.run()
        first, second = self.cards()
        self.assertEqual([data["deal"] for data in (first, second)], [None, None])
        rows = {row["id"]: row for row in first["cards"]}
        self.assertEqual((rows["h7"], rows["s12"]), ({"id": "h7", "face": "up", "place": "hand_her", "order": 0, "enh": None},
                                                     {"id": "s12", "face": "up", "place": "hand_her", "order": 1, "enh": None}))
        # Back cards u0-u9 stand for her deck, u10-u19 for the user's; each of the user's draws takes its deck's top.
        self.assertEqual([(row["id"], row["order"]) for row in first["cards"] if row["place"] == "deck_her"],
                         [(f"u{k}", k) for k in range(8)])
        self.assertEqual([(row["id"], row["order"]) for row in first["cards"] if row["place"] == "hand_user"],
                         [("u19", 0), ("u18", 1), ("u17", 2), ("u16", 3)])  # the user held four cards before
        self.assertEqual([row["id"] for row in first["cards"] if row["place"] == "deck_user"], [f"u{k}" for k in range(10, 16)])
        self.assertEqual(len(rows), 20)
        user = {row["id"]: (row["place"], row["order"]) for row in second["cards"] if row["id"] in ("u14", "u15")}
        self.assertEqual(user, {"u14": ("deck_user", 4), "u15": ("hand_user", 4)})
        self.assertEqual(self.performed, [RAISE_HAND])
        for data in (first, second):
            self.assertEqual(c1.check_message({"event": "cards", "seq": 1, **data}), [], data)
            self.assertEqual((data["turn_generation"], data["trace_id"]), (4, "t-1"))
        traced = [attrs for kind, attrs in self.traced if kind == "table.cards"]
        self.assertEqual([(a["event"], a["deal"], a["her"], a["user"], a["deck"], a["gone"]) for a in traced],
                         [("draw:character", None, ["h7", "s12"], 4, 14, 0), ("draw:user", None, ["h7", "s12"], 5, 13, 0)])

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

    def test_a_bust_sends_the_table_with_that_seat_busted_until_the_round_ends(self):
        her, user = [card(10, "spades"), card(6, "clubs"), card(9, "hearts")], [card(3, "clubs")]
        self.director.step(game([draw(CHARACTER, her[2]), {"type": "bust", "side": CHARACTER, "points": 25}], busted=True, her=her),
                           lambda: True)
        self.timers.run()
        # A later step of the round: she is still busted at the user's draw; the round's end clears it.
        self.director.step(game([draw(USER, user[0]), {"type": "bust", "side": USER, "points": 23},
                                 {"type": "round_end", "winner": None}], busted=True, her=her, user=user), lambda: True)
        self.timers.run()
        self.director.step(game([{"type": "round_start"}]), lambda: True)
        self.assertEqual([(data["cards"] != [], data["busted"]) for data in self.cards()],
                         [(True, {"her": False, "user": False}), (True, {"her": True, "user": False}),
                          (True, {"her": True, "user": False}), (True, {"her": True, "user": True}),
                          (True, {"her": False, "user": False}), (True, {"her": False, "user": False})])
        for data in self.cards():
            self.assertEqual(c1.check_message({"event": "cards", "seq": 1, **data}), [], data)
        traced = [attrs["event"] for kind, attrs in self.traced if kind == "table.cards"]
        self.assertEqual(traced, ["draw:character", "bust:character", "draw:user", "bust:user", "round_end", "round_start"])

    def test_backs_tell_enhancements_number_the_user_s_cards_after_all_of_hers_and_discards_are_gone(self):
        her = [card(5, "hearts", "kingdom")]
        user = [card(2, "diamonds"), card(9, "clubs", "gold")]
        her_pile = ["gold"] + [None] * 10 + ["rewind"]  # twelve cards: she gained two in the shop
        drawn = card(4, "spades", "rewind")
        step = game([draw(USER, drawn), {"type": "discard", "side": USER, "card": drawn, "at": 2}],
                    her=her, user=user, her_pile=her_pile, user_pile=[None] * 7, user_gone=[drawn])
        first = table(step, 0)
        rows = {row["id"]: row for row in first["cards"]}
        self.assertEqual(c1.check_message({"event": "cards", "seq": 1, **first, "turn_generation": 1, "trace_id": "t"}), [])
        self.assertEqual((rows["u0"]["enh"], rows["u11"]["enh"], rows["u11"]["place"], rows["h5"]["enh"]),
                         ("gold", "rewind", "deck_her", "kingdom"))
        # Her thirteen cards take u0-u12, so the user's ten are u13-u22; before the discard the user held three.
        self.assertEqual([(row["id"], row["enh"]) for row in first["cards"] if row["place"] == "hand_user"],
                         [("u22", None), ("u21", "gold"), ("u20", "rewind")])
        self.assertEqual([row["id"] for row in first["cards"] if row["place"] == "deck_user"], [f"u{13 + k}" for k in range(7)])
        after = {row["id"]: row["place"] for row in table(step, 1)["cards"]}
        self.assertEqual((after["u20"], after["u21"], after["u22"]), ("gone", "hand_user", "hand_user"))

    def test_a_face_her_hand_shows_twice_is_listed_once(self):
        her = [card(10, "spades"), card(10, "spades", "gold")]
        rows = table(game([{"type": "round_start"}], her=her), 0)["cards"]
        self.assertEqual([row["id"] for row in rows if row["place"] == "hand_her"], ["s10"])
        self.assertEqual(c1.check_message({"event": "cards", "seq": 1, "cards": rows, "deal": None,
                                           "busted": {"her": False, "user": False}, "turn_generation": 1, "trace_id": "t"}), [])

    def test_the_deck_looks_aim_at_each_seat_s_deck(self):
        # Her seated root: room (0, 0, 1.97), facing -z, so her right is room -x; the decks' tops (cards.json deck_her and
        # deck_user) at about y 0.97.
        room = lambda p: (-p[0], p[1], 1.97 - p[2])
        for point, deck in ((DECK, (-0.69, 0.97, 0.77)), (USER_CARD, (0.702, 0.97, -0.88))):
            self.assertLess(max(abs(a - b) for a, b in zip(room(point), deck)), 0.02, (point, deck))

    def test_her_discard_sends_the_table_without_the_discarded_card(self):
        her = [card(2, "spades"), card(3, "hearts"), card(4, "clubs"), card(5, "diamonds")]
        step = game([draw(CHARACTER, her[3]), {"type": "discard", "side": CHARACTER, "card": her[0], "at": 0}],
                    her=her[1:], her_gone=her[:1])
        self.director.step(step, lambda: True)
        self.timers.run()
        self.assertEqual([[row["id"] for row in data["cards"] if row["place"] == "hand_her"] for data in self.cards()],
                         [["s2", "h3", "c4", "d5"], ["h3", "c4", "d5"]])

    def test_a_discarded_card_keeps_its_enhancement_back_on_the_deck_at_the_round_s_end(self):
        rewound = card(4, "spades", "rewind")
        step = game([{"type": "discard", "side": USER, "card": rewound, "at": 1},
                     {"type": "round_end", "winner": CHARACTER}], user=[card(9, "clubs")], user_gone=[rewound])
        deck = {row["id"]: row["enh"] for row in table(step, 1)["cards"] if row["place"] == "deck_user"}
        self.assertEqual((len(deck), deck["u18"]), (10, "rewind"))

    def test_a_draw_s_table_does_not_show_the_card_a_later_relic_of_the_step_gains(self):
        her = [card(9, "clubs")]
        step = game([draw(CHARACTER, her[0]), {"type": "relic", "side": CHARACTER, "relic": "R24", "effects": [
            {"type": "gain", "value": card(3, "hearts", "gold")}]}], her=her, her_pile=[None] * 4 + ["gold"] + [None] * 5)
        step["events"][1]["effects"][0]["value"]["uid"] = step["sides"][CHARACTER]["deck_uids"][4]
        deck = [row["enh"] for row in table(step, 0)["cards"] if row["place"] == "deck_her"]
        self.assertEqual(deck, [None] * 9)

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

    def test_a_newer_step_drops_the_older_beats_and_body_off_keeps_the_actions(self):
        her, user = [card(3, "clubs")], [card(2, "clubs")]
        self.director.step(game([draw(USER, user[0]), draw(CHARACTER, her[0])], her=her, user=user), lambda: False)
        self.director.step(game([{"type": "stand", "side": CHARACTER, "timeout": False}]), lambda: False)
        self.timers.run()
        self.assertEqual((self.faces(), self.performed), (["puzzled", "confident"], []))
        self.assertTrue(all(t.cancelled for t in self.timers.made))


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

    def test_a_started_game_greets_the_user_looks_at_the_deck_and_at_each_forced_card(self):
        status, body = start(self.server)
        self.assertEqual(status, 200)
        self.timers.run()
        sent = self.events()
        draws = {CHARACTER: [("gaze", "own_hand")], USER: [("gaze", "room_point")]}
        dealer = body["game"]["dealer"]
        self.assertEqual([(e, i.get("tag") or i["target"]["kind"]) for e, i in sent],
                         [("expression", "happy"), ("gaze", "user"), ("expression", "relaxed"), ("gaze", "user"),
                          ("gaze", "room_point"), *draws[dealer], *draws[USER if dealer == CHARACTER else CHARACTER]])
        for event, item in sent:
            self.assertEqual(c1.check_message(item), [])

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
