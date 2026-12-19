"""The rules the second audit of 巫数乱斗 found ours to miss: the cap checked again once a bust's relics have acted, the
colorful enhancement counting as every suit, the start deal from the dealer, all seats out in one round tying, the shelf's
typed relic slots weighted to its seat's genres, the goods' random discount, and her genre logic on the relics now
built."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj, character_policy as policy, relics, shop  # noqa: E402
from play.shop import card  # noqa: E402
from test_blackjack import Rigged, stack  # noqa: E402
from test_relics import fired, give, side  # noqa: E402
from test_shop import at_shop  # noqa: E402

USER, CHARACTER, HIT = bj.USER, bj.CHARACTER, bj.HIT


class BustCheckTest(unittest.TestCase):
    def test_a_bust_that_R37_s_cap_raise_puts_back_under_the_cap_is_no_bust(self):
        game = bj.Game(Rigged([10], [10]))
        give(game, USER, 'R37')
        game._seats[USER].hp = 5
        stack(game, USER, 12, 2, 5)
        game.act(HIT)
        game.act(HIT)  # 22 over 21; R37 raises the cap to 23
        events = game.snapshot()['events']
        self.assertEqual(len(fired(events, 'R37')), 1)
        self.assertNotIn('bust', [e['type'] for e in events])
        self.assertEqual((side(game)['points'], side(game)['score_cap'], side(game)['busted'], side(game)['hp']),
                         (22, 23, False, 6))
        self.assertEqual(game.snapshot()['legal_actions'], [HIT, bj.STAND])


class ColorfulTest(unittest.TestCase):
    def test_a_colorful_card_counts_as_the_suit_a_relic_asks_for(self):
        game = bj.Game(Rigged([2], [10]))
        give(game, USER, 'R74')
        game.shop('pick', choice='hearts')
        stack(game, USER, (9, 'spades', 'colorful'), (3, 'spades'))
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R74'), [[{'type': 'cap', 'value': 1}, {'type': 'gold', 'value': 1}]])
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R74'), [])

    def test_a_colorful_card_is_each_suit_of_a_two_suit_relic_and_joins_any_one_suit_hand(self):
        game = bj.Game(Rigged([2], [10]))
        give(game, USER, 'R82')
        stack(game, USER, (9, 'clubs', 'colorful'))
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R82'), [[{'type': 'cap', 'value': 1}, {'type': 'cap', 'value': 1}]])
        hand = [card(2, 'hearts'), card(5, 'clubs', 'colorful')]
        self.assertTrue(relics.one_suit(hand))
        self.assertEqual(relics.suits_in(hand + [card(3, 'hearts')]), 2)


class DealTest(unittest.TestCase):
    def test_the_start_deal_begins_at_the_dealer(self):
        class Kept(random.Random):
            def choice(self, seq):
                return CHARACTER

            def shuffle(self, deck):
                pass

        game = bj.Game(Kept(0))
        own = {seat: game._seats[seat].hand + game._seats[seat].deck for seat in (USER, CHARACTER)}
        self.assertEqual([c['rank'] for c in own[CHARACTER]], [1, 3, 5, 7, 9, 11, 13, 2, 4, 6])
        self.assertEqual([c['rank'] for c in own[USER]], [2, 4, 6, 8, 10, 12, 1, 3, 5, 7])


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

    def test_one_survivor_is_the_only_winner(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game._seats[USER].hp = 1
        game.act(HIT)
        game.act(HIT)
        self.assertEqual(game.snapshot()['winners'], [CHARACTER])


class ShelfTypesTest(unittest.TestCase):
    def test_the_relic_slots_are_recommended_common_and_random_each_showing_its_pool(self):
        visit = shop.Visit(random.Random(1), True, [], relics.POOL)
        self.assertEqual([s['slot_type'] for s in visit.slots], ['recommended', 'common', 'random'])
        self.assertTrue(all(s['pool'] == shop.relic_pool(s['id']) for s in visit.slots))
        for seed in range(40):
            visit = shop.Visit(random.Random(seed), False, [], relics.POOL)
            self.assertEqual([s['slot_type'] for s in visit.slots], ['recommended', 'common', 'random', 'pack', 'change'])
            self.assertNotIn(visit.slots[0]['pool'], shop.COMMON_POOLS)
            self.assertIn(visit.slots[1]['pool'], shop.COMMON_POOLS)
            self.assertEqual([s['pool'] for s in visit.slots[3:]], [None, None])

    def test_the_recommended_slot_favours_the_genre_its_seat_owns(self):
        def sevens(owned):
            rng = random.Random(7)
            visit = shop.Visit(rng, True, owned, relics.POOL)
            count = 0
            for _ in range(300):
                visit.roll(rng, owned)
                count += visit.slots[0]['pool'] == 'SevenRelic'
            return count / 300

        self.assertLess(sevens([]), 0.25)  # one genre in seven
        self.assertGreater(sevens(['R51', 'R52']), 0.4)  # weight 1 + 2 * GENRE_WEIGHT against six of 1

    def test_the_snapshot_shows_each_slot_s_type_pool_and_discount(self):
        slot = at_shop().snapshot()['shop']['slots'][0]
        self.assertEqual({'slot_type', 'pool', 'discount'} - set(slot), set())


class DiscountTest(unittest.TestCase):
    def test_goods_are_sometimes_1_gold_off_and_relics_keep_their_price(self):
        goods = off = 0
        for seed in range(200):
            visit = shop.Visit(random.Random(seed), False, [], relics.POOL)
            for k, slot in enumerate(visit.slots):
                if slot['kind'] == 'relic':
                    self.assertEqual((slot['discount'], visit.price(k)), (0, shop.FIRST_RELIC_PRICE))
                    continue
                goods += 1
                off += slot['discount'] == shop.DISCOUNT
                self.assertEqual(visit.price(k), visit.full_price(k) - slot['discount'])
        self.assertTrue(0.1 < off / goods < 0.3, off / goods)

    def test_a_discounted_good_costs_its_price(self):
        game = at_shop(seed=3, gold=5, rounds=2)
        game._seats[USER].visit.slots[4].update(kind='change', id='EnhanceCardChange', discount=1)
        self.assertEqual(game.snapshot()['shop']['slots'][4]['price'], 1)
        game.shop('buy', slot=4)
        self.assertEqual(game.snapshot()['sides'][USER]['gold'], 4)


class HerGenreTest(unittest.TestCase):
    def view(self, owned, slots, deck=()):
        side = {"points": 0, "score_cap": 21, "base_cap": 21, "hand": [], "relics": list(owned), "gold": 9,
                "deck": list(deck) or [card(2, "clubs"), card(9, "hearts")]}
        return {"side": side, "pile": [], "used": [], "hand_cap": 15,
                "shop": {"slots": slots, "refresh_cost": 1}, "pending": None}

    def test_on_the_color_genre_she_buys_the_enhanced_pack_and_gives_colorful_first(self):
        goods = [{"kind": "pack", "id": "EnhancedCardPack", "price": 1, "full_price": 1, "locked": False, "sold": False}]
        steps = policy.shop_steps(self.view(("R82", "R84"), goods), random.Random(0))
        self.assertEqual([(s["action"], s.get("slot")) for s in steps], [("buy", 0), ("finish", None)])
        pending = {"kind": "change", "change": "EnhanceCardChange", "cards": [0, 1],
                   "options": [{"type": "enh", "value": "colorful"}, {"type": "enh", "value": "rewind"}]}
        self.assertEqual(policy.answer(self.view(("R82", "R84"), []), pending), {"card": 1, "option": 0})
        self.assertEqual(policy.answer(self.view((), []), pending), {"card": 1, "option": 1})

    def test_she_pays_a_discounted_price_for_a_pack(self):
        goods = [{"kind": "pack", "id": "FaceCardPack", "price": 0, "full_price": 1, "locked": False, "sold": False}]
        view = self.view(("R41", "R43"), goods)
        view["side"]["gold"] = 0
        steps = policy.shop_steps(view, random.Random(0))
        self.assertEqual([(s["action"], s.get("slot")) for s in steps], [("buy", 0), ("finish", None)])

    def test_her_suit_relic_s_choice_shows_on_her_side(self):
        game = bj.Game(Rigged([2], [10]))
        give(game, CHARACTER, 'R72')
        self.assertIn(side(game, CHARACTER)['relic_suits']['R72'], shop.SUITS)


if __name__ == '__main__':
    unittest.main()
