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

    def test_soft_ace_in_hand_counts_as_the_seat_has_it(self):
        self.assertEqual(self.side((1, 5), (6, 5))["bust_pct"], 50)

    def test_empty_pile(self):
        side = self.side((10, 5), ())
        self.assertEqual((side["bust_pct"], side["pick_tip"], side["remaining"]), (0, "no_cards", []))


if __name__ == "__main__":
    unittest.main()
