"""Rank equivalence, special plays and the three seats' control of the table."""
from pathlib import Path
import random
import sys
import unittest
from collections import Counter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play.landlord import IllegalAction, Landlord, moves, ordered  # noqa: E402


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

    def test_shapes_attachments_and_winning_plays(self):
        for hand, kind in [("2", "single"), ("33", "pair"), ("TTT", "triple"), ("3332", "triple_single"),
                           ("JJJAA", "triple_pair"), ("444456", "bomb_single"), ("AAAA4455", "bomb_pair"),
                           ("QQQKKK", "plane"), ("33344477", "plane_single"), ("3334445577", "plane_pair"),
                           ("TJQKA", "straight"), ("JJQQKK", "pairs"), ("2222", "bomb"), ("xX", "rocket")]:
            self.assertEqual([m.kind for m in whole(hand)], [kind], hand)
        for bad in ("3456", "JJQQ", "JQKA2", "KKAA22", "AAA222", "333344", "33334444", "33344456A", "3344552"):
            self.assertFalse(whole(bad), bad)
        for high, low in (("xX", "2222"), ("3333", "2"), ("5555", "4444"), ("44455567", "3334442X"),
                          ("44433", "33322"), ("444456", "3333K2"), ("QQKKAA", "334455")):
            a, b = whole(high)[0], whole(low)[0]
            self.assertTrue(a.beats(b))
            self.assertFalse(b.beats(a))
        self.assertFalse(whole("456789")[0].beats(whole("34567")[0]))
        self.assertFalse(whole("555666")[0].beats(whole("334455")[0]))

    def test_redeal_challenge_and_passes(self):
        g = Landlord(random.Random(3))
        for _ in range(3):
            g.step("decline")
        self.assertEqual((g.deal, g.snapshot()["kitty"]), (2, []))
        first = g.turn
        for action in ("call", "call", "decline", "call"):
            g.step(action)
        self.assertEqual((g.turn, g.landlord, len(g.hands[first])), (first, first, 20))
        self.assertEqual(sorted(sum(g.hands, [])), list(range(54)))
        for action, selection in (("pass", []), ("play", []), ("play", [g.hands[first][0]] * 2),
                                  ("play", [g.hands[(first + 1) % 3][0]])):
            with self.assertRaises(IllegalAction):
                g.step(action, selection)
        g.step("play", [g.hands[first][-1]])
        g.step("pass")
        g.step("pass")
        self.assertEqual((g.turn, g.target), (first, None))

    def test_a_farmer_can_pass_to_their_partner_or_finish_for_both(self):
        g = Landlord(random.Random(7))
        g.phase, g.turn, g.landlord = "trick", 1, 0
        g.hands = [cards("9"), cards("34"), cards("55")]
        g.step("play", cards("3"))
        g.computer()
        self.assertEqual(g.history[-1]["action"], "pass")
        g.step("pass")
        g.computer()
        self.assertEqual((g.phase, g.winner), ("game_over", 1))
