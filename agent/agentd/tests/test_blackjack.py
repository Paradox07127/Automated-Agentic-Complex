"""The rules of twenty-one as the game's 巫数乱斗 plays them: own decks dealt once, a forced first draw, simultaneous
choices, the soft ace, the per-seat cap and extra points, the settle table's damage and gold, the turn and hand limits,
the enhanced cards, the shop between rounds and the game's end."""
import json
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402
from play.shop import card  # noqa: E402

USER, CHARACTER, HIT, STAND = bj.USER, bj.CHARACTER, bj.HIT, bj.STAND


class Rigged(random.Random):
    """Shuffles the 52-card deck so that the deal, one card at a time round the seats from the dealer, gives each seat the
    given ranks first (in that order), and leaves each round's shuffle of a seat's own deck as it is; picks the given
    dealer."""

    def __init__(self, user=(), her=(), dealer=USER, seed=0):
        super().__init__(seed)
        self.decks = {USER: list(user), CHARACTER: list(her)}
        self.dealer = dealer

    def choice(self, seq):
        return self.dealer

    def shuffle(self, deck):
        if len(deck) != 52:
            return
        rest, picks = list(deck), {}
        for seat in (USER, CHARACTER):
            picks[seat] = []
            for rank in self.decks[seat]:
                c = next(c for c in rest if c["rank"] == rank)
                rest.remove(c)
                picks[seat].append(c)
        for seat in (USER, CHARACTER):
            while len(picks[seat]) < 10:
                picks[seat].append(rest.pop())
        dealt = (USER, CHARACTER) if self.dealer == USER else (CHARACTER, USER)
        deck[:] = [picks[seat][k] for k in range(10) for seat in dealt] + rest


def cards(*specs):
    """Cards from rank, (rank, suit) or (rank, suit, enh)."""
    return [card(*((spec, "spades") if isinstance(spec, int) else spec)) for spec in specs]


def stack(game, seat, *specs):
    """The seat's draw pile becomes these cards, its top first."""
    game._seats[seat].deck = cards(*specs)


def types(events):
    return [e['type'] for e in events]


def ranks(hand):
    return [c['rank'] for c in hand]


def finish_round(game):
    """Plays the round out: the user stands (a choice waiting takes its default) and her turns go on."""
    while game.phase == 'play':
        game.time_out() if USER in game.choosing() else game.advance()


def next_round(game):
    """From the round's end through the shop, where the user buys nothing, to the next round."""
    game.end_summary()
    game.shop('finish')


def h(*pairs):
    return [card(rank, suit) for rank, suit in pairs]


class PointsTest(unittest.TestCase):
    def test_number_cards_count_their_rank_and_faces_ten(self):
        self.assertEqual([bj.card_points(rank) for rank in range(2, 14)], [2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10, 10])

    def test_an_ace_counts_eleven_while_that_stays_under_the_cap(self):
        self.assertEqual(bj.hand_points(h((1, 'spades'), (13, 'hearts'))), 21)
        self.assertEqual(bj.hand_points(h((1, 'spades'), (6, 'hearts'))), 17)
        self.assertEqual(bj.hand_points(h((1, 'spades'), (1, 'hearts'))), 12)
        self.assertEqual(bj.hand_points(h((1, 'spades'), (1, 'hearts'), (9, 'clubs'))), 21)

    def test_an_ace_counts_one_once_eleven_would_go_over(self):
        self.assertEqual(bj.hand_points(h((1, 'spades'), (13, 'hearts'), (5, 'clubs'))), 16)
        self.assertEqual(bj.hand_points(h((1, 'spades'), (1, 'hearts'), (10, 'clubs'), (9, 'clubs'))), 21)

    def test_the_cap_is_each_hand_s_own(self):
        self.assertEqual(bj.hand_points(h((1, 'spades'), (1, 'hearts')), cap=22), 22)
        self.assertEqual(bj.hand_points(h((1, 'spades'), (13, 'hearts')), cap=20), 11)

    def test_hand_points_sum(self):
        self.assertEqual(bj.hand_points([]), 0)
        self.assertEqual(bj.hand_points(h((10, 'spades'), (12, 'hearts'), (2, 'clubs'))), 22)

    def test_hp_loss_and_gold_follow_the_round_settle_table(self):
        self.assertEqual([bj.hp_loss(n) for n in range(1, 9)], [1, 2, 2, 3, 3, 3, 3, 3])
        self.assertEqual(bj.hp_loss(40), 3)
        self.assertEqual([[bj.settle_gold(n, place) for place in (1, 2, 0)] for n in (1, 5, 6, 7, 8, 15, 40)],
                         [[6, 5, 3], [6, 5, 3], [8, 7, 5], [9, 8, 6], [10, 9, 7], [10, 9, 7], [10, 9, 7]])


