"""The relics of the genres the first pass left out (R21-R27, R41-R47, R51-R56, R61-R66, R71-R77, R81-R87), each as the
game's description of it says, on a small hand-made state; each firing is one `relic` event with its effects."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402
from play.shop import card  # noqa: E402
from test_blackjack import Rigged, cards, finish_round, stack  # noqa: E402
from test_relics import fired, give, side  # noqa: E402

USER, CHARACTER, HIT = bj.USER, bj.CHARACTER, bj.HIT


def new(first=2):
    return bj.Game(Rigged([first], [10]))


def settle(game, *hand):
    """The user's hand becomes these cards and the round settles; the events of that."""
    game._seats[USER].hand = cards(*hand)
    game._step()
    game._settle()
    return game.snapshot()['events']


def fire(game, trigger):
    game._step()
    game._fire(USER, trigger)
    return game.snapshot()['events']


def hit(game):
    game.act(HIT)
    return game.snapshot()['events']


def owned(game, seat=USER):
    s = game._seats[seat]
    return s.deck + s.hand + s.discards


def kinds(effects):
    return [e['type'] for e in effects]


class HandGenreTest(unittest.TestCase):
    def test_R21_at_the_settle_a_hand_of_4_or_more_gets_a_random_enhancement_on_each_card(self):
        game = new()
        give(game, USER, 'R21')
        [effects] = fired(settle(game, 2, 3, 4, 5), 'R21')
        self.assertEqual(kinds(effects), ['enh'] * 4)
        self.assertTrue(all(c['enh'] in bj.ENHANCES for c in game._seats[USER].hand))
        self.assertEqual(fired(settle(game, 2, 3, 4), 'R21'), [])

    def test_R22_lowers_the_cap_by_5_and_each_draw_raises_every_seat_s_cap_this_round_by_2(self):
        game = new()
        self.assertEqual(fired(give(game, USER, 'R22'), 'R22'), [[{'type': 'cap', 'value': -5}]])
        stack(game, USER, 3, 4)
        stack(game, CHARACTER, 2, 2)
        self.assertEqual(fired(hit(game), 'R22'), [[{'type': 'cap', 'value': 2}]])
        self.assertEqual((side(game)['score_cap'], side(game, CHARACTER)['score_cap']), (18, 23))

    def test_R23_adds_2_extra_and_at_the_settle_2_extra_and_2_gold_for_each_5_cards_in_hand(self):
        game = new()
        self.assertEqual(fired(give(game, USER, 'R23'), 'R23'), [[{'type': 'extra', 'value': 2}]])
        effects = fired(settle(game, *[2] * 5, *[3] * 5), 'R23')
        self.assertEqual(effects, [[{'type': 'extra', 'value': 4}, {'type': 'gold', 'value': 4}]])
        self.assertEqual(side(game)['extra_points'], 6)

    def test_R24_each_draw_shuffles_a_temporary_3_with_an_enhancement_into_the_deck(self):
        game = new()
        give(game, USER, 'R24')
        stack(game, USER, 5, 6)
        [[effect]] = fired(hit(game), 'R24')
        self.assertEqual((effect['type'], effect['value']['rank'], effect['value']['temp']), ('gain', 3, True))
        self.assertIn(effect['value']['enh'], bj.ENHANCES)
        self.assertEqual(sorted(c['rank'] for c in game._seats[USER].deck), [3, 6])
        finish_round(game)
        game.end_summary()
        self.assertFalse([c for c in owned(game) if c['temp']])

    def test_R25_a_drawn_rank_already_in_hand_adds_1_extra_else_the_cap_rises_by_1(self):
        game = new(2)
        give(game, USER, 'R25')
        stack(game, USER, 2, 5)
        self.assertEqual(fired(hit(game), 'R25'), [[{'type': 'extra', 'value': 1}]])
        self.assertEqual(fired(hit(game), 'R25'), [[{'type': 'cap', 'value': 1}]])
        self.assertEqual((side(game)['score_cap'], side(game)['extra_points']), (22, 1))

    def test_R26_a_full_hand_of_15_at_the_settle_adds_10_extra(self):
        game = new()
        give(game, USER, 'R26')
        self.assertEqual(fired(settle(game, *[1] * 14), 'R26'), [])
        self.assertEqual(fired(settle(game, *[1] * 15), 'R26'), [[{'type': 'extra', 'value': 10}]])

    def test_R27_a_drawn_number_card_under_5_pays_1_gold_and_one_of_5_or_more_loses_1_rank(self):
        game = new(2)
        give(game, USER, 'R27')
        stack(game, USER, 3, 9)
        self.assertEqual(fired(hit(game), 'R27'), [[{'type': 'gold', 'value': 1}]])
        [[effect]] = fired(hit(game), 'R27')
        self.assertEqual((effect['type'], effect['value']['rank']), ('rank', 8))
        self.assertEqual(([c['rank'] for c in side(game)['hand']], side(game)['points']), ([2, 3, 8], 13))


