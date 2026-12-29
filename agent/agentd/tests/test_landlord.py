"""Rank equivalence, special plays and the three seats' control of the table."""
from pathlib import Path
import random
import sys
import threading
import time
import unittest
from collections import Counter
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play.blackjack import Game  # noqa: E402
from play.landlord import CannotBeat, IllegalAction, InvalidPattern, Landlord, certain, hints, moves, ordered  # noqa: E402
from play.table import NoGame, Table  # noqa: E402
from test_play_director import Timers  # noqa: E402


def cards(text):
    used = Counter()
    result = []
    for rank in text:
        result.append({"x": 52, "X": 53}[rank] if rank in "xX" else "3456789TJQKA2".index(rank) * 4 + used[rank])
        used[rank] += 1
    return result


def whole(text):
    return [m for m in moves(cards(text)) if len(m.cards) == len(text)]


class LandlordTest(unittest.TestCase):
    def test_block_the_last_single_instead_of_leading_low(self):
        self.assertEqual(ordered(cards("35A"), None, enemies=[1])[0].cards, tuple(cards("A")))
        self.assertEqual(ordered(cards("355"), None, enemies=[1])[0].kind, "pair")

    def test_a_lead_empties_a_combination_before_a_low_single_and_keeps_the_twos(self):
        self.assertEqual(ordered(cards("3456789JJK"), None)[0].kind, "straight")
        self.assertEqual(ordered(cards("3777JJK"), None)[0].kind, "triple_pair")
        self.assertEqual(ordered(cards("3667222"), None)[0].cards, tuple(cards("66")))

    def test_shapes_attachments_and_winning_plays(self):
        for hand, kind in [("2", "single"), ("33", "pair"), ("TTT", "triple"), ("3332", "triple_single"),
                           ("JJJAA", "triple_pair"), ("444456", "bomb_single"), ("AAAA4455", "bomb_pair"),
                           ("QQQKKK", "plane"), ("33344478", "plane_single"), ("333444xX", "plane_single"), ("3334445577", "plane_pair"),
                           ("TJQKA", "straight"), ("JJQQKK", "pairs"), ("2222", "bomb"), ("xX", "rocket")]:
            self.assertEqual([m.kind for m in whole(hand)], [kind], hand)
        for bad in ("3456", "JJQQ", "JQKA2", "KKAA22", "AAA222", "333344", "33334444", "33344456A", "3344552", "33344477"):
            self.assertFalse(whole(bad), bad)
        for high, low in (("xX", "2222"), ("3333", "2"), ("5555", "4444"), ("44455567", "3334442X"),
                          ("44433", "33322"), ("444456", "3333K2"), ("QQKKAA", "334455")):
            a, b = whole(high)[0], whole(low)[0]
            self.assertTrue(a.beats(b))
            self.assertFalse(b.beats(a))
        self.assertFalse(whole("456789")[0].beats(whole("34567")[0]))
        self.assertFalse(whole("555666")[0].beats(whole("334455")[0]))

    def test_hints_follow_the_game_s_order_and_leave_bombs_whole(self):
        shown = lambda hand, target=None: [m.kind for m in hints(cards(hand), target)]
        self.assertEqual(shown("33445"), ["single", "single", "single", "pair", "pair"])
        self.assertEqual(shown("34444"), ["single", "bomb"])
        self.assertEqual(shown("45555xX", whole("4")[0]), ["single", "single", "bomb", "rocket"])
        self.assertEqual(shown("5555", whole("44")[0]), ["bomb"])

    def test_bids_go_round_the_table_for_two_rounds_and_a_redeal_starts_at_the_next_seat(self):
        for bids, seats, landlord in (
                (["call", "decline", "decline"], [0, 2, 1], 0),
                (["decline", "decline", "call"], [0, 2, 1], 1),
                (["call", "call", "call", "decline", "call"], [0, 2, 1, 0, 2], 2),
                (["call", "call", "call", "decline", "decline"], [0, 2, 1, 0, 2], 1),
                (["call", "call", "decline", "call"], [0, 2, 1, 0], 0),
                (["decline", "call", "call", "call"], [0, 2, 1, 2], 2)):
            g = Landlord(random.Random(3), "easy")
            g._deal(0)
            turns = []
            for action in bids:
                self.assertEqual(g.phase, "bid", bids)
                turns.append(g.turn)
                g.step(action)
            self.assertEqual((turns, g.landlord, g.turn, len(g.hands[landlord])), (seats, landlord, landlord, 20), bids)
            self.assertEqual(sorted(sum(g.hands, [])), list(range(54)))
        g = Landlord(random.Random(3), "easy")
        g._deal(0)
        for _ in range(3):
            g.step("decline")
        self.assertEqual((g.deal, g.turn, g.snapshot()["kitty"]), (3, 2, []))

    def test_passes_return_the_lead_and_a_refused_play_says_why(self):
        g = Landlord(random.Random(7), "easy")
        g.phase, g.turn, g.landlord = "trick", 0, 0
        g.hands = [cards("3459A"), cards("6677"), cards("88TT")]
        for action, selection, error in (("pass", (), IllegalAction), ("play", (), IllegalAction),
                                         ("play", cards("33"), IllegalAction), ("play", cards("34"), InvalidPattern)):
            with self.assertRaises(IllegalAction) as refused:
                g.step(action, selection)
            self.assertIs(type(refused.exception), error)
        g.step("play", cards("A"))
        g.step("pass")
        g.step("pass")
        self.assertEqual((g.turn, g.target), (0, None))
        g.step("play", cards("5"))
        g.step("play", cards("T"))
        g.step("pass")
        with self.assertRaises(CannotBeat):
            g.step("play", cards("9"))
        self.assertEqual((g.snapshot()["hints"], g.snapshot()["playable"]), ([], False))
        g.hands[0] = cards("3333")
        g.target = whole("2")[0]
        self.assertEqual((len(g.snapshot()["hints"]), g.snapshot()["playable"]), (1, True))

    def test_a_farmer_blocks_the_landlord_who_would_go_out_over_their_partner(self):
        g = Landlord(random.Random(7), "easy")
        g.phase, g.turn, g.landlord = "trick", 2, 0
        g.hands = [cards("9"), cards("5X"), cards("34")]
        g.step("play", cards("3"))
        g.computer()
        self.assertEqual(g.history[-1]["cards"], cards("X"))

    def test_a_farmer_can_pass_to_their_partner_or_finish_for_both(self):
        g = Landlord(random.Random(7), "easy")
        g.phase, g.turn, g.landlord = "trick", 2, 0
        g.hands = [cards("9T"), cards("55"), cards("34")]
        g.step("play", cards("3"))
        g.computer()
        self.assertEqual(g.history[-1]["action"], "pass")
        g.step("pass")
        g.computer()
        self.assertEqual((g.phase, g.winner), ("game_over", 2))

    def test_a_sure_win_is_taken_over_the_partner_and_a_whole_hand_goes_out_at_once(self):
        g = Landlord(random.Random(7), "easy")
        g.phase, g.turn, g.landlord = "trick", 2, 1
        g.hands = [cards("QQ3"), cards("A"), cards("TT46")]
        g.step("play", cards("TT"))
        g.step("pass")
        g.computer()  # one card cannot beat a pair, and the 3 goes out next
        self.assertEqual(g.history[-1]["cards"], cards("QQ"))
        g = Landlord(random.Random(7), "easy")
        g.phase, g.turn, g.landlord = "trick", 0, 0
        g.hands = [cards("9992"), cards("TTT5"), cards("46")]
        g.history = [{"seat": 1, "action": "play", "cards": sorted(set(range(54)).difference(*g.hands))}]
        g.computer()  # the 2 is sure to win too, but only a trick later
        self.assertEqual(g.winner, 0)
        g = Landlord(random.Random(7), "hard")
        g.phase, g.turn, g.landlord = "trick", 0, 0
        g.hands = [cards("66222"), cards("45"), cards("78")]
        g.computer()
        self.assertEqual(g.winner, 0)

    def test_the_hard_level_beats_the_easy_one_on_the_same_deals_from_both_sides(self):
        won = 0
        for seed in range(20):
            for role in ("landlord", "farmers"):
                g = Landlord(random.Random(seed), "easy")
                while g.phase != "game_over":
                    g.level = "hard" if (g.turn == g.landlord) == (role == "landlord") else "easy"
                    g.computer()
                won += (g.winner == g.landlord) == (role == "landlord")
        self.assertGreaterEqual(won, 26, "of 40 games")

    def test_a_play_with_wings_is_beaten_only_by_one_whose_wings_can_be_had(self):
        hand = cards("555667")
        lead = [m for m in moves(hand) if m.kind == "triple_pair"]
        for others, sure in (("AAAKJ89", lead), ("AAAKK89", [])):
            unseen = cards(others)
            played = set(range(54)).difference(hand, unseen)
            self.assertEqual(certain(hand, lead, enemies=(5,), played=played), sure, others)


