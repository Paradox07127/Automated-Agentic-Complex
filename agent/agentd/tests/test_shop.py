"""The shop between two rounds: each seat's shelf (relics after the first round, then relics and goods, goods only once the
relic slots are used), the prices with a visit's first relic cheaper, refreshes and locks, card packs, and the shop's
end."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402
from test_blackjack import finish_round, next_round  # noqa: E402

USER, CHARACTER = bj.USER, bj.CHARACTER


def at_shop(seed=0, gold=0, rounds=1):
    """A game in the shop after its rounds-th round, the user holding gold."""
    game = bj.Game(random.Random(seed))
    for _ in range(rounds - 1):
        finish_round(game)
        next_round(game)
    finish_round(game)
    game.end_summary()
    game._seats[USER].gold = gold
    return game


def shelf(game):
    return game.snapshot()['shop']['slots']


def put(game, k, kind, ident):
    """Slot k of the user's shelf shows ident."""
    game._seats[USER].visit.slots[k].update(kind=kind, id=ident)


class BuyTest(unittest.TestCase):
    def test_a_bought_relic_is_the_seat_s_its_slot_is_sold_and_only_the_visit_s_first_is_cheaper(self):
        game = at_shop(gold=10)
        relic = shelf(game)[0]['id']
        game.shop('buy', slot=0)
        snap = game.snapshot()
        self.assertEqual(snap['events'][:2], [{'type': 'gold', 'side': USER, 'delta': -3, 'reason': 'buy'},
                                              {'type': 'buy', 'side': USER, 'slot': 0, 'id': relic}])
        self.assertEqual((snap['sides'][USER]['relics'], snap['shop']['slots'][0]['sold']), ([relic], True))
        self.assertEqual([(s['price'], s['full_price']) for s in snap['shop']['slots'][1:]], [(6, 6), (6, 6)])
        with self.assertRaises(bj.IllegalAction):
            game.shop('buy', slot=0)

    def test_without_the_gold_or_a_slot_a_buy_is_refused_and_changes_nothing(self):
        game = at_shop(gold=2)
        before = game.snapshot()
        for slot in (0, 3, -1, True, None):
            with self.assertRaises(bj.IllegalAction):
                game.shop('buy', slot=slot)
        self.assertEqual(game.snapshot(), before)
        game = at_shop(gold=30)
        for relic in ('R91', 'R92', 'R93', 'R33'):
            game._seats[USER].relics.append(relic)
        put(game, 0, 'relic', 'R36')
        put(game, 1, 'relic', 'R99')
        with self.assertRaises(bj.IllegalAction):
            game.shop('buy', slot=0)
        game.shop('buy', slot=1)  # an extra relic takes no slot
        self.assertEqual(game.snapshot()['sides'][USER]['relics'][-1], 'R99')

    def test_refreshes_cost_0_1_2_and_keep_the_locked_slot(self):
        game = at_shop(seed=1, gold=3)
        kept = shelf(game)[2]['id']
        game.shop('lock', slot=2)
        self.assertTrue(shelf(game)[2]['locked'])
        for cost in (0, 1, 2):
            self.assertEqual(game.snapshot()['shop']['refresh_cost'], cost)
            game.shop('refresh')
            events = game.snapshot()['events']
            self.assertEqual(events[-1], {'type': 'refresh', 'side': USER, 'cost': cost})
            self.assertEqual([e for e in events if e['type'] == 'gold'],
                             [{'type': 'gold', 'side': USER, 'delta': -cost, 'reason': 'refresh'}] if cost else [])
            self.assertEqual((shelf(game)[2]['id'], shelf(game)[2]['locked']), (kept, True))
            self.assertEqual(len({s['id'] for s in shelf(game)}), 3)
        self.assertEqual(game.snapshot()['sides'][USER]['gold'], 0)
        with self.assertRaises(bj.IllegalAction):
            game.shop('refresh')
        game.shop('lock', slot=2)
        self.assertFalse(shelf(game)[2]['locked'])


class PackTest(unittest.TestCase):
    def test_a_pack_s_card_picked_joins_the_deck_and_a_skip_or_timeout_adds_none(self):
        for choice in (1, None, 'timeout'):
            game = at_shop(seed=3, gold=5, rounds=2)
            game.shop('buy', slot=3)
            pending = game.snapshot()['pending']
            self.assertEqual((pending['kind'], len(pending['offer'])), ('pack', 3))
            self.assertEqual(game.snapshot()['shop']['pending'], pending)
            for refused in (('finish', None), ('buy', 0), ('refresh', None)):
                with self.assertRaises(bj.IllegalAction):
                    game.shop(refused[0], slot=refused[1])
            with self.assertRaises(bj.IllegalAction):
                game.shop('pick', choice=3)
            deck = len(game.snapshot()['sides'][USER]['deck'])
            if choice == 'timeout':
                game.shop_timeout()
                self.assertEqual(game.phase, 'play')
                continue
            game.shop('pick', choice=choice)
            snap = game.snapshot()
            self.assertIsNone(snap['pending'])
            self.assertEqual(len(snap['sides'][USER]['deck']), deck + (choice is not None))
            if choice is not None:
                self.assertIn(pending['offer'][1], snap['sides'][USER]['deck'])


class ShopEndTest(unittest.TestCase):
    def test_the_shop_s_time_running_out_ends_it_for_everyone(self):
        game = at_shop(seed=5)
        game.shop_timeout()
        snap = game.snapshot()
        self.assertEqual([e['type'] for e in snap['events']][:3], ['ready', 'ready', 'shop_end'])
        self.assertEqual((snap['phase'], snap['round']), ('play', 2))


if __name__ == '__main__':
    unittest.main()