class FaceGenreTest(unittest.TestCase):
    def test_R41_two_faces_at_the_settle_add_3_extra_and_3_gold_else_a_card_becomes_a_face(self):
        game = new()
        give(game, USER, 'R41')
        effects = fired(settle(game, (11, 'hearts'), (12, 'hearts')), 'R41')
        self.assertEqual(effects, [[{'type': 'extra', 'value': 3}, {'type': 'gold', 'value': 3}]])
        stack(game, USER, 4, 5, 6)
        [[effect]] = fired(settle(game, 2, 3), 'R41')
        self.assertEqual(effect['type'], 'rank')
        self.assertIn(effect['value']['rank'], (11, 12, 13))
        self.assertEqual(sum(c['rank'] >= 11 for c in game._seats[USER].deck), 1)
        self.assertEqual([c['rank'] for c in game._seats[USER].hand], [2, 3])

    def test_R42_deletes_2_non_faces_when_gained_and_a_deck_of_faces_adds_1_extra_each_round(self):
        game = new()
        before = len(owned(game))
        game._seats[USER].deck = cards(2, 3, 4, 11)
        game._seats[USER].hand = []
        self.assertEqual(kinds(fired(give(game, USER, 'R42'), 'R42')[0]), ['delete', 'delete'])
        self.assertEqual(len(owned(game)), 2)
        self.assertLess(len(owned(game)), before)
        game._seats[USER].deck = cards(11, 12, 13)
        self.assertEqual(fired(fire(game, 'round_start'), 'R42'), [[{'type': 'extra', 'value': 3}]])
        game._seats[USER].deck = cards(11, 12, 5)
        self.assertEqual(fired(fire(game, 'round_start'), 'R42'), [])

    def test_R43_gains_2_enhanced_faces_and_each_face_in_hand_at_the_settle_pays_2(self):
        game = new()
        before = len(owned(game))
        [effects] = fired(give(game, USER, 'R43'), 'R43')
        self.assertEqual(kinds(effects), ['gain', 'gain'])
        self.assertTrue(all(e['value']['rank'] >= 11 and e['value']['enh'] in bj.ENHANCES for e in effects))
        self.assertEqual(len(owned(game)), before + 2)
        self.assertEqual(fired(settle(game, 11, 13, 5), 'R43'), [[{'type': 'gold', 'value': 4}]])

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

    def test_R45_a_face_drawn_right_after_a_face_adds_3_extra_and_turns_gold_when_plain(self):
        game = new(2)
        give(game, USER, 'R45')
        game._seats[USER].base_cap = 40
        stack(game, USER, (11, 'hearts'), (12, 'hearts'), 3)
        self.assertEqual(fired(hit(game), 'R45'), [])
        [effects] = fired(hit(game), 'R45')
        self.assertEqual(kinds(effects), ['extra', 'enh'])
        self.assertEqual((effects[0]['value'], side(game)['hand'][-1]['enh']), (3, 'gold'))
        self.assertEqual(fired(hit(game), 'R45'), [])

    def test_R46_a_hand_of_exactly_J_Q_K_at_the_settle_scores_66_and_heals_2(self):
        game = new()
        give(game, USER, 'R46')
        game._seats[USER].hp = 5
        self.assertEqual(fired(settle(game, 11, 12, 13), 'R46'), [[{'type': 'points', 'value': 36},
                                                                     {'type': 'hp', 'value': 2}]])
        self.assertEqual((side(game)['points'], side(game)['hp']), (66, 7))
        self.assertEqual(fired(settle(game, 11, 12), 'R46'), [])

    def test_R47_a_hand_of_only_faces_after_a_draw_raises_the_cap_by_3_and_pays_1_three_times_a_round(self):
        game = new(11)
        give(game, USER, 'R47')
        game._seats[USER].base_cap = 60
        stack(game, USER, 12, 13, 11, 12)
        for _ in range(3):
            self.assertEqual(fired(hit(game), 'R47'), [[{'type': 'cap', 'value': 3}, {'type': 'gold', 'value': 1}]])
        self.assertEqual(fired(hit(game), 'R47'), [])
        self.assertEqual(side(game)['score_cap'], 69)


