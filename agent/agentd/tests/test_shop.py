"""The shop between two rounds: each seat's shelf (relics after the first round, then relics and goods, goods only once the
relic slots are used), the prices with a visit's first relic cheaper, refreshes and locks, card packs and card changes,
her shopping beside the user's, and the shop's end."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj, relics, shop  # noqa: E402
from test_blackjack import finish_round, next_round  # noqa: E402
from test_relics import give  # noqa: E402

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


class ShelfTest(unittest.TestCase):
    def test_the_first_shop_offers_three_relics_each_at_3_until_one_is_bought(self):
        game = at_shop(gold=20)
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['shop']['refresh_cost'], snap['shop']['pending']), ('shop', 0, None))
        self.assertEqual([(s['kind'], s['price'], s['full_price'], s['locked'], s['sold']) for s in shelf(game)],
                         [('relic', 3, 6, False, False)] * 3)
        self.assertEqual(len({s['id'] for s in shelf(game)}), 3)
        self.assertTrue(all(s['id'] in relics.POOL for s in shelf(game)))
        game.shop('buy', slot=1)
        self.assertEqual([s['price'] for s in shelf(game)], [6, 6, 6])
        self.assertEqual(snap['sides'][USER]['gold'], 20)
        self.assertEqual(game.snapshot()['sides'][USER]['gold'], 17)

    def test_later_shops_add_a_pack_and_a_change(self):
        game = at_shop(seed=3, rounds=2)
        self.assertEqual(game.snapshot()['round'], 2)
        self.assertEqual([(s['kind'], s['full_price']) for s in shelf(game)],
                         [('relic', 6)] * 3 + [('pack', 1), ('change', 2)])
        self.assertIn(shelf(game)[3]['id'], shop.PACKS)
        self.assertIn(shelf(game)[4]['id'], shop.CHANGES)

    def test_with_every_relic_slot_used_the_shelf_has_five_goods(self):
        game = bj.Game(random.Random(2))
        for relic in ('R91', 'R92', 'R93', 'R33', 'R95'):
            give(game, USER, relic)
        finish_round(game)
        next_round(game)
        finish_round(game)
        game.end_summary()
        self.assertEqual([s['kind'] for s in shelf(game)], ['pack', 'change', 'pack', 'change', 'pack'])

    def test_a_shelf_never_offers_a_relic_its_seat_owns(self):
        owned = ('R95', 'R96', 'R98', 'R99', 'R31', 'R32', 'R33')
        for seed in range(20):
            game = bj.Game(random.Random(seed))
            for relic in owned:
                game._seats[USER].relics.append(relic)
            finish_round(game)
            game.end_summary()
            game._seats[USER].gold = 10
            for _ in range(3):
                self.assertFalse({s['id'] for s in shelf(game)} & set(owned), seed)
                game.shop('refresh')


class BuyTest(unittest.TestCase):
    def test_a_bought_relic_is_the_seat_s_and_its_slot_is_sold(self):
        game = at_shop(gold=10)
        relic = shelf(game)[0]['id']
        game.shop('buy', slot=0)
        snap = game.snapshot()
        self.assertEqual(snap['events'][:2], [{'type': 'gold', 'side': USER, 'delta': -3, 'reason': 'buy'},
                                              {'type': 'buy', 'side': USER, 'slot': 0, 'id': relic}])
        self.assertEqual((snap['sides'][USER]['relics'], snap['shop']['slots'][0]['sold']), ([relic], True))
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

    def test_the_snapshot_counts_slots_without_the_extra_relics_and_marks_a_relic_with_no_slot_left(self):
        game = at_shop(gold=30)
        for relic in ('R91', 'R92', 'R99', 'R93'):
            game._seats[USER].relics.append(relic)
        for k, relic in enumerate(('R36', 'R37', 'R98')):
            put(game, k, 'relic', relic)
        snap = game.snapshot()
        self.assertEqual(snap['sides'][USER]['relics_used'], 3)
        self.assertEqual([s['full'] for s in snap['shop']['slots']], [False, False, False])
        game._seats[USER].relics.append('R33')
        snap = game.snapshot()
        self.assertEqual(snap['sides'][USER]['relics_used'], 4)
        self.assertEqual([s['full'] for s in snap['shop']['slots']], [True, True, False])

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

    def test_a_refresh_restocks_sold_slots_and_locks_end_with_the_visit(self):
        game = at_shop(seed=1, gold=10)
        game.shop('buy', slot=0)
        game.shop('lock', slot=1)
        with self.assertRaises(bj.IllegalAction):
            game.shop('lock', slot=0)
        game.shop('refresh')
        self.assertFalse(shelf(game)[0]['sold'])
        game.shop('finish')
        finish_round(game)
        game.end_summary()
        self.assertFalse(any(s['locked'] for s in shelf(game)))

    def test_a_locked_slot_bought_is_restocked_by_the_next_refresh(self):
        game = at_shop(seed=1, gold=10)
        game.shop('lock', slot=0)
        game.shop('buy', slot=0)
        game.shop('refresh')
        self.assertEqual((shelf(game)[0]['sold'], shelf(game)[0]['locked']), (False, False))


class PackTest(unittest.TestCase):
    def test_each_pack_shows_three_different_cards_of_its_kind(self):
        kinds = {"SmallCardPack": lambda c: 2 <= c['rank'] <= 6, "LargeCardPack": lambda c: 7 <= c['rank'] <= 10,
                 "FaceCardPack": lambda c: c['rank'] >= 11, "EnhancedCardPack": lambda c: c['enh'] in shop.ENHANCES,
                 **{f"{s.capitalize()}CardPack": (lambda s: lambda c: c['suit'] == s)(s) for s in shop.SUITS}}
        self.assertEqual(set(kinds), set(shop.PACKS))
        rng = random.Random(0)
        for pack, fits in kinds.items():
            for _ in range(20):
                offer = shop.pack_offer(rng, pack)
                self.assertEqual(len({(c['rank'], c['suit']) for c in offer}), 3)
                self.assertTrue(all(fits(c) and not c['temp'] for c in offer), (pack, offer))
                self.assertTrue(pack == "EnhancedCardPack" or all(c['enh'] is None for c in offer))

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


class ChangeTest(unittest.TestCase):
    def change(self, ident, seed=3):
        game = at_shop(seed=seed, gold=5, rounds=2)
        put(game, 4, 'change', ident)
        game.shop('buy', slot=4)
        return game, game.snapshot()['pending']

    def test_each_change_shows_seven_deck_cards_and_its_options(self):
        game, pending = self.change('EnhanceCardChange')
        deck = game.snapshot()['sides'][USER]['deck']
        self.assertEqual((pending['kind'], pending['change']), ('change', 'EnhanceCardChange'))
        self.assertEqual((len(pending['cards']), pending['cards'] == sorted(set(pending['cards']))), (7, True))
        self.assertTrue(all(0 <= k < len(deck) for k in pending['cards']))
        self.assertEqual(pending['options'], [{'type': 'enh', 'value': enh} for enh in shop.ENHANCES])
        _, pending = self.change('SuitCardChange')
        self.assertEqual(pending['options'], [{'type': 'suit', 'value': suit} for suit in shop.SUITS])
        every = [{'type': 'enh', 'value': enh} for enh in shop.ENHANCES] + [{'type': 'suit', 'value': suit} for suit in shop.SUITS] \
            + [{'type': 'rank', 'value': 1}, {'type': 'rank', 'value': 7}, {'type': 'delete', 'value': None}]
        for seed in range(10):
            _, pending = self.change('FreeCardChange', seed=seed)
            self.assertEqual(len(pending['options']), 4)
            self.assertTrue(all(option in every for option in pending['options']), pending['options'])
        self.assertEqual(len(shop.CHANGES['FreeCardChange']), len(every))

    def test_a_picked_option_changes_the_deck_card_and_shows_as_card_change(self):
        game, pending = self.change('EnhanceCardChange')
        k = pending['cards'][0]
        old = game.snapshot()['sides'][USER]['deck'][k]
        game.shop('pick', choice={'card': k, 'option': 2})  # rewind
        snap = game.snapshot()
        self.assertEqual(snap['events'], [{'type': 'card_change', 'side': USER, 'card': old, 'to': dict(old, enh='rewind')}])
        self.assertIn(dict(old, enh='rewind'), snap['sides'][USER]['deck'])
        self.assertIsNone(snap['pending'])

    def test_a_change_that_changes_nothing_or_names_another_card_is_refused(self):
        game, pending = self.change('SuitCardChange')
        deck = game.snapshot()['sides'][USER]['deck']
        k = pending['cards'][0]
        same = shop.SUITS.index(deck[k]['suit'])
        other = next(n for n in range(len(deck)) if n not in pending['cards'])
        for choice in ({'card': k, 'option': same}, {'card': other, 'option': 1}, {'card': k, 'option': 4},
                       {'card': k, 'option': 'SuitChange_Hearts'}, {'card': k, 'option': True}, {'card': k}, 'x'):
            with self.assertRaises(bj.IllegalAction):
                game.shop('pick', choice=choice)
        game.shop('pick', choice=None)
        self.assertEqual(game.snapshot()['sides'][USER]['deck'], deck)

    def test_delete_takes_the_card_out_of_the_deck(self):
        for seed in range(30):
            game, pending = self.change('FreeCardChange', seed=seed)
            if {'type': 'delete', 'value': None} in pending['options']:
                break
        deck = game.snapshot()['sides'][USER]['deck']
        option = pending['options'].index({'type': 'delete', 'value': None})
        game.shop('pick', choice={'card': pending['cards'][0], 'option': option})
        snap = game.snapshot()
        self.assertEqual(len(snap['sides'][USER]['deck']), len(deck) - 1)
        self.assertEqual(snap['events'][0]['to'], None)


class SuitTest(unittest.TestCase):
    def test_a_suit_choosing_relic_asks_its_owner_for_a_suit(self):
        game = at_shop(gold=10)
        put(game, 0, 'relic', 'R72')
        game.shop('buy', slot=0)
        pending = game.snapshot()['pending']
        self.assertEqual((pending['kind'], pending['relic'], pending['last']), ('suit', 'R72', None))
        self.assertEqual(sum(pending['counts'].values()), 10)
        with self.assertRaises(bj.IllegalAction):
            game.shop('pick', choice='stars')
        game.shop('pick', choice='hearts')
        self.assertEqual(game._seats[USER].state['R72']['suit'], 'hearts')


class HerShoppingTest(unittest.TestCase):
    def test_she_shops_in_timed_steps_that_show_only_her_being_ready(self):
        game = at_shop(seed=5)
        gold = game._seats[CHARACTER].gold
        waits = []
        while game.next_step_s() is not None:
            waits.append(game.next_step_s())
            game.character_step()
            events = game.snapshot()['events']
            self.assertTrue(all(e.get('side') != CHARACTER or e['type'] == 'ready' for e in events), events)
        self.assertTrue(all(0.8 <= w <= 6.0 for w in waits), waits)
        self.assertTrue(2.0 <= sum(waits) <= 6.0 + 1.5 * len(waits), waits)
        snap = game.snapshot()
        self.assertEqual(snap['events'][-1], {'type': 'ready', 'side': CHARACTER})
        self.assertTrue(snap['sides'][CHARACTER]['ready'])
        self.assertLess(snap['sides'][CHARACTER]['gold'], gold)  # a first relic at 3 is within her settle gold
        self.assertEqual(snap['phase'], 'shop')
        game.shop('finish')
        snap = game.snapshot()
        self.assertEqual([e['type'] for e in snap['events']][:3], ['ready', 'shop_end', 'round_start'])

    def test_when_the_user_finishes_first_her_steps_still_planned_happen_at_once(self):
        game = at_shop(seed=5)
        game.shop('finish')
        types = [e['type'] for e in game.snapshot()['events']]
        self.assertEqual(types[:3], ['ready', 'ready', 'shop_end'])
        self.assertEqual(game.snapshot()['sides'][CHARACTER]['relics'] != [], True)

    def test_the_shop_s_time_running_out_ends_it_for_everyone(self):
        game = at_shop(seed=5)
        game.shop_timeout()
        snap = game.snapshot()
        self.assertEqual([e['type'] for e in snap['events']][:3], ['ready', 'ready', 'shop_end'])
        self.assertEqual((snap['phase'], snap['round']), ('play', 2))


if __name__ == '__main__':
    unittest.main()
