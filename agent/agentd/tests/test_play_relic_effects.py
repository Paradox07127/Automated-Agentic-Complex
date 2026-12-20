"""The relics of the genres the first pass left out (R21-R27, R41-R47, R51-R56, R61-R66, R71-R77, R81-R87), each as the
game's description of it says, on a small hand-made state; each firing is one `relic` event with its effects."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402
from play.shop import card  # noqa: E402
from test_blackjack import Rigged, cards, stack  # noqa: E402
from test_relics import fired, give, side  # noqa: E402

USER, CHARACTER, HIT = bj.USER, bj.CHARACTER, bj.HIT


def new(first=2):
    return bj.Game(Rigged([first], [10]))


def hit(game):
    game.act(HIT)
    return game.snapshot()['events']


def owned(game, seat=USER):
    s = game._seats[seat]
    return s.deck + s.hand + s.discards


def kinds(effects):
    return [e['type'] for e in effects]


class FaceGenreTest(unittest.TestCase):
    def test_R44_a_bust_9_or_more_over_raises_this_round_s_cap_by_10_and_is_checked_again(self):
        game = new(10)
        give(game, USER, 'R44')
        stack(game, USER, 13, 13)
        hit(game)
        events = hit(game)  # 30 over 21
        self.assertEqual(fired(events, 'R44'), [[{'type': 'cap', 'value': 10}]])
        self.assertNotIn('bust', [e['type'] for e in events])
        self.assertEqual((side(game)['points'], side(game)['score_cap'], side(game)['busted']), (30, 31, False))
        game = new(10)
        give(game, USER, 'R44')
        stack(game, USER, 13, 9)
        hit(game)
        events = hit(game)  # 29: 8 over
        self.assertEqual((fired(events, 'R44'), side(game)['busted']), ([], True))


class SevenGenreTest(unittest.TestCase):
    def test_R55_a_bust_at_24_or_less_is_saved_at_21_and_a_deck_card_becomes_a_7_once_a_round(self):
        game = new(10)
        give(game, USER, 'R55')
        stack(game, USER, 12, 4, 2)
        hit(game)
        events = hit(game)  # 24 over 21
        [effects] = fired(events, 'R55')
        self.assertEqual((effects[0], effects[1]['type'], effects[1]['value']['rank']),
                         ({'type': 'points', 'value': -3}, 'rank', 7))
        self.assertEqual((side(game)['points'], side(game)['busted']), (21, False))
        self.assertIn({'type': 'twenty_one', 'side': USER}, events)
        game = new(10)
        give(game, USER, 'R55')
        stack(game, USER, 12, 5)
        hit(game)
        events = hit(game)  # 25
        self.assertEqual((fired(events, 'R55'), side(game)['busted']), ([], True))


class DeckGenreTest(unittest.TestCase):
    def test_R61_gains_a_rewind_ace_and_each_card_gained_comes_with_a_copy(self):
        game = new()
        before = len(owned(game))
        events = give(game, USER, 'R61')
        self.assertEqual(sorted(kinds(effects)[0] for effects in fired(events, 'R61')), ['copy', 'gain'])
        self.assertEqual(sum((c['rank'], c['enh']) == (1, 'rewind') for c in owned(game)), 2)
        game._gain_card(USER, card(5, 'hearts', 'gold'))
        self.assertEqual(sum((c['rank'], c['suit'], c['enh']) == (5, 'hearts', 'gold') for c in owned(game)), 2)
        self.assertEqual(len(owned(game)), before + 4)


class SpecialRelicTest(unittest.TestCase):
    def test_R96_leaves_the_points_over_the_cap_whatever_the_aces_count(self):
        for hand, left in (((1, 10, 6, 10), 3), ((1, 1, 10, 6, 10), 4), ((10, 7, 10), 3)):
            game = new()
            give(game, USER, 'R96')  # cap 24
            game._seats[USER].hand = cards(*hand)
            game._step()
            game._check(USER)
            self.assertEqual((side(game)['points'], side(game)['busted']), (left, False), hand)


if __name__ == '__main__':
    unittest.main()
