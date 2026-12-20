"""The relics built so far, each as the game's description of it says: what it does when gained, at a round's start, at a
draw, at a bust, at the settle, on entering the shop and at a purchase; each firing is one `relic` event with its effects."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402
from test_blackjack import Rigged, finish_round, stack  # noqa: E402

USER, CHARACTER, HIT, STAND = bj.USER, bj.CHARACTER, bj.HIT, bj.STAND


def give(game, seat, relic):
    """The seat gains relic now; the events of that."""
    game._step()
    game._gain_relic(seat, relic)
    return game.snapshot()['events']


def fired(events, relic, seat=USER):
    return [e['effects'] for e in events if e['type'] == 'relic' and e['relic'] == relic and e['side'] == seat]


def side(game, seat=USER):
    return game.snapshot()['sides'][seat]


class GainTest(unittest.TestCase):
    """Relics whose part is a lasting change made once they are gained."""

    def test_R99_raises_cap_and_extra_by_6_and_its_owner_gains_no_gold_but_can_spend(self):
        game = bj.Game(Rigged([10, 10], [10, 7]))
        game._seats[USER].gold = 4
        self.assertEqual(fired(give(game, USER, 'R99'), 'R99'),
                         [[{'type': 'cap', 'value': 6}, {'type': 'extra', 'value': 6}]])
        self.assertEqual((side(game)['base_cap'], side(game)['extra_points']), (27, 6))
        stack(game, USER, (2, 'hearts', 'gold'), 3)
        game.act(HIT)
        finish_round(game)
        events = game.snapshot()['events']
        self.assertFalse([e for e in events if e['type'] == 'gold' and e['side'] == USER])
        self.assertEqual(side(game)['gold'], 4)
        self.assertEqual(game._gold(USER, -3, 'buy'), -3)


class DrawTest(unittest.TestCase):
    def test_R63_with_12_cards_left_shows_the_top_3_and_draws_the_one_picked(self):
        game = bj.Game(Rigged([2], [10]))
        give(game, USER, 'R63')
        stack(game, USER, 3, 4, 5, *[6] * 9)
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual(snap['pending']['kind'], 'peek')
        self.assertEqual([c['rank'] for c in snap['pending']['offer']], [3, 4, 5])
        self.assertEqual((snap['legal_actions'], [c['rank'] for c in snap['sides'][USER]['hand']]), ([], [2]))
        game.shop('pick', choice=2)
        snap = game.snapshot()
        self.assertEqual([c['rank'] for c in snap['sides'][USER]['hand']], [2, 5])
        self.assertEqual([c['rank'] for c in game._seats[USER].deck[:2]], [3, 4])
        self.assertEqual(snap['pending'], None)


class BustTest(unittest.TestCase):
    def test_R37_fires_once_a_round_when_R96_saves_the_first_bust(self):
        game = bj.Game(Rigged([10], [10]))
        give(game, USER, 'R37')
        give(game, USER, 'R96')
        game._seats[USER].hp = 5
        stack(game, USER, *[13] * 8)
        game.act(HIT)
        game.act(HIT)  # 30 over 24: R37 fires, then R96 saves
        events = game.snapshot()['events']
        self.assertEqual([e['relic'] for e in events if e['type'] == 'relic'], ['R37', 'R96'])
        self.assertFalse(side(game)['busted'])
        later = []
        while not side(game)['busted']:
            game.act(HIT)
            later += game.snapshot()['events']
        self.assertEqual([e for e in later if e['type'] == 'relic'], [])

    def test_R96_raises_the_cap_by_3_and_saves_one_bust_a_round_the_overflow_becoming_the_points(self):
        game = bj.Game(Rigged([10], [10]))
        self.assertEqual(fired(give(game, USER, 'R96'), 'R96'), [[{'type': 'cap', 'value': 3}]])
        stack(game, USER, 9, 8, 13, 13, 13)
        game.act(HIT)
        game.act(HIT)  # 27 over 24
        events = game.snapshot()['events']
        self.assertEqual(fired(events, 'R96'), [[{'type': 'points', 'value': -24}]])
        self.assertNotIn('bust', [e['type'] for e in events])
        self.assertEqual((side(game)['points'], side(game)['busted'], side(game)['stood']), (3, False, False))
        game.act(HIT)
        game.act(HIT)
        game.act(HIT)  # 33 over 24 again: this round's save is used
        self.assertTrue(side(game)['busted'])
        finish_round(game)
        game.end_summary()
        game.shop('finish')
        self.assertEqual(game._seats[USER].bonus, 0)


if __name__ == '__main__':
    unittest.main()