class SevenGenreTest(unittest.TestCase):
    def test_R51_a_7_at_the_settle_gives_a_card_rewind_and_each_shop_turns_a_card_into_a_7(self):
        game = new()
        give(game, USER, 'R51')
        [[effect]] = fired(settle(game, 7, 2), 'R51')
        self.assertEqual((effect['type'], effect['value']['enh']), ('enh', 'rewind'))
        self.assertEqual(fired(settle(game, 6, 2), 'R51'), [])
        [[effect]] = fired(fire(game, 'shop_enter'), 'R51')
        self.assertEqual((effect['type'], effect['value']['rank']), ('rank', 7))

    def test_R52_a_7_at_the_settle_pays_2_and_two_7s_turn_every_7_in_hand_gold(self):
        game = new()
        give(game, USER, 'R52')
        self.assertEqual(fired(settle(game, 7, 5), 'R52'), [[{'type': 'gold', 'value': 2}]])
        [effects] = fired(settle(game, 7, (7, 'hearts')), 'R52')
        self.assertEqual(kinds(effects), ['gold', 'enh', 'enh'])
        self.assertEqual([c['enh'] for c in game._seats[USER].hand], ['gold', 'gold'])

    def test_R53_moves_every_number_card_one_rank_toward_7_when_gained_and_at_each_shop(self):
        game = new(2)
        stack(game, USER, 2, 6, 7, 8, 10, 1, 12)
        [effects] = fired(give(game, USER, 'R53'), 'R53')
        self.assertEqual(kinds(effects), ['rank'] * 5)
        self.assertEqual([c['rank'] for c in owned(game)], [3, 7, 7, 7, 9, 1, 12, 3])
        fire(game, 'shop_enter')
        self.assertEqual([c['rank'] for c in owned(game)], [4, 7, 7, 7, 8, 1, 12, 4])

    def test_R54_exactly_21_at_the_settle_doubles_the_points_and_pays_3(self):
        game = new()
        give(game, USER, 'R54')
        self.assertEqual(fired(settle(game, 10, 1), 'R54'), [[{'type': 'points', 'value': 21},
                                                               {'type': 'gold', 'value': 3}]])
        self.assertEqual(side(game)['points'], 42)
        self.assertEqual(fired(settle(game, 10, 9), 'R54'), [])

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

    def test_R56_a_hand_of_only_7s_gains_two_enhanced_7s_else_its_other_cards_are_deleted(self):
        game = new()
        give(game, USER, 'R56')
        game._seats[USER].hand = []
        before = len(owned(game))
        [effects] = fired(settle(game, 7, (7, 'hearts')), 'R56')
        self.assertEqual([(e['type'], e['value']['rank']) for e in effects], [('gain', 7), ('gain', 7)])
        self.assertEqual(len(owned(game)), before + 2 + 2)  # the hand of two and the two gained
        game = new()
        give(game, USER, 'R56')
        game._seats[USER].hand = []
        count = len(owned(game))
        [effects] = fired(settle(game, 7, (5, 'hearts')), 'R56')
        self.assertEqual([(e['type'], e['value']['rank']) for e in effects], [('delete', 5)])
        self.assertEqual(side(game)['points'], 12)  # the settle counts the hand as it was
        doomed = game._seats[USER].hand[1]
        game.end_summary()
        self.assertEqual(len(owned(game)), count + 1)
        self.assertFalse(any(c is doomed for c in owned(game)))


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

    def test_R62_lowers_the_cap_by_4_and_each_card_gained_raises_it_by_1_half_the_time(self):
        game = new()
        self.assertEqual(fired(give(game, USER, 'R62'), 'R62'), [[{'type': 'cap', 'value': -4}]])
        for roll, effects in ((0.2, [[{'type': 'cap', 'value': 1}]]), (0.7, [])):
            game._rng.random = lambda: roll
            game._step()
            game._gain_card(USER, card(5, 'hearts'))
            self.assertEqual(fired(game.snapshot()['events'], 'R62'), effects)
        self.assertEqual(side(game)['base_cap'], 18)

    def test_R64_with_12_cards_or_more_deletes_3_and_gains_3_enhanced_aces(self):
        game = new()
        stack(game, USER, *range(2, 13), 13)
        before = len(owned(game))
        [effects] = fired(give(game, USER, 'R64'), 'R64')
        self.assertEqual(kinds(effects), ['delete'] * 3 + ['gain'] * 3)
        self.assertTrue(all(e['value']['rank'] == 1 and e['value']['enh'] in bj.ENHANCES for e in effects[3:]))
        self.assertEqual(len(owned(game)), before)
        game = new()
        self.assertEqual(fired(give(game, USER, 'R64'), 'R64'), [])

    def test_R65_each_round_raises_this_round_s_cap_by_2_for_each_5_cards(self):
        game = new()
        give(game, USER, 'R65')
        self.assertEqual(len(owned(game)), 10)
        self.assertEqual(fired(fire(game, 'round_start'), 'R65'), [[{'type': 'cap', 'value': 4}]])
        self.assertEqual(side(game)['score_cap'], 25)

    def test_R66_each_3_undrawn_cards_at_the_settle_add_1_extra(self):
        game = new()
        give(game, USER, 'R66')
        stack(game, USER, *[2] * 7)
        self.assertEqual(fired(settle(game, 10), 'R66'), [[{'type': 'extra', 'value': 2}]])


