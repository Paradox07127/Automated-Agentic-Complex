"""The card table as the renderer gets it; start and Timers drive a game for the other card table tests."""
import unittest
from collections import Counter

import support  # noqa: F401
from play import blackjack as bj
from play.blackjack import CHARACTER, SUITS
from play.shop import card
from play.director import RAISE_HAND, Director, beats, cut, guest_actions, table
from test_blackjack import Rigged
from support import fetch


def end_reveal(server):
    """The table's timer of the opening reveal fires."""
    [timer] = [t for t in server.card_table._timers if t.args[1] == "reveal"]
    timer.fn(*timer.args)


def start(server):
    """POST /play/blackjack/start, the shell's ok receipt of the table's open it sent, on which the game begins, and the
    end of the opening reveal; the start's status and the game as GET /play/blackjack then has it."""
    status, body = fetch(server, "POST", "/play/blackjack/start", {"players": 2, "level": "easy"})
    if status != 200:
        return status, body
    opens = [item["data"] for item in server.feed.since(0) if item["event"] == "room" and "open" in item["data"]]
    if opens:
        fetch(server, "POST", "/play/blackjack/receipts", {"request_id": opens[-1]["request_id"], "seq": opens[-1]["seq"],
                                                             "ok": True})
    end_reveal(server)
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

    def _director(self, timers, clock=lambda: 0.0):
        shown, acts = [], []
        director = Director(lambda name, data: shown.append(data) if name == "cards" else None, lambda *a, **k: None,
                            lambda action, trace: acts.append(action), lambda: 1, lambda: "t", lambda: False, timers, clock)
        return director, shown, acts

    def test_every_step_lays_its_cards_at_once_so_a_quick_next_step_loses_none(self):
        played = bj.Game(Rigged([10, 5], [2]))
        played._gain_relic("user", "R24")
        played._seats[CHARACTER].stood = True
        timers = Timers()
        director, shown, _ = self._director(timers)
        director.step(played.snapshot(), lambda: True)
        self.assertEqual({r["place"] for r in shown[0]["cards"]}, {"deck_her", "deck_user"})  # the deal leaves full decks
        self.assertEqual(len(shown), 1)
        timers.run()  # the round's shuffle and first cards
        played.act(bj.HIT)
        director.step(played.snapshot(), lambda: True)
        self.assertNotEqual(shown[-1]["cards"], table(played.snapshot())["cards"])  # the choices show before the cards move
        timers.run()
        self.assertEqual(shown[-1]["cards"], table(played.snapshot())["cards"])

    def test_a_step_during_the_shuffle_lets_it_end_before_its_own_cards(self):
        for pressed in (0.1, 0.5, 1.0):
            played, now, timers = bj.Game(Rigged([2, 3], [2, 3])), [0.0], Timers()
            director, shown, _ = self._director(timers, lambda: now[0])
            first = played.snapshot()
            director.step(first, lambda: True)
            for timer in [t for t in timers.made if t.interval < pressed]:
                timer.fn(*timer.args)
            now[0] = pressed
            played.act(bj.HIT)
            director.step(played.snapshot(), lambda: True)
            timers.run()
            piles = table(first, dealt=False)
            self.assertEqual([s["cards"] for s in shown], [s["cards"] for s in (
                piles, cut(piles), piles, table(first), table(played.snapshot()))], pressed)

    def test_the_hands_lie_open_until_the_summary_ends(self):
        played = bj.Game(Rigged([10], [2]), 2)
        timers = Timers()
        director, shown, _ = self._director(timers)
        for _ in range(60):
            if played.phase != "play":
                break
            played.act(bj.STAND) if "user" in played.choosing() else played.advance()
        self.assertEqual(played.phase, "round_over")
        director.step(played.snapshot(), lambda: True)
        timers.run()
        hands = Counter(r["place"] for r in shown[-1]["cards"] if r["place"].startswith("hand_"))
        self.assertEqual(hands, {place: len(played.snapshot()["sides"][side]["hand"]) for side, place in
                                 (("user", "hand_user"), ("character", "hand_her"), ("guest1", "hand_left"), ("guest2", "hand_right"))})
        played.end_summary()
        director.step(played.snapshot(), lambda: True)
        self.assertFalse([r for r in shown[-1]["cards"] if r["place"].startswith("hand_")])

    def test_two_cards_of_one_face_both_lie_on_the_table(self):
        game = bj.Game(Rigged([10], [2]), 2).snapshot()
        hers, left = game["sides"]["character"]["hand"], game["sides"]["guest1"]["hand"]
        left[0].update(suit=hers[0]["suit"], rank=hers[0]["rank"])
        rows = table(game)["cards"]
        self.assertEqual(len({r["id"] for r in rows}), len(rows))
        [second] = [r for r in rows if r["place"] == "hand_left"]
        self.assertEqual((second["id"], second["face"]), (f"u{SUITS.index(hers[0]['suit']) * 13 + hers[0]['rank'] - 1}", "up"))
        self.assertEqual(sum(r["place"].startswith("deck_") for r in rows),
                         sum(len(side["deck_uids"]) for side in game["sides"].values()))

    def test_a_second_card_of_a_face_takes_no_card_from_the_user_s_hand(self):
        game = bj.Game(Rigged([10], [2]), 2).snapshot()
        sides = game["sides"].values()
        users, hers, left = (game["sides"][side]["hand"] for side in ("user", "character", "guest1"))
        suit, rank = divmod(sorted(c["uid"] for side in sides for c in side["deck"]).index(users[0]["uid"]), 13)
        same = dict(suit=SUITS[suit], rank=rank + 1)
        for uid in (hers[0]["uid"], left[0]["uid"]):  # both have the face that the user's card has the number of
            for row in [c for side in sides for c in side["deck"] + side["hand"]]:
                if row["uid"] == uid:
                    row.update(same)
        mine = lambda: [r["id"] for r in table(game)["cards"] if r["place"] == "hand_user"]  # noqa: E731
        both = mine()
        left.clear()
        self.assertEqual(mine(), both)

    def test_more_cards_than_the_table_has_leave_every_hand_and_deck_on_it(self):
        played = bj.Game(Rigged([10], [2]), 2)
        for seat in reversed(played._seats.values()):
            seat.deck[:0] = [card(5, "clubs") for _ in range(8)]
        played.act(bj.HIT)
        game = played.snapshot()
        rows = table(game)["cards"]
        self.assertEqual((len(rows), len({r["id"] for r in rows})), (64, 64))
        self.assertEqual(sum(r["place"] == "hand_user" for r in rows), len(game["sides"]["user"]["hand"]))
        self.assertEqual({r["place"] for r in rows if r["place"].startswith("deck_")}, {"deck_her", "deck_user", "deck_left", "deck_right"})

    def test_the_opening_shows_every_seat_s_deck_and_gathers_it_again(self):
        game = bj.Game(Rigged([2, 3, 4, 5, 6, 7, 8, 9, 10, 11], [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]))
        opening = {**game.snapshot(), "reveal_left_s": 7.0}
        timers = Timers()
        director, shown, _ = self._director(timers)
        director.step(opening, lambda: True)
        for timer in sorted(timers.made, key=lambda t: t.interval):
            timer.fn(*timer.args)
        piles, faces, gathered = (item["cards"] for item in shown)
        self.assertEqual({r["place"] for r in piles}, {"deck_her", "deck_user"})
        self.assertEqual(Counter(r["place"] for r in faces), {"hand_her": 10, "hand_user": 10})
        self.assertEqual({r["face"] for r in faces if r["place"] == "hand_her"}, {"up"})
        self.assertEqual(Counter((r["place"], r["face"]) for r in gathered), {("deck_her", "down"): 10, ("deck_user", "down"): 10})
        self.assertEqual({r["id"] for r in gathered}, {r["id"] for r in faces})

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
        self.assertEqual(users(table(first)), users(table(second)))

    def test_she_raises_her_hand_once_when_she_draws(self):
        draw = lambda side: {"type": "draw", "side": side, "forced": True, "card": {"uid": 1, "enh": None}}
        game = {**bj.Game(Rigged([10], [2])).snapshot(), "events": [draw(CHARACTER), draw("user")]}
        director, _, acts = self._director(Timers())
        director.step(game, lambda: True)
        self.assertEqual(acts, [RAISE_HAND])