class DeckTest(unittest.TestCase):
    def test_each_seat_gets_ten_cards_of_one_shared_deck_once(self):
        game = bj.Game(random.Random(5))
        decks = {seat: {(c['rank'], c['suit']) for c in game._seats[seat].deck + game._seats[seat].hand}
                 for seat in (USER, CHARACTER)}
        self.assertEqual([len(d) for d in decks.values()], [10, 10])
        self.assertFalse(decks[USER] & decks[CHARACTER])
        snap = game.snapshot()
        self.assertEqual([snap['sides'][s]['deck_count'] for s in (USER, CHARACTER)], [9, 9])
        self.assertEqual([len(snap['sides'][s]['deck']) for s in (USER, CHARACTER)], [10, 10])

    def test_the_deck_persists_and_hands_go_back_to_their_owner_at_the_next_round(self):
        game = bj.Game(random.Random(5))
        own = lambda seat: sorted((c['rank'], c['suit']) for c in game._seats[seat].deck + game._seats[seat].hand)
        owned = own(USER)
        for _ in range(3):
            finish_round(game)
            if game.phase == 'game_over':
                break
            next_round(game)
            self.assertEqual(own(USER), owned)
            self.assertEqual(len(game._seats[USER].hand), bj.FORCED_DRAWS)

    def test_each_round_shuffles_each_seat_s_own_deck(self):
        shuffled = []

        class Watch(random.Random):
            def shuffle(self, deck):
                shuffled.append(len(deck))
                super().shuffle(deck)

        game = bj.Game(Watch(1))
        self.assertEqual(shuffled, [52, 10, 10])
        finish_round(game)
        next_round(game)
        self.assertEqual(len(shuffled), 5)

    def test_the_deck_lists_every_card_of_the_seat_sorted_and_the_pile_s_backs_bottom_first(self):
        game = bj.Game(Rigged([5], [9]))
        stack(game, USER, (7, 'hearts', 'gold'), (2, 'clubs'), (1, 'spades', 'rewind'))
        snap = game.snapshot()['sides'][USER]
        self.assertEqual([(c['rank'], c['suit']) for c in snap['deck']],
                         [(1, 'spades'), (5, 'spades'), (7, 'hearts'), (2, 'clubs')])
        self.assertEqual(snap['deck_backs'], ['rewind', None, 'gold'])
        self.assertEqual(snap['deck_uids'], [c['uid'] for c in reversed(game._seats[USER].deck)])
        self.assertEqual(snap['hand'], [{'rank': 5, 'suit': 'spades', 'face_up': True, 'enh': None, 'temp': False,
                                         'uid': game._seats[USER].hand[0]['uid']}])


