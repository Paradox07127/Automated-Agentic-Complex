"""The card table as the renderer gets it; start and Timers drive a game for the other card table tests."""
import unittest
from collections import Counter

import support  # noqa: F401
from play import blackjack as bj
from play.blackjack import CHARACTER
from play.director import RAISE_HAND, TAKE_CARD, Director, beats, guest_actions, table
from test_blackjack import Rigged
from support import fetch


def start(server):
    """POST /play/blackjack/start and the shell's ok receipt of the table's open it sent, on which the game begins; the
    start's status and the game as GET /play/blackjack then has it."""
    status, body = fetch(server, "POST", "/play/blackjack/start", {"players": 2, "level": "easy"})
    if status != 200:
        return status, body
    opens = [item["data"] for item in server.feed.since(0) if item["event"] == "room" and "open" in item["data"]]
    if opens:
        fetch(server, "POST", "/play/blackjack/receipts", {"request_id": opens[-1]["request_id"], "seq": opens[-1]["seq"],
                                                             "ok": True})
    return status, fetch(server, "GET", "/play/blackjack")[1]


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


class TableTest(unittest.TestCase):
    def test_landlord_shows_only_public_faces_and_reacts_to_her_play(self):
        events, actions = [], []
        director = Director(lambda name, data: events.append((name, data)), lambda *a, **k: None,
                            lambda action, trace: actions.append(action), lambda: 1, lambda: "t", lambda: False)
        game = dict(mode="landlord", counts=[17, 18, 17], target=[40, 41], winner=None, turn=2,
                    history=[{"seat": 1, "action": "play"}])
        director.step(game, lambda: True)
        rows = dict(events)["cards"]["cards"]
        self.assertEqual([c["id"] for c in rows if c["face"] == "up"], ["s13", "h13"])
        self.assertEqual(Counter(c["place"] for c in rows), {"held_left": 17, "held_right": 18, "hand_her": 2})
        self.assertEqual(len({c["id"] for c in rows}), 37)
        self.assertEqual(actions, [RAISE_HAND])
        game["guests"] = ["guest"]
        self.assertFalse(guest_actions(game))
        game["history"] = [{"seat": 2, "action": "play"}]
        self.assertEqual(guest_actions(game), [RAISE_HAND])

    def test_the_table_ends_each_step_as_the_game_has_it(self):
        played = bj.Game(Rigged([10, 5], [2]))
        played._gain_relic("user", "R24")
        played._seats[CHARACTER].stood = True
        timers, shown = Timers(), []
        director = Director(lambda name, data: shown.append(data["cards"]) if name == "cards" else None, lambda *a, **k: None,
                            lambda *a: None, lambda: 1, lambda: "t", lambda: False, timers)
        director.step(played.snapshot(), lambda: True)
        played.act(bj.HIT)  # the card R24 gains comes after the last draw, and the first deal's beats still wait
        director.step(played.snapshot(), lambda: True)
        timers.run()
        self.assertEqual(shown[-1], table(played.snapshot(), len(played.snapshot()["events"]))["cards"])
        director.step(played.snapshot() | {"events": []}, lambda: True)
        self.assertEqual(shown[-1], table(played.snapshot(), 99)["cards"])

    def test_a_guest_s_win_is_a_loss_for_her(self):
        game = bj.Game(Rigged([10], [2]), 1).snapshot()
        self.assertEqual([beats({"type": kind, "winner": "guest1"}, game)[0][0] for kind in ("round_end", "game_end")], ["smug", "sad"])
        self.assertEqual(beats({"type": "game_end", "winner": None}, game)[0][0], "puzzled")

    def test_a_draw_moves_only_the_acting_guest_even_with_an_empty_seat(self):
        game = {"guests": [None, "guest"], "events": [{"type": "draw", "side": "guest2"}]}
        self.assertEqual(guest_actions(game), [None, RAISE_HAND])

    def test_the_user_s_cards_keep_their_ids_when_she_gains_a_card(self):
        played = bj.Game(Rigged([10], [2]))
        first = played.snapshot()
        played._gain_relic(CHARACTER, "R24")
        played.act(bj.HIT)
        second = played.snapshot()
        self.assertIn("R24", [e.get("relic") for e in second["events"]])
        users = lambda data: {row["id"] for row in data["cards"] if row["place"] in ("deck_user", "hand_user")}
        last = max(n for n, e in enumerate(first["events"]) if e["type"] == "draw")
        self.assertEqual(users(table(first, last)), users(table(second, 0)))

    def test_a_character_with_her_own_clip_takes_her_card_and_the_next_beat_waits_for_her_hand(self):
        draw = lambda side: {"type": "draw", "side": side, "forced": True, "card": {"uid": 1, "enh": None}}
        game = {**bj.Game(Rigged([10], [2])).snapshot(), "events": [draw(CHARACTER), draw("user")]}
        for take, act, times in (((.75, 2.05), TAKE_CARD, [.75, 2.05]), (None, RAISE_HAND, [1.0])):
            with self.subTest(action=act):
                timers, said, acts = Timers(), [], []
                Director(lambda name, data: said.append(name), lambda *a, **k: None, lambda action, trace: acts.append(action),
                         lambda: 1, lambda: "t", lambda: False, timers, take=lambda: take).step(game, lambda: True)
                self.assertEqual((acts, [t.interval for t in timers.made]), ([act], times))
                self.assertEqual(said.count("cards"), 0 if take else 1, "the card leaves her deck under her hand")
                timers.run()
                self.assertEqual(said.count("cards"), 2)
