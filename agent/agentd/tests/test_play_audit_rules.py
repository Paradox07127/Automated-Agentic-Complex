"""The rules the second audit of 巫数乱斗 found ours to miss: the cap checked again once a bust's relics have acted, the
colorful enhancement counting as every suit, the start deal from the dealer, all seats out in one round tying, the shelf's
typed relic slots weighted to its seat's genres, the goods' random discount, and her genre logic on the relics now
built."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj, relics  # noqa: E402
from play.shop import card  # noqa: E402
from test_blackjack import Rigged, stack  # noqa: E402
from test_relics import fired, give  # noqa: E402
from test_shop import at_shop  # noqa: E402

USER, CHARACTER, HIT = bj.USER, bj.CHARACTER, bj.HIT


class ColorfulTest(unittest.TestCase):
    def test_a_colorful_card_is_each_suit_of_a_two_suit_relic_and_joins_any_one_suit_hand(self):
        game = bj.Game(Rigged([2], [10]))
        give(game, USER, 'R82')
        stack(game, USER, (9, 'clubs', 'colorful'))
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R82'), [[{'type': 'cap', 'value': 1}, {'type': 'cap', 'value': 1}]])
        hand = [card(2, 'hearts'), card(5, 'clubs', 'colorful')]
        self.assertTrue(relics.one_suit(hand))
        self.assertEqual(relics.suits_in(hand + [card(3, 'hearts')]), 2)


class TieTest(unittest.TestCase):
    def test_everyone_out_in_the_same_round_is_a_tie_of_them_all(self):
        game = bj.Game(Rigged([10, 6, 9], [10]))
        stack(game, CHARACTER, 3, 9, 2, 2)
        game._seats[USER].hp = game._seats[CHARACTER].hp = 1
        self.assertEqual(game.snapshot()['winners'], [])
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['winner'], snap['winners']), ('game_over', None, [USER, CHARACTER]))


class DiscountTest(unittest.TestCase):
    def test_a_discounted_good_costs_its_price(self):
        game = at_shop(seed=3, gold=5, rounds=2)
        game._seats[USER].visit.slots[4].update(kind='change', id='EnhanceCardChange', discount=1)
        self.assertEqual(game.snapshot()['shop']['slots'][4]['price'], 1)
        game.shop('buy', slot=4)
        self.assertEqual(game.snapshot()['sides'][USER]['gold'], 4)


if __name__ == '__main__':
    unittest.main()