class RoundTest(unittest.TestCase):
    def test_a_round_starts_with_one_forced_card_each_from_the_dealer_on(self):
        game = bj.Game(Rigged([5], [9], dealer=CHARACTER))
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['game_start', 'round_start', 'draw', 'draw'])
        self.assertEqual(snap['events'][1], {'type': 'round_start', 'round': 1, 'dealer': CHARACTER, 'hp_at_stake': 1})
        self.assertEqual([(e['side'], e['card']['rank'], e['forced']) for e in snap['events'][2:]],
                         [(CHARACTER, 9, True), (USER, 5, True)])
        self.assertEqual((snap['round'], snap['turn'], snap['phase'], snap['dealer']), (1, 1, 'play', CHARACTER))
        self.assertEqual((snap['to_move'], snap['legal_actions'], snap['choice_s']), (USER, [HIT, STAND], 20))
        self.assertEqual((snap['turn_limit'], snap['shop_s'], snap['shop'], snap['pending']), (15, 90, None, None))
        for side in (USER, CHARACTER):
            got = snap['sides'][side]
            self.assertEqual((got['hp'], got['score_cap'], got['base_cap'], got['extra_points'], got['gold']),
                             (bj.MAX_HP, 21, 21, 0, 0))
            self.assertEqual((got['relics'], got['relic_slots'], got['ready']), ([], 4, False))

    def test_both_choose_at_once_and_the_draws_reveal_from_the_dealer(self):
        game = bj.Game(Rigged([2, 5], [3, 9], dealer=CHARACTER))
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual([(e['type'], e['side']) for e in snap['events']], [('draw', CHARACTER), ('draw', USER)])
        self.assertEqual([e['forced'] for e in snap['events']], [False, False])
        self.assertEqual((ranks(snap['sides'][USER]['hand']), snap['sides'][CHARACTER]['points']), ([2, 5], 12))
        self.assertEqual((snap['sides'][USER]['deck_count'], snap['turn']), (8, 2))

    def test_nobody_deals_each_draws_the_top_of_their_own_deck(self):
        game = bj.Game(Rigged([2, 3, 4], [10, 2, 3]))
        own = {seat: list(game._seats[seat].deck) for seat in (USER, CHARACTER)}
        game.act(HIT)
        for seat in (USER, CHARACTER):
            self.assertIs(game._seats[seat].hand[-1], own[seat][0])

    def test_a_stand_is_final_for_the_round(self):
        game = bj.Game(Rigged([2, 3], [2, 3, 4]))
        game.act(STAND)
        snap = game.snapshot()
        self.assertEqual(snap['events'][0], {'type': 'stand', 'side': USER, 'timeout': False})
        self.assertTrue(snap['sides'][USER]['stood'])
        self.assertEqual((snap['to_move'], snap['legal_actions']), (CHARACTER, ['advance']))
        with self.assertRaises(bj.IllegalAction):
            game.act(HIT)

    def test_a_timed_out_choice_stands(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        game.time_out()
        snap = game.snapshot()
        self.assertIn({'type': 'stand', 'side': USER, 'timeout': True}, snap['events'])
        self.assertTrue(snap['sides'][USER]['stood'])
        with self.assertRaises(bj.IllegalAction):
            game.time_out()

    def test_a_timed_out_stand_still_shows_after_her_lone_turns_until_the_next_deal(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        self.assertFalse(game.snapshot()['sides'][USER]['timed_out'])
        game.time_out()
        self.assertEqual(game.choosing(), [CHARACTER])
        game.advance()
        snap = game.snapshot()
        self.assertNotIn('stand', [e['type'] for e in snap['events'] if e.get('side') == USER])
        self.assertTrue(snap['sides'][USER]['timed_out'])
        self.assertFalse(snap['sides'][CHARACTER]['timed_out'])
        finish_round(game)
        next_round(game)
        snap = game.snapshot()
        self.assertEqual((snap['round'], snap['phase']), (2, 'play'))
        self.assertFalse(snap['sides'][USER]['timed_out'])

    def test_the_shop_shows_the_seat_s_lasting_extra_points_beside_this_round_s(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        finish_round(game)
        game.end_summary()
        seat = game._seats[USER]
        seat.extra, seat.round_extra = 2, 3
        got = game.snapshot()['sides'][USER]
        self.assertEqual((game.phase, got['extra_points'], got['base_extra']), ('shop', 5, 2))

    def test_the_round_ends_once_everyone_has_stood(self):
        game = bj.Game(Rigged([10, 8], [10]))
        stack(game, CHARACTER, 2, 3, 2, 10)
        game.act(HIT)
        game.act(STAND)
        self.assertEqual(game.phase, 'play')
        game.advance()
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['stand', 'gold', 'gold', 'round_end'])
        self.assertEqual(snap['phase'], 'round_over')

    def test_a_bust_stands_at_once_and_loses_the_round(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertTrue(snap['sides'][USER]['busted'] and snap['sides'][USER]['stood'])
        self.assertIn({'type': 'bust', 'side': USER, 'points': 22}, snap['events'])
        self.assertEqual(snap['round_winner'], CHARACTER)
        self.assertEqual(snap['events'][-1], {'type': 'round_end', 'round': 1, 'winner': CHARACTER, 'hp_loss': {USER: 1}})
        self.assertEqual([snap['sides'][s]['hp'] for s in (USER, CHARACTER)], [bj.MAX_HP - 1, bj.MAX_HP])
        self.assertEqual([snap['sides'][s]['hp_lost'] for s in (USER, CHARACTER)], [1, 0])

    def test_the_settle_pays_each_place_its_gold(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertIn({'type': 'gold', 'side': USER, 'delta': 3, 'reason': 'settle'}, snap['events'])
        self.assertIn({'type': 'gold', 'side': CHARACTER, 'delta': 6, 'reason': 'settle'}, snap['events'])
        self.assertEqual([snap['sides'][s]['gold'] for s in (USER, CHARACTER)], [3, 6])

    def test_both_busting_both_lose(self):
        game = bj.Game(Rigged([10, 6, 9], [10]))
        stack(game, CHARACTER, 3, 9, 2, 2)
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertTrue(snap['sides'][USER]['busted'] and snap['sides'][CHARACTER]['busted'])
        self.assertIsNone(snap['round_winner'])
        self.assertEqual(snap['events'][-1]['hp_loss'], {USER: 1, CHARACTER: 1})

    def test_the_lower_points_lose_the_stake_of_the_round_and_take_second_place_s_gold(self):
        game = bj.Game(Rigged([10, 9], [10, 8]))
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertEqual((snap['round_winner'], snap['sides'][CHARACTER]['hp']), (USER, bj.MAX_HP - 1))
        self.assertEqual((snap['sides'][USER]['points'], snap['sides'][CHARACTER]['points']), (19, 18))
        self.assertEqual([snap['sides'][s]['gold'] for s in (USER, CHARACTER)], [6, 5])

    def test_a_tie_for_first_costs_nobody_hp(self):
        game = bj.Game(Rigged([10, 8], [10, 8]))
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertIsNone(snap['round_winner'])
        self.assertEqual(snap['events'][-1], {'type': 'round_end', 'round': 1, 'winner': None, 'hp_loss': {}})
        self.assertEqual([snap['sides'][s]['hp'] for s in (USER, CHARACTER)], [bj.MAX_HP, bj.MAX_HP])
        self.assertEqual([snap['sides'][s]['gold'] for s in (USER, CHARACTER)], [6, 6])

    def test_extra_points_count_at_the_settle(self):
        game = bj.Game(Rigged([10, 7], [10, 8]))
        game._seats[USER].extra = 2
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertEqual((snap['sides'][USER]['points'], snap['sides'][USER]['extra_points']), (17, 2))
        self.assertEqual(snap['round_winner'], USER)

    def test_reaching_the_cap_stands(self):
        game = bj.Game(Rigged([10, 1], [10, 8]))
        game.act(HIT)
        snap = game.snapshot()
        self.assertIn({'type': 'twenty_one', 'side': USER}, snap['events'])
        self.assertEqual(snap['sides'][USER]['points'], 21)
        self.assertTrue(snap['sides'][USER]['stood'])

    def test_the_cap_is_each_seat_s_own(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game._seats[USER].base_cap = 22
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual((snap['sides'][USER]['points'], snap['sides'][USER]['score_cap']), (22, 22))
        self.assertFalse(snap['sides'][USER]['busted'])

    def test_an_empty_deck_can_only_stand(self):
        game = bj.Game(Rigged([2, 3], [10, 8]))
        game._seats[USER].deck = []
        self.assertEqual(game.snapshot()['legal_actions'], [STAND])
        with self.assertRaises(bj.IllegalAction):
            game.act(HIT)

    def test_a_full_hand_can_only_stand(self):
        game = bj.Game(Rigged([1], [10]))
        game._seats[USER].base_cap = 99
        game._seats[USER].hand = cards(*[1] * bj.HAND_CAP)
        self.assertEqual(game.snapshot()['legal_actions'], [STAND])
        with self.assertRaises(bj.IllegalAction):
            game.act(HIT)

    def test_the_round_settles_as_it_stands_after_the_turn_limit(self):
        game = bj.Game(Rigged([2], [2]))
        game._seats[USER].relics.append('R95')  # a hand of three that never fills: the user can always draw
        for seat in (USER, CHARACTER):
            game._seats[seat].base_cap = 99
            stack(game, seat, *[2] * 20)
        for turn in range(1, bj.TURN_LIMIT + 1):
            self.assertEqual((game.phase, game.turn), ('play', turn))
            game.act(HIT)
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['sides'][USER]['stood']), ('round_over', False))
        self.assertEqual(snap['events'][-1]['type'], 'round_end')

    def test_the_dealer_moves_on_each_round(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7], dealer=CHARACTER))
        dealers = [game.dealer]
        for _ in range(3):
            finish_round(game)
            next_round(game)
            dealers.append(game.snapshot()['dealer'])
        self.assertEqual(dealers, [CHARACTER, USER, CHARACTER, USER])

    def test_the_next_round_comes_after_the_shop_and_raises_the_stake(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['legal_actions'], snap['settle_count_s']), ('round_over', [], bj.SETTLE_COUNT_S))
        with self.assertRaises(bj.IllegalAction):  # the summary is not the user's to end: the table ends it in time
            game.advance()
        game.end_summary()
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['legal_actions'], snap['to_move']), ('shop', [], None))
        self.assertEqual(snap['events'][0], {'type': 'shop_start', 'round': 1})
        for side in (USER, CHARACTER):
            self.assertEqual((snap['sides'][side]['hand'], snap['sides'][side]['deck_count']), ([], 10))
        game.shop('finish')
        snap = game.snapshot()
        self.assertEqual(types(snap['events'])[:3], ['ready', 'ready', 'shop_end'])
        self.assertEqual([t for t in types(snap['events'])[3:] if t != 'relic'], ['round_start', 'draw', 'draw'])
        self.assertEqual((snap['round'], snap['turn'], snap['phase'], snap['hp_at_stake'], snap['shop']), (2, 1, 'play', 2, None))
        for side in (USER, CHARACTER):
            self.assertEqual(len(snap['sides'][side]['hand']), 1)
            self.assertFalse(snap['sides'][side]['stood'] or snap['sides'][side]['busted'] or snap['sides'][side]['ready'])
            self.assertEqual(snap['sides'][side]['hp_lost'], 0)
        self.assertEqual(snap['sides'][USER]['hp'], bj.MAX_HP - 1)

    def test_temporary_cards_leave_at_the_round_s_end(self):
        game = bj.Game(Rigged([2], [3]))
        game._seats[USER].deck.append(card(3, 'hearts', 'gold', temp=True))
        self.assertEqual(sum(c['temp'] for c in game.snapshot()['sides'][USER]['deck']), 1)
        finish_round(game)
        game.end_summary()
        self.assertEqual(sum(c['temp'] for c in game.snapshot()['sides'][USER]['deck']), 0)