class ThinkingTest(unittest.TestCase):
    """What the user does while a computer or their own step still thinks."""

    def setUp(self):
        self.thinks, self.on, self.steps, self.timers, self.threads = threading.Event(), threading.Event(), [], Timers(), []
        self.addCleanup(self.on.set)
        self.table = Table(random.Random(3), timer=self.timers)
        self.table.stepped = lambda *step: self.steps.append(step)

    def slowly(self, game, *_):
        self.thinks.set()
        self.on.wait(10)

    def run_aside(self, fn):
        thread = threading.Thread(target=fn, daemon=True)
        thread.start()
        self.threads.append(thread)

    def dealt(self):
        """A game of twenty-one past its opening reveal."""
        _, game = self.table.start(Game)
        self.table.begin(game)
        [reveal] = [timer for timer in self.timers.made if timer.args[1] == "reveal" and not timer.cancelled]
        reveal.fn(*reveal.args)
        self.steps.clear()
        return game

    def done(self):
        self.on.set()
        for thread in self.threads:
            thread.join(10)

    def test_the_table_is_read_and_left_while_a_computer_thinks(self):
        class Theirs(Landlord):
            def __init__(self, rng):
                super().__init__(rng, "easy")
                self.turn = 1
        with patch.dict("play.table.STEPS", computer=self.slowly):
            view, game = self.table.start(Theirs)
            self.table.begin(game)
            self.run_aside(self.timers.run)
            self.assertTrue(self.thinks.wait(10))
            reads = []
            reader = threading.Thread(target=lambda: reads.extend((self.table.view(), self.table.leave()[0])), daemon=True)
            reader.start()
            reader.join(5)
            self.assertEqual(reads, [view, {"game": None}])
            self.done()
        self.assertEqual((self.steps, game.history), ([], []))

    def test_a_step_that_waited_for_another_is_not_taken_in_the_next_game(self):
        self.dealt()
        refused = []

        def again():
            try:
                self.table.act("hit")
            except NoGame:
                refused.append(True)
        with patch.object(Game, "act", self.slowly):
            for step in (again, again):
                self.run_aside(step)
            self.assertTrue(self.thinks.wait(10))
            time.sleep(.05)  # the second waits for the first
            self.table.leave()
            began = []
            self.run_aside(lambda: began.append(self.dealt()))
            self.threads[-1].join(5)
            [new] = began  # the step still under way holds up no other game
            before = new.snapshot()
        self.done()
        self.assertEqual((refused, new.snapshot()), ([True, True], before))

    def test_the_wait_for_the_user_does_not_end_the_game_in_the_middle_of_their_step(self):
        gone = []
        self.table.away = gone.append
        self.dealt()
        [away] = [timer for timer in self.timers.made if timer.args[1] == "away" and not timer.cancelled]
        with patch.object(Game, "act", self.slowly):
            self.run_aside(lambda: self.table.act("hit"))
            self.assertTrue(self.thinks.wait(10))
            self.run_aside(lambda: away.fn(*away.args))
            time.sleep(.05)
            self.done()
        self.assertEqual(gone, [])

    def test_a_move_made_as_the_wait_for_the_user_ends_is_refused_not_lost(self):
        class Mine(Landlord):
            def __init__(self, rng):
                super().__init__(rng, "easy")
                self.turn = 0
        for kind, move in ((None, lambda rev: self.table.act("hit")), (Mine, lambda rev: self.table.landlord("call", rev, []))):
            if kind is None:
                game = self.dealt()
            else:
                game = self.table.start(kind)[1]
                self.table.begin(game)
            taken, rev = [], self.table._armed

            def late():
                try:
                    taken.append(move(rev))
                except (NoGame, IllegalAction):
                    pass

            def away(gone):
                self.run_aside(late)
                time.sleep(.05)
                self.table.leave(gone)
            self.table.away = away
            [timer] = [t for t in self.timers.made if t.args[1] == "away" and not t.cancelled]
            timer.fn(*timer.args)
            self.done()
            self.assertEqual((taken, self.table.game), ([], None), kind)
