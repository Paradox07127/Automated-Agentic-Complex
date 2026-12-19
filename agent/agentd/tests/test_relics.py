"""The relics built so far, each as the game's description of it says: what it does when gained, at a round's start, at a
draw, at a bust, at the settle, on entering the shop and at a purchase; each firing is one `relic` event with its effects."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj, relics  # noqa: E402
from test_blackjack import Rigged, finish_round, stack  # noqa: E402

USER, CHARACTER, HIT, STAND = bj.USER, bj.CHARACTER, bj.HIT, bj.STAND
BUILT = ("R21", "R22", "R23", "R24", "R25", "R26", "R27", "R31", "R32", "R33", "R34", "R35", "R36", "R37",
         "R41", "R42", "R43", "R44", "R45", "R46", "R47", "R51", "R52", "R53", "R54", "R55", "R56",
         "R61", "R62", "R63", "R64", "R65", "R66", "R71", "R72", "R73", "R74", "R75", "R76", "R77",
         "R81", "R82", "R83", "R84", "R85", "R86", "R87", "R91", "R92", "R93", "R94", "R95", "R96", "R98", "R99")


def give(game, seat, relic):
    """The seat gains relic now; the events of that."""
    game._step()
    game._gain_relic(seat, relic)
    return game.snapshot()['events']


def fired(events, relic, seat=USER):
    return [e['effects'] for e in events if e['type'] == 'relic' and e['relic'] == relic and e['side'] == seat]


def side(game, seat=USER):
    return game.snapshot()['sides'][seat]


class PoolTest(unittest.TestCase):
    def test_every_relic_of_the_game_is_built_and_can_be_rolled(self):
        self.assertEqual(len(BUILT), 55)  # CardGameRelicInfoTable's rows
        self.assertEqual(sorted(relics.POOL), sorted(BUILT))
        self.assertEqual({relics.family(r) for r in BUILT}, set(relics.FAMILIES.values()))


class GainTest(unittest.TestCase):
    """Relics whose part is a lasting change made once they are gained."""

    def test_R91_raises_the_permanent_cap_by_4(self):
        game = bj.Game(Rigged([5], [5]))
        self.assertEqual(fired(give(game, USER, 'R91'), 'R91'), [[{'type': 'cap', 'value': 4}]])
        self.assertEqual((side(game)['base_cap'], side(game)['score_cap'], side(game)['relics']), (25, 25, ['R91']))

    def test_R92_adds_3_extra_points_for_good(self):
        game = bj.Game(Rigged([10, 7], [10, 8]))
        self.assertEqual(fired(give(game, USER, 'R92'), 'R92'), [[{'type': 'extra', 'value': 3}]])
        game.act(HIT)
        game.act(STAND)
        self.assertEqual((side(game)['points'], side(game)['extra_points'], game.round_winner), (17, 3, USER))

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
    def test_R32_raises_the_cap_by_5_and_a_drawn_number_card_adds_10_points(self):
        game = bj.Game(Rigged([5], [10]))
        self.assertEqual(fired(give(game, USER, 'R32'), 'R32'), [[{'type': 'cap', 'value': 5}]])
        stack(game, USER, 3, 12, 1)
        game.act(HIT)
        events = game.snapshot()['events']
        self.assertEqual(fired(events, 'R32'), [[{'type': 'points', 'value': 10}]])
        self.assertEqual((side(game)['points'], side(game)['score_cap']), (18, 26))
        game.act(HIT)  # a face card is no number card
        self.assertEqual((fired(game.snapshot()['events'], 'R32'), side(game)['points']), ([], 28))

    def test_R33_pays_9_at_each_round_s_start_and_takes_2_at_each_draw(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        give(game, USER, 'R33')
        game._seats[USER].gold = 3
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R33'), [[{'type': 'gold', 'value': -2}]])
        self.assertEqual(side(game)['gold'], 1)
        game.act(HIT)  # a draw takes what is left, never below 0
        events = game.snapshot()['events']
        self.assertEqual(fired(events, 'R33'), [[{'type': 'gold', 'value': -1}]])
        settled = side(game)['gold']
        game.end_summary()
        game.shop('finish')
        events = game.snapshot()['events']
        start = [e['type'] for e in events].index('round_start')
        self.assertEqual(fired(events[start:], 'R33'), [[{'type': 'gold', 'value': 9}], [{'type': 'gold', 'value': -2}]])
        self.assertEqual(side(game)['gold'], settled + 7)

    def test_R35_raises_the_permanent_cap_by_25_and_each_draw_lowers_this_round_s_by_5(self):
        game = bj.Game(Rigged([10], [10]))
        self.assertEqual(fired(give(game, USER, 'R35'), 'R35'), [[{'type': 'cap', 'value': 25}]])
        stack(game, USER, 2, 3, 4)
        game.act(HIT)
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R35'), [[{'type': 'cap', 'value': -5}]])
        self.assertEqual((side(game)['base_cap'], side(game)['score_cap']), (46, 36))

    def test_R36_raises_this_round_s_cap_by_4_at_a_drawn_number_card_of_8_or_more(self):
        game = bj.Game(Rigged([2], [10]))
        give(game, USER, 'R36')
        stack(game, USER, 8, 7, 13, 10)
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R36'), [[{'type': 'cap', 'value': 4}]])
        game.act(HIT)
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R36'), [])
        self.assertEqual((side(game)['score_cap'], side(game)['base_cap']), (25, 21))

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

    def test_R63_takes_the_first_card_when_time_runs_out_and_nothing_under_12_cards(self):
        game = bj.Game(Rigged([2], [10]))
        give(game, USER, 'R63')
        stack(game, USER, 3, 4, 5, *[6] * 9)
        game.act(HIT)
        game.time_out()
        self.assertEqual([c['rank'] for c in side(game)['hand']], [2, 3])
        self.assertEqual(len(game._seats[USER].deck), 11)
        game.act(HIT)
        self.assertEqual((game.snapshot()['pending'], [c['rank'] for c in side(game)['hand']]), (None, [2, 3, 4]))

    def test_R95_keeps_three_cards_in_hand_a_fourth_pushes_out_the_first(self):
        game = bj.Game(Rigged([2], [10]))
        give(game, USER, 'R95')
        stack(game, USER, 3, 4, 5, 6)
        first = game._seats[USER].hand[0]['uid']
        game.act(HIT)
        game.act(HIT)
        self.assertEqual(fired(game.snapshot()['events'], 'R95'), [])
        game.act(HIT)
        events = game.snapshot()['events']
        self.assertEqual(fired(events, 'R95'), [[{'type': 'discard', 'value': {
            'rank': 2, 'suit': 'spades', 'face_up': True, 'enh': None, 'temp': False, 'uid': first}}]])
        self.assertIn('discard', [e['type'] for e in events])
        self.assertEqual(([c['rank'] for c in side(game)['hand']], side(game)['points']), ([3, 4, 5], 12))
        self.assertEqual(game.snapshot()['legal_actions'], [HIT, STAND])


class BustTest(unittest.TestCase):
    def test_R37_at_a_bust_gives_1_hp_2_permanent_cap_and_3_gold_once_a_round_and_the_bust_stands(self):
        game = bj.Game(Rigged([10], [10]))
        give(game, USER, 'R37')
        game._seats[USER].hp = 5
        stack(game, USER, 13, 13)
        game.act(HIT)
        game.act(HIT)
        events = game.snapshot()['events']
        self.assertEqual(fired(events, 'R37'), [[{'type': 'hp', 'value': 1}, {'type': 'cap', 'value': 2},
                                                {'type': 'gold', 'value': 3}]])
        self.assertTrue(side(game)['busted'])
        self.assertEqual((side(game)['base_cap'], side(game)['hp']), (23, 6 - 1))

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


class SettleTest(unittest.TestCase):
    def test_R93_pays_3_gold_at_the_settle(self):
        game = bj.Game(Rigged([10, 9], [10, 8]))
        give(game, USER, 'R93')
        game.act(HIT)
        game.act(STAND)
        events = game.snapshot()['events']
        self.assertEqual(fired(events, 'R93'), [[{'type': 'gold', 'value': 3}]])
        self.assertEqual(side(game)['gold'], 3 + 6)


class RoundStartTest(unittest.TestCase):
    def test_R34_raises_the_cap_by_3_and_copies_the_highest_number_card_into_her_deck_each_round(self):
        game = bj.Game(Rigged([2], [10, 8]))
        self.assertEqual(fired(give(game, USER, 'R34'), 'R34'), [[{'type': 'cap', 'value': 3}]])
        stack(game, USER, 7, 13, (9, 'hearts', 'gold'), 1)
        uid = game._seats[USER].deck[2]['uid']
        nines = lambda: sum((c['rank'], c['suit'], c['enh']) == (9, 'hearts', 'gold') for c in side(game, CHARACTER)['deck'])
        finish_round(game)
        before = nines()
        game.end_summary()
        game.shop('finish')
        events = game.snapshot()['events']
        [effects] = fired(events, 'R34')
        self.assertEqual(effects, [{'type': 'copy', 'value': {'rank': 9, 'suit': 'hearts', 'face_up': True, 'enh': 'gold',
                                                             'temp': False, 'uid': uid}}])
        self.assertEqual(nines(), before + 1)
        self.assertEqual(len(side(game)['deck']), 5)


class ShopEnterTest(unittest.TestCase):
    def test_R31_on_gain_and_at_each_shop_raises_the_cap_by_2_and_gains_an_enhanced_10(self):
        game = bj.Game(Rigged([5], [5]))
        [effects] = fired(give(game, USER, 'R31'), 'R31')
        self.assertEqual(effects[0], {'type': 'cap', 'value': 2})
        self.assertEqual((effects[1]['type'], effects[1]['value']['rank']), ('gain', 10))
        self.assertIn(effects[1]['value']['enh'], bj.ENHANCES)
        self.assertEqual((side(game)['base_cap'], len(side(game)['deck'])), (23, 11))
        finish_round(game)
        game.end_summary()
        self.assertEqual(len(fired(game.snapshot()['events'], 'R31')), 1)
        self.assertEqual((side(game)['base_cap'], len(side(game)['deck'])), (25, 12))

    def test_R94_on_gain_and_at_each_shop_turns_one_plain_card_gold(self):
        game = bj.Game(Rigged([5], [5]))
        [effects] = fired(give(game, USER, 'R94'), 'R94')
        self.assertEqual((effects[0]['type'], effects[0]['value']['enh']), ('enh', 'gold'))
        self.assertEqual(sum(c['enh'] == 'gold' for c in side(game)['deck']), 1)
        finish_round(game)
        game.end_summary()
        self.assertEqual(len(fired(game.snapshot()['events'], 'R94')), 1)
        self.assertEqual(sum(c['enh'] == 'gold' for c in side(game)['deck']), 2)


class PurchaseTest(unittest.TestCase):
    def shop(self, roll):
        game = bj.Game(Rigged([5], [5], seed=4))
        finish_round(game)
        game.end_summary()
        give(game, USER, 'R98')
        game._seats[USER].gold = 20
        game._rng.random = lambda: roll
        game.shop('buy', slot=0)
        return game

    def test_R98_at_each_purchase_adds_1_permanent_extra_point_half_the_time(self):
        game = self.shop(0.2)
        self.assertEqual(fired(game.snapshot()['events'], 'R98'), [[{'type': 'extra', 'value': 1}]])
        self.assertEqual(side(game)['extra_points'], 1)
        game = self.shop(0.7)
        self.assertEqual((fired(game.snapshot()['events'], 'R98'), side(game)['extra_points']), ([], 0))


if __name__ == '__main__':
    unittest.main()