class EnhancementTest(unittest.TestCase):
    def test_a_gold_card_pays_five_when_drawn_and_turns_plain(self):
        game = bj.Game(Rigged([2], [10]))
        stack(game, USER, (6, 'hearts', 'gold'), 2)
        game.act(HIT)
        snap = game.snapshot()
        draw = next(e for e in snap['events'] if e['type'] == 'draw' and e['side'] == USER)
        self.assertEqual(draw['card']['enh'], 'gold')  # as drawn
        self.assertIn({'type': 'gold', 'side': USER, 'delta': 5, 'reason': 'gold_card'}, snap['events'])
        self.assertEqual((snap['sides'][USER]['gold'], snap['sides'][USER]['hand'][-1]['enh']), (5, None))

    def test_a_kingdom_card_raises_this_round_s_cap_by_three_and_turns_plain(self):
        game = bj.Game(Rigged([10], [10]))
        stack(game, USER, (9, 'hearts', 'kingdom'), 2)
        game.act(HIT)
        snap = game.snapshot()['sides'][USER]
        self.assertEqual((snap['score_cap'], snap['base_cap'], snap['hand'][-1]['enh']), (24, 21, None))
        finish_round(game)
        next_round(game)
        self.assertEqual(game.snapshot()['sides'][USER]['score_cap'], 21)

    def test_a_rewind_card_asks_to_keep_or_discard_before_the_cap_is_checked(self):
        game = bj.Game(Rigged([10], [10]))
        stack(game, USER, (5, 'hearts', 'rewind'), 2)
        uid = game._seats[USER].deck[0]['uid']
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual(snap['pending'], {'kind': 'rewind', 'card': {'rank': 5, 'suit': 'hearts', 'face_up': True,
                                                                     'enh': 'rewind', 'temp': False, 'uid': uid}})
        self.assertEqual((snap['to_move'], snap['legal_actions'], snap['sides'][USER]['busted']), (USER, [], False))
        with self.assertRaises(bj.IllegalAction):
            game.act(STAND)
        with self.assertRaises(bj.IllegalAction):
            game.shop('pick', choice='maybe')
        game.shop('pick', choice='discard')
        snap = game.snapshot()
        self.assertEqual(snap['events'][0], {'type': 'discard', 'side': USER, 'at': 1,
                                             'card': {'rank': 5, 'suit': 'hearts', 'face_up': True, 'enh': 'rewind',
                                                      'temp': False, 'uid': uid}})
        self.assertEqual((ranks(snap['sides'][USER]['hand']), snap['sides'][USER]['points'], snap['pending']), ([10], 10, None))
        self.assertEqual(snap['sides'][USER]['deck_count'] + len(snap['sides'][USER]['hand']), 2)
        self.assertEqual(len(snap['sides'][USER]['deck']), 3)  # the discard is still the seat's
        self.assertEqual(snap['sides'][USER]['discards'], [snap['events'][0]['card']])
        self.assertEqual(snap['legal_actions'], [HIT, STAND])

    def test_a_rewind_kept_or_timed_out_stays_and_counts(self):
        for answer in ('keep', None):
            game = bj.Game(Rigged([10], [10]))
            stack(game, USER, (5, 'hearts', 'rewind'), 2)
            game.act(HIT)
            game.shop('pick', choice=answer) if answer else game.time_out()
            snap = game.snapshot()
            self.assertEqual((ranks(snap['sides'][USER]['hand']), snap['pending']), ([10, 5], None), answer)
            self.assertEqual(snap['legal_actions'], [HIT, STAND])

    def test_a_kept_rewind_over_the_cap_busts(self):
        game = bj.Game(Rigged([10], [10]))
        stack(game, USER, (5, 'hearts', 'rewind'))
        game.act(HIT)
        game.shop('pick', choice='keep')
        self.assertFalse(game.snapshot()['sides'][USER]['busted'])
        game = bj.Game(Rigged([10], [10]))
        stack(game, USER, 9, (5, 'hearts', 'rewind'))
        game.act(HIT)
        game.act(HIT)
        game.shop('pick', choice='keep')
        self.assertTrue(game.snapshot()['sides'][USER]['busted'])

    def test_her_rewind_card_that_makes_21_is_checked_once(self):
        game = bj.Game(Rigged([10], [10]))
        game._seats[CHARACTER].hand = cards(10, 5)
        game._step()
        game._take(CHARACTER, card(6, 'hearts', 'rewind'), False)
        self.assertEqual(types(game.snapshot()['events']), ['draw', 'twenty_one'])