class SuitGenreTest(unittest.TestCase):
    def choose(self, relic, suit):
        game = new()
        give(game, USER, relic)
        self.assertEqual(game.snapshot()['pending']['kind'], 'suit')
        game.shop('pick', choice=suit)
        return game

    def test_R71_turns_a_card_into_the_chosen_suit_and_raises_the_cap_by_1_now_and_at_each_shop(self):
        game = new()
        stack(game, USER, (2, 'spades'), (3, 'clubs'))
        game._seats[USER].hand = []
        give(game, USER, 'R71')
        game.shop('pick', choice='hearts')
        [effects] = fired(game.snapshot()['events'], 'R71')
        self.assertEqual((kinds(effects), effects[0]['value']['suit']), (['suit', 'cap'], 'hearts'))
        self.assertEqual(sum(c['suit'] == 'hearts' for c in owned(game)), 1)
        fire(game, 'shop_enter')
        self.assertEqual(([c['suit'] for c in owned(game)], side(game)['base_cap']), (['hearts', 'hearts'], 23))

    def test_R72_each_card_gained_of_the_chosen_suit_raises_the_cap_by_1_and_pays_1(self):
        game = self.choose('R72', 'hearts')
        for c, effects in ((card(5, 'hearts'), [[{'type': 'cap', 'value': 1}, {'type': 'gold', 'value': 1}]]),
                           (card(5, 'spades'), [])):
            game._step()
            game._gain_card(USER, c)
            self.assertEqual(fired(game.snapshot()['events'], 'R72'), effects)
        self.assertEqual(side(game)['relic_suits'], {'R72': 'hearts'})

    def test_R73_a_hand_of_one_suit_at_the_settle_adds_6_extra_and_4_gold(self):
        game = new()
        give(game, USER, 'R73')
        hearts = [(2, 'hearts'), (3, 'hearts'), (4, 'hearts')]
        self.assertEqual(fired(settle(game, *hearts), 'R73'), [[{'type': 'extra', 'value': 6}, {'type': 'gold', 'value': 4}]])
        self.assertEqual(fired(settle(game, (2, 'hearts'), (3, 'spades')), 'R73'), [])

    def test_R74_each_draw_of_the_chosen_suit_raises_this_round_s_cap_by_1_and_pays_1(self):
        game = self.choose('R74', 'clubs')
        stack(game, USER, (3, 'clubs'), (4, 'hearts'))
        self.assertEqual(fired(hit(game), 'R74'), [[{'type': 'cap', 'value': 1}, {'type': 'gold', 'value': 1}]])
        self.assertEqual(fired(hit(game), 'R74'), [])
        self.assertEqual(side(game)['score_cap'], 22)

    def test_R75_a_deck_of_one_suit_at_a_round_s_start_adds_8_extra(self):
        game = new()
        give(game, USER, 'R75')
        game._seats[USER].hand = []
        stack(game, USER, (2, 'hearts'), (9, 'hearts'))
        self.assertEqual(fired(fire(game, 'round_start'), 'R75'), [[{'type': 'extra', 'value': 8}]])
        stack(game, USER, (2, 'hearts'), (9, 'clubs'))
        self.assertEqual(fired(fire(game, 'round_start'), 'R75'), [])

    def test_R76_each_2_cards_of_the_chosen_suit_at_a_round_s_start_add_1_cap_and_1_extra(self):
        game = self.choose('R76', 'hearts')
        game._seats[USER].hand = []
        stack(game, USER, *[(rank, 'hearts') for rank in range(2, 7)], 2, 3, 4)
        self.assertEqual(fired(fire(game, 'round_start'), 'R76'), [[{'type': 'cap', 'value': 2}, {'type': 'extra', 'value': 2}]])

    def test_R77_a_draw_of_the_suit_drawn_just_before_adds_1_extra_and_pays_1(self):
        game = new()
        give(game, USER, 'R77')
        game._seats[USER].base_cap = 40
        stack(game, USER, (3, 'hearts'), (4, 'hearts'), (5, 'spades'))
        hit(game)
        self.assertEqual(fired(hit(game), 'R77'), [[{'type': 'extra', 'value': 1}, {'type': 'gold', 'value': 1}]])
        self.assertEqual(fired(hit(game), 'R77'), [])

    def test_R71_never_turns_a_colorful_card_which_is_already_every_suit(self):
        game = new()
        stack(game, USER, (2, 'spades', 'colorful'))
        game._seats[USER].hand = []
        give(game, USER, 'R71')
        game.shop('pick', choice='hearts')
        [effects] = fired(game.snapshot()['events'], 'R71')
        self.assertEqual((kinds(effects), [c['suit'] for c in owned(game)]), (['cap'], ['spades']))


