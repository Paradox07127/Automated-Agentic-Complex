"""The card table's director: each game step's events to her C1 expression, gaze and table actions, BEAT apart, each
command traced; a newer step drops what an older one still had to play."""
import random
import unittest
from unittest.mock import patch

import support
import c1
from api import play as play_api
from daemon.agentd_server import AgentdServer
from play.blackjack import CHARACTER, USER
from play.director import BEAT, CARD, DEAL, DECK, RAISE_HAND, Director, beats
from play.table import Table
from test_plugin_routes import request
from traces.trace_format import KINDS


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


def card(rank, suit):
    return {"rank": rank, "suit": suit, "face_up": True}


def game(events, busted=False, her=(), user=()):
    return {"events": events, "sides": {CHARACTER: {"busted": busted, "hand": list(her)},
                                        USER: {"busted": False, "hand": list(user)}}}


class DirectorTest(unittest.TestCase):
    def setUp(self):
        self.sent, self.traced, self.performed, self.timers = [], [], [], Timers()
        self.director = Director(lambda event, data: self.sent.append((event, data)),
                                 lambda kind, trace_id, attrs: self.traced.append((kind, attrs)),
                                 lambda action, trace_id: self.performed.append(action), lambda: 4, lambda: "t-1", self.timers)

    def faces(self):
        return [data["tag"] for event, data in self.sent if event == "expression"]

    def looks(self):
        return [data["target"] for event, data in self.sent if event == "gaze"]

    def test_the_table_maps_each_event_to_its_face_gaze_and_action(self):
        self.assertEqual(beats({"type": "game_start"}, None), [("happy", {"kind": "user"}, None)])
        self.assertEqual(beats({"type": "round_start"}, None),
                         [("relaxed", {"kind": "user"}, None), (None, {"kind": "room_point", "point": DECK}, None)])
        self.assertEqual(beats({"type": "hit", "side": CHARACTER}, None), [("think", {"kind": "own_hand"}, RAISE_HAND)])
        self.assertEqual(beats({"type": "hit", "side": USER}, None), [("puzzled", {"kind": "user"}, None)])
        self.assertEqual(beats({"type": "deal", "side": USER}, None),
                         [(None, {"kind": "room_point", "point": CARD[USER]}, DEAL[USER])])
        self.assertEqual(beats({"type": "bust", "side": CHARACTER}, None),
                         [("surprised", None, None), ("sad", {"kind": "own_hand"}, None)])
        self.assertEqual(beats({"type": "bust", "side": USER}, None), [("laugh", {"kind": "user"}, None)])
        self.assertEqual(beats({"type": "twenty_one", "side": CHARACTER}, None), [("confident", {"kind": "user"}, None)])
        self.assertEqual(beats({"type": "round_end", "winner": CHARACTER}, game([])), [("happy", {"kind": "user"}, None)])
        self.assertEqual([b[0] for b in beats({"type": "round_end", "winner": USER}, game([], busted=True))], ["sad"])
        self.assertEqual([b[0] for b in beats({"type": "round_end", "winner": USER}, game([]))], ["smug"])
        self.assertEqual(beats({"type": "round_end", "winner": None}, game([])), [("puzzled", None, None)])
        self.assertEqual([b[0] for b in beats({"type": "game_end", "winner": USER}, None)], ["sad"])
        self.assertEqual(beats({"type": "stand", "side": USER}, None), [])

    def test_a_step_plays_its_first_beat_now_and_the_rest_beat_apart(self):
        step = game([{"type": "hit", "side": CHARACTER}, {"type": "deal", "side": CHARACTER, "card": card(9, "hearts")},
                     {"type": "bust", "side": CHARACTER, "points": 25}], her=[card(10, "spades"), card(6, "clubs"),
                                                                              card(9, "hearts")])
        self.director.step(step, lambda: True)
        self.assertEqual((self.faces(), self.looks(), self.performed), (["think"], [{"kind": "own_hand"}], [RAISE_HAND]))
        self.assertEqual([t.interval for t in self.timers.made], [BEAT, 2 * BEAT, 3 * BEAT])
        self.timers.run()
        self.assertEqual(self.faces(), ["think", "surprised", "sad"])
        self.assertEqual(self.performed, [RAISE_HAND, DEAL[CHARACTER]])
        for event, data in self.sent:
            self.assertEqual(c1.check_message({"event": event, "seq": 1, **data}), [], (event, data))
            self.assertEqual(data["turn_generation"], 4)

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

    def cards(self):
        return [data for event, data in self.sent if event == "cards"]

    def test_each_deal_sends_the_whole_table_with_the_card_it_deals(self):
        her = [card(7, "hearts"), card(12, "spades")]
        step = game([{"type": "hit", "side": CHARACTER}, {"type": "deal", "side": CHARACTER, "card": her[1]},
                     {"type": "hit", "side": USER}, {"type": "deal", "side": USER, "card": card(3, "clubs")}],
                    her=her, user=[card(2, "diamonds")] * 5)
        self.director.step(step, lambda: True)
        self.timers.run()
        first, second = self.cards()
        self.assertEqual([data["deal"] for data in (first, second)],
                         [{"id": "s12", "action": "playcard_deal_self", "to": "her"},
                          {"id": "u0", "action": "playcard_deal_out", "to": "user"}])
        rows = {row["id"]: row for row in first["cards"]}
        self.assertEqual(len(rows), 56)
        self.assertEqual((rows["h7"], rows["s12"]), ({"id": "h7", "face": "up", "place": "her", "order": 0},
                                                     {"id": "s12", "face": "up", "place": "her", "order": 1}))
        self.assertEqual([rows[f"u{j}"]["place"] for j in range(4)], ["user"] * 4)  # the user held four cards before
        self.assertEqual([row["id"] for row in first["cards"] if row["place"] == "deck"][:3], ["s1", "s2", "s3"])
        flights = {row["id"]: (row["place"], row["order"]) for row in second["cards"] if row["id"].startswith("u")}
        self.assertEqual(flights, {"u0": ("user", 4), "u1": ("user", 1), "u2": ("user", 2), "u3": ("user", 3)})
        self.assertEqual(self.performed, [RAISE_HAND, DEAL[CHARACTER], DEAL[USER]])
        for data in (first, second):
            self.assertEqual(c1.check_message({"event": "cards", "seq": 1, **data}), [], data)
            self.assertEqual((data["turn_generation"], data["trace_id"]), (4, "t-1"))
        traced = [attrs for kind, attrs in self.traced if kind == "table.cards"]
        self.assertEqual([(a["event"], a["her"], a["user"], a["deck"], a["gone"]) for a in traced],
                         [("deal:character", ["h7", "s12"], 4, 50, 0), ("deal:user", ["h7", "s12"], 4, 50, 0)])

    def test_a_round_starts_with_every_card_in_the_deck_and_its_end_takes_them_away(self):
        self.director.step(game([{"type": "game_start"}, {"type": "round_start"}]), lambda: True)
        self.timers.run()
        her, user = [card(10, "diamonds"), card(9, "clubs")], [card(10, "hearts")]
        self.director.step(game([{"type": "stand", "side": USER}, {"type": "stand", "side": CHARACTER},
                                 {"type": "round_end", "winner": CHARACTER}], her=her, user=user), lambda: True)
        start, end = self.cards()
        self.assertEqual(start["deal"], None)
        self.assertEqual({row["place"] for row in start["cards"]}, {"deck"})
        self.assertEqual([row["order"] for row in start["cards"]], list(range(56)))
        gone = [(row["id"], row["order"]) for row in end["cards"] if row["place"] == "gone"]
        self.assertEqual((gone, end["deal"]), ([("d10", 0), ("c9", 1), ("u0", 0)], None))
        self.assertEqual(len(end["cards"]), 56)

    def test_a_newer_step_drops_the_older_beats_and_body_off_keeps_the_actions(self):
        self.director.step(game([{"type": "hit", "side": USER}, {"type": "hit", "side": CHARACTER}]), lambda: False)
        self.director.step(game([{"type": "stand", "side": USER}]), lambda: False)
        self.timers.run()
        self.assertEqual((self.faces(), self.performed), (["puzzled"], []))
        self.assertTrue(all(t.cancelled for t in self.timers.made))


class DirectorRouteTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        server.card_table = Table(random.Random(7))
        self.server = server
        self.addCleanup(server.server_close)
        self.timers = Timers()
        play_api.director(server, timer=self.timers)
        support.enable_plugins(self, "card_game")

    def events(self):
        return [(i["event"], i) for i in self.server.registry.intents_since(0) if i["event"] in ("expression", "gaze")]

    def test_a_started_game_greets_the_user_and_looks_at_the_deck(self):
        self.assertEqual(request(self.server, "POST", "/play/blackjack/start")[0], 200)
        self.timers.run()
        sent = self.events()
        self.assertEqual([(e, i.get("tag") or i["target"]["kind"]) for e, i in sent],
                         [("expression", "happy"), ("gaze", "user"), ("expression", "relaxed"), ("gaze", "user"),
                          ("gaze", "room_point")])
        for event, item in sent:
            self.assertEqual(c1.check_message(item), [])

    def test_a_hidden_character_gets_nothing_and_leave_drops_the_rest(self):
        self.server.avatar["visible"] = False
        request(self.server, "POST", "/play/blackjack/start")
        self.assertEqual(self.events(), [])
        self.server.avatar["visible"] = True
        request(self.server, "POST", "/play/blackjack/start")
        request(self.server, "POST", "/play/blackjack/leave")
        self.timers.run()
        self.assertEqual([i.get("tag") for e, i in self.events()], ["happy", None])


if __name__ == "__main__":
    unittest.main()