class GameEndTest(unittest.TestCase):
    def test_zero_hp_is_out_and_the_survivor_wins(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game._seats[USER].hp = 1
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['winner'], snap['sides'][USER]['hp']), ('game_over', CHARACTER, 0))
        self.assertEqual(snap['events'][-1], {'type': 'game_end', 'winner': CHARACTER})
        self.assertEqual((snap['to_move'], snap['legal_actions'], snap['shop']), (None, [], None))

    def test_both_out_at_once_ends_without_a_winner(self):
        game = bj.Game(Rigged([10, 6, 9], [10]))
        stack(game, CHARACTER, 3, 9, 2, 2)
        game._seats[USER].hp = game._seats[CHARACTER].hp = 1
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['winner']), ('game_over', None))
        self.assertEqual(snap['events'][-1], {'type': 'game_end', 'winner': None})

    def test_hp_never_goes_below_zero(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game.round = 4  # a stake of 3
        game._seats[USER].hp = 2
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual((snap['hp_at_stake'], snap['sides'][USER]['hp'], snap['sides'][USER]['hp_lost']), (3, 0, 2))


class IllegalActionTest(unittest.TestCase):
    def test_unknown_action(self):
        with self.assertRaises(bj.IllegalAction):
            bj.Game(random.Random(1)).act('double')

    def test_advance_while_the_user_chooses(self):
        with self.assertRaises(bj.IllegalAction):
            bj.Game(random.Random(1)).advance()

    def test_act_between_rounds(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game.act(HIT)
        game.act(HIT)
        with self.assertRaises(bj.IllegalAction):
            game.act(STAND)
        with self.assertRaises(bj.IllegalAction):
            game.time_out()
        game.end_summary()
        for step in (lambda: game.act(STAND), game.time_out, game.advance):
            with self.assertRaises(bj.IllegalAction):
                step()

    def test_shop_steps_outside_the_shop_and_picks_without_a_choice(self):
        game = bj.Game(random.Random(1))
        for action in ('buy', 'refresh', 'finish', 'pick', 'sell'):
            with self.assertRaises(bj.IllegalAction):
                game.shop(action, slot=0)
        for step in (game.character_step, game.shop_timeout):
            with self.assertRaises(bj.IllegalAction):
                step()

    def test_rejected_action_changes_nothing(self):
        game = bj.Game(random.Random(1))
        before = game.snapshot()
        with self.assertRaises(bj.IllegalAction):
            game.act('split')
        self.assertEqual(game.snapshot(), before)


def play_one(game, snap, user_stand_at=15):
    if snap['phase'] == 'shop':
        game.shop('finish')
    elif snap['pending'] is not None:
        game.time_out()
    elif snap['to_move'] == USER:
        game.act(HIT if snap['sides'][USER]['points'] < user_stand_at and HIT in snap['legal_actions'] else STAND)
    elif snap['phase'] == 'round_over':
        game.end_summary()
    else:
        game.advance()


def play_out(game, limit=2000):
    for _ in range(limit):
        snap = game.snapshot()
        if snap['phase'] == 'game_over':
            return snap
        play_one(game, snap)
    raise AssertionError('game did not end')


class WholeGameTest(unittest.TestCase):
    def test_same_seed_same_game(self):
        def log(seed):
            base = card(1, 'spades')['uid'] + 1  # the uid of the game's first card
            game, steps = bj.Game(random.Random(seed)), []
            while not steps or steps[-1]['phase'] != 'game_over':
                steps.append(game.snapshot())
                if steps[-1]['phase'] != 'game_over':
                    play_one(game, steps[-1])
            return rebased(steps, base)

        def rebased(x, base):
            if isinstance(x, dict):
                return {k: v - base if k == 'uid' else [u - base for u in v] if k == 'deck_uids' else rebased(v, base)
                        for k, v in x.items()}
            return [rebased(v, base) for v in x] if isinstance(x, list) else x

        self.assertEqual(log(42), log(42))
        self.assertNotEqual(log(42), log(43))

    def test_a_game_ends_with_one_survivor_or_none(self):
        for seed in range(30):
            snap = play_out(bj.Game(random.Random(seed)))
            left = [s for s in (USER, CHARACTER) if snap['sides'][s]['hp'] > 0]
            self.assertLessEqual(len(left), 1)
            self.assertEqual(snap['winner'], left[0] if left else None)
            self.assertEqual(snap['events'][-1], {'type': 'game_end', 'winner': snap['winner']})

    def test_nothing_is_legal_after_the_game(self):
        game = bj.Game(random.Random(0))
        play_out(game)
        for step in (game.advance, game.time_out, lambda: game.act(HIT), lambda: game.shop('finish')):
            with self.assertRaises(bj.IllegalAction):
                step()

    def test_the_last_round_s_summary_ends_once_and_leaves_the_game_over(self):
        game = bj.Game(random.Random(0))
        play_out(game)
        game.end_summary()
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['events'], snap['legal_actions']), ('game_over', [], []))
        with self.assertRaises(bj.IllegalAction):
            game.end_summary()

    def test_snapshot_is_json(self):
        game = bj.Game(random.Random(3))
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual(json.loads(json.dumps(snap)), snap)
        finish_round(game)
        if game.phase != 'game_over':
            game.end_summary()
            snap = game.snapshot()
            self.assertEqual(json.loads(json.dumps(snap)), snap)


if __name__ == '__main__':
    unittest.main()