class ColorGenreTest(unittest.TestCase):
    def test_R81_each_suit_in_hand_at_the_settle_adds_1_extra_and_each_shop_gives_a_card_colorful(self):
        game = new()
        give(game, USER, 'R81')
        hand = [(2, 'hearts'), (3, 'spades'), (4, 'spades')]
        self.assertEqual(fired(settle(game, *hand), 'R81'), [[{'type': 'extra', 'value': 2}]])
        [[effect]] = fired(fire(game, 'shop_enter'), 'R81')
        self.assertEqual((effect['type'], effect['value']['enh']), ('enh', 'colorful'))

    def test_R82_and_R83_a_drawn_card_of_their_two_suits_raises_this_round_s_cap_by_1(self):
        for relic, suits in (('R82', ('hearts', 'diamonds', 'spades')), ('R83', ('spades', 'clubs', 'hearts'))):
            game = new()
            give(game, USER, relic)
            stack(game, USER, *[(2, suit) for suit in suits])
            self.assertEqual(fired(hit(game), relic), [[{'type': 'cap', 'value': 1}]])
            self.assertEqual(fired(hit(game), relic), [[{'type': 'cap', 'value': 1}]])
            self.assertEqual(fired(hit(game), relic), [], relic)

    def test_R84_to_R87_a_drawn_card_of_their_suit_adds_1_extra_and_three_in_hand_at_the_settle_do_more(self):
        for relic, suit, kind in (('R84', 'hearts', ['enh']), ('R85', 'spades', ['rank', 'rank']),
                                  ('R86', 'diamonds', ['cap']), ('R87', 'clubs', ['gain'])):
            game = new()
            give(game, USER, relic)
            other = 'clubs' if suit != 'clubs' else 'hearts'
            stack(game, USER, (2, suit), (3, other), 5, 6, 7, 8, 9, 10)
            self.assertEqual(fired(hit(game), relic), [[{'type': 'extra', 'value': 1}]], relic)
            self.assertEqual(fired(hit(game), relic), [], relic)
            self.assertEqual(fired(settle(game, (2, suit), (3, suit)), relic), [], relic)
            [effects] = fired(settle(game, (2, suit), (3, suit), (4, suit)), relic)
            self.assertEqual(kinds(effects), kind, relic)
        self.assertEqual(effects[0]['value']['rank'], 1)
        self.assertEqual(effects[0]['value']['enh'], 'colorful')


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
