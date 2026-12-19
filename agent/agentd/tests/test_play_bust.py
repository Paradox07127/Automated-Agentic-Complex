"""What the game shows on its draw key: the bust probability of the next draw, the no-cards and hand-full tips, and the
remaining pile sorted."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402
from play.shop import card  # noqa: E402

USER, CHARACTER = bj.USER, bj.CHARACTER


def cards(*specs):
    """Cards from rank or (rank, suit)."""
    return [card(*((spec, "spades") if isinstance(spec, int) else spec)) for spec in specs]


class BustProbabilityTest(unittest.TestCase):
    def setUp(self):
        self.game = bj.Game(random.Random(0))

    def side(self, hand, pile, seat=USER, base_cap=21, relics=()):
        s = self.game._seats[seat]
        s.hand, s.deck, s.base_cap, s.relics = cards(*hand), cards(*pile), base_cap, list(relics)
        s.round_cap = s.bonus = 0
        return self.game.snapshot()["sides"][seat]

    def test_share_of_the_pile_over_the_cap(self):
        # 15 points: 7 and K bust, A counts 1.
        self.assertEqual(self.side((10, 5), (1, 6, 7, 13, 2))["bust_pct"], 40)

    def test_rounds_half_up(self):
        self.assertEqual(self.side((10, 10), (2, 1, 1, 1, 1, 1, 1, 1))["bust_pct"], 13)
        self.assertEqual(self.side((10, 9), (3, 4, 2))["bust_pct"], 67)
        self.assertEqual(self.side((10, 9), (3, 1, 1))["bust_pct"], 33)

    def test_ace_in_the_pile_counts_one(self):
        self.assertEqual(self.side((10, 10), (1,))["bust_pct"], 0)
        self.assertEqual(self.side((10, 10), (1, 2))["bust_pct"], 50)

    def test_soft_ace_in_hand_counts_as_the_seat_has_it(self):
        self.assertEqual(self.side((1, 5), (6, 5))["bust_pct"], 50)

    def test_face_cards_count_ten(self):
        self.assertEqual(self.side((10, 2), (11, 12, 13, 9))["bust_pct"], 75)

    def test_raised_cap(self):
        self.assertEqual(self.side((10, 6), (13, 9), base_cap=25)["bust_pct"], 50)

    def test_empty_pile(self):
        side = self.side((10, 5), ())
        self.assertEqual((side["bust_pct"], side["pick_tip"], side["remaining"]), (0, "no_cards", []))

    def test_character_side_too(self):
        self.assertEqual(self.side((10, 5), (7, 2), seat=CHARACTER)["bust_pct"], 50)


class PickTipTest(unittest.TestCase):
    def setUp(self):
        self.game = bj.Game(random.Random(0))

    def tip(self, hand, pile, relics=()):
        s = self.game._seats[USER]
        s.hand, s.deck, s.relics = cards(*hand), cards(*pile), list(relics)
        return self.game.snapshot()["sides"][USER]["pick_tip"]

    def test_bust_while_the_seat_can_draw(self):
        self.assertEqual(self.tip((2, 3), (4,)), "bust")

    def test_no_cards(self):
        self.assertEqual(self.tip((2, 3), ()), "no_cards")

    def test_full_at_the_hand_cap(self):
        self.assertEqual(self.tip((1,) * bj.HAND_CAP, (4,)), "full")

    def test_r95_keeps_drawing_past_the_hand_cap(self):
        self.assertEqual(self.tip((1,) * bj.HAND_CAP, (4,), relics=("R95",)), "bust")


class RemainingTest(unittest.TestCase):
    def test_draw_pile_only_sorted_by_suit_then_rank(self):
        game = bj.Game(random.Random(0))
        s = game._seats[USER]
        s.hand, s.discards = cards(5), cards(6)
        s.deck = cards((13, "hearts"), (2, "spades"), (1, "hearts"), (9, "spades"))
        remaining = game.snapshot()["sides"][USER]["remaining"]
        self.assertEqual([(c["rank"], c["suit"]) for c in remaining],
                         [(2, "spades"), (9, "spades"), (1, "hearts"), (13, "hearts")])


if __name__ == "__main__":
    unittest.main()
