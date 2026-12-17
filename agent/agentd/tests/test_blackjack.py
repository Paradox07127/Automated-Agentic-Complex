"""The rules of twenty-one as the game's 巫数乱斗 plays them, without its relics and shop: own decks dealt once, a forced
first draw, simultaneous choices, the soft ace, the per-seat cap, the settle table's damage and the game's end."""
import json
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402

USER, CHARACTER, HIT, STAND = bj.USER, bj.CHARACTER, bj.HIT, bj.STAND


class Rigged(random.Random):
    """Shuffles the 52-card deck so that the deal, one card at a time round the seats from the top, gives each seat the
    given ranks first (in that order), and leaves each round's shuffle of a seat's own deck as it is; picks the given
    dealer."""

    def __init__(self, user=(), her=(), dealer=USER):
        super().__init__(0)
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
                card = next(c for c in rest if c[0] == rank)
                rest.remove(card)
                picks[seat].append(card)
        for seat in (USER, CHARACTER):
            while len(picks[seat]) < 10:
                picks[seat].append(rest.pop())
        deck[:] = [picks[seat][k] for k in range(10) for seat in (USER, CHARACTER)] + rest


def types(events):
    return [e['type'] for e in events]


def ranks(hand):
    return [c['rank'] for c in hand]


class PointsTest(unittest.TestCase):
    def test_number_cards_count_their_rank_and_faces_ten(self):
        self.assertEqual([bj.card_points(rank) for rank in range(2, 14)], [2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10, 10])

    def test_an_ace_counts_eleven_while_that_stays_under_the_cap(self):
        self.assertEqual(bj.hand_points([(1, 'spades'), (13, 'hearts')]), 21)
        self.assertEqual(bj.hand_points([(1, 'spades'), (6, 'hearts')]), 17)
        self.assertEqual(bj.hand_points([(1, 'spades'), (1, 'hearts')]), 12)
        self.assertEqual(bj.hand_points([(1, 'spades'), (1, 'hearts'), (9, 'clubs')]), 21)

    def test_an_ace_counts_one_once_eleven_would_go_over(self):
        self.assertEqual(bj.hand_points([(1, 'spades'), (13, 'hearts'), (5, 'clubs')]), 16)
        self.assertEqual(bj.hand_points([(1, 'spades'), (1, 'hearts'), (10, 'clubs'), (9, 'clubs')]), 21)

    def test_the_cap_is_each_hand_s_own(self):
        self.assertEqual(bj.hand_points([(1, 'spades'), (1, 'hearts')], cap=22), 22)
        self.assertEqual(bj.hand_points([(1, 'spades'), (13, 'hearts')], cap=20), 11)

    def test_hand_points_sum(self):
        self.assertEqual(bj.hand_points([]), 0)
        self.assertEqual(bj.hand_points([(10, 'spades'), (12, 'hearts'), (2, 'clubs')]), 22)

    def test_hp_loss_follows_the_round_settle_table(self):
        self.assertEqual([bj.hp_loss(n) for n in range(1, 9)], [1, 2, 2, 3, 3, 3, 3, 3])
        self.assertEqual(bj.hp_loss(40), 3)


class CharacterPolicyTest(unittest.TestCase):
    def test_draws_below_seventeen(self):
        self.assertEqual(bj.character_action([(10, 'spades'), (6, 'hearts')]), HIT)
        self.assertEqual(bj.character_action([]), HIT)

    def test_stands_from_seventeen_counting_a_soft_ace(self):
        self.assertEqual(bj.character_action([(10, 'spades'), (7, 'hearts')]), STAND)
        self.assertEqual(bj.character_action([(1, 'spades'), (6, 'hearts')]), STAND)


class DeckTest(unittest.TestCase):
    def test_each_seat_gets_ten_cards_of_one_shared_deck_once(self):
        game = bj.Game(random.Random(5))
        decks = {seat: game._seats[seat].deck + game._seats[seat].hand for seat in (USER, CHARACTER)}
        self.assertEqual([len(d) for d in decks.values()], [10, 10])
        self.assertFalse(set(decks[USER]) & set(decks[CHARACTER]))
        snap = game.snapshot()
        self.assertEqual([snap['sides'][s]['deck_count'] for s in (USER, CHARACTER)], [9, 9])

    def test_the_deck_persists_and_hands_go_back_to_their_owner_at_the_next_round(self):
        game = bj.Game(random.Random(5))
        owned = {seat: sorted(game._seats[seat].deck + game._seats[seat].hand) for seat in (USER, CHARACTER)}
        for _ in range(3):
            while game.phase == 'play':
                game.act(HIT) if USER in game.choosing() else game.advance()
            if game.phase == 'game_over':
                break
            game.advance()
            for seat in (USER, CHARACTER):
                self.assertEqual(sorted(game._seats[seat].deck + game._seats[seat].hand), owned[seat])
                self.assertEqual(len(game._seats[seat].hand), bj.FORCED_DRAWS)

    def test_each_round_shuffles_each_seat_s_own_deck(self):
        shuffled = []

        class Watch(random.Random):
            def shuffle(self, deck):
                shuffled.append(len(deck))
                super().shuffle(deck)

        game = bj.Game(Watch(1))
        self.assertEqual(shuffled, [52, 10, 10])
        game.act(STAND)
        while game.phase == 'play':
            game.advance()
        game.advance()
        self.assertEqual(shuffled, [52, 10, 10, 10, 10])


class RoundTest(unittest.TestCase):
    def test_a_round_starts_with_one_forced_card_each_from_the_dealer_on(self):
        game = bj.Game(Rigged([5], [9], dealer=CHARACTER))
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['game_start', 'round_start', 'draw', 'draw'])
        self.assertEqual(snap['events'][1], {'type': 'round_start', 'round': 1, 'dealer': CHARACTER, 'hp_at_stake': 1})
        self.assertEqual([(e['side'], e['card']['rank'], e['forced']) for e in snap['events'][2:]],
                         [(CHARACTER, 9, True), (USER, 5, True)])
        self.assertEqual((snap['round'], snap['turn'], snap['phase'], snap['dealer']), (1, 1, 'play', CHARACTER))
        self.assertEqual((snap['to_move'], snap['legal_actions'], snap['choice_s']), (USER, [HIT, STAND], 15))
        for side in (USER, CHARACTER):
            self.assertEqual((snap['sides'][side]['hp'], snap['sides'][side]['score_cap']), (bj.MAX_HP, 21))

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
            self.assertEqual(game._seats[seat].hand[-1], own[seat][0])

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

    def test_the_round_ends_once_everyone_has_stood(self):
        game = bj.Game(Rigged([10, 8], [10, 6, 3]))
        game.act(HIT)
        game.act(STAND)
        self.assertEqual(game.phase, 'play')
        game.advance()
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['stand', 'round_end'])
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

    def test_both_busting_both_lose(self):
        game = bj.Game(Rigged([10, 6, 9], [10, 6, 8]))
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertTrue(snap['sides'][USER]['busted'] and snap['sides'][CHARACTER]['busted'])
        self.assertIsNone(snap['round_winner'])
        self.assertEqual(snap['events'][-1]['hp_loss'], {USER: 1, CHARACTER: 1})

    def test_the_lower_points_lose_the_stake_of_the_round(self):
        game = bj.Game(Rigged([10, 9], [10, 8]))
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertEqual((snap['round_winner'], snap['sides'][CHARACTER]['hp']), (USER, bj.MAX_HP - 1))
        self.assertEqual((snap['sides'][USER]['points'], snap['sides'][CHARACTER]['points']), (19, 18))

    def test_a_tie_for_first_costs_nobody_hp(self):
        game = bj.Game(Rigged([10, 8], [10, 8]))
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertIsNone(snap['round_winner'])
        self.assertEqual(snap['events'][-1], {'type': 'round_end', 'round': 1, 'winner': None, 'hp_loss': {}})
        self.assertEqual([snap['sides'][s]['hp'] for s in (USER, CHARACTER)], [bj.MAX_HP, bj.MAX_HP])

    def test_reaching_the_cap_stands(self):
        game = bj.Game(Rigged([10, 1], [10, 8]))
        game.act(HIT)
        snap = game.snapshot()
        self.assertIn({'type': 'twenty_one', 'side': USER}, snap['events'])
        self.assertEqual(snap['sides'][USER]['points'], 21)
        self.assertTrue(snap['sides'][USER]['stood'])

    def test_the_cap_is_each_seat_s_own(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game._seats[USER].cap = 22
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

    def test_the_dealer_moves_on_each_round(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7], dealer=CHARACTER))
        dealers = [game.dealer]
        for _ in range(3):
            game.time_out()
            while game.phase == 'play':
                game.advance()
            game.advance()
            dealers.append(game.snapshot()['dealer'])
        self.assertEqual(dealers, [CHARACTER, USER, CHARACTER, USER])

    def test_the_next_round_raises_the_stake(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game.act(HIT)
        game.act(HIT)
        game.advance()
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['round_start', 'draw', 'draw'])
        self.assertEqual((snap['round'], snap['turn'], snap['phase'], snap['hp_at_stake']), (2, 1, 'play', 2))
        for side in (USER, CHARACTER):
            self.assertEqual(len(snap['sides'][side]['hand']), 1)
            self.assertFalse(snap['sides'][side]['stood'] or snap['sides'][side]['busted'])
            self.assertEqual((snap['sides'][side]['deck_count'], snap['sides'][side]['hp_lost']), (9, 0))
        self.assertEqual(snap['sides'][USER]['hp'], bj.MAX_HP - 1)


class GameEndTest(unittest.TestCase):
    def test_zero_hp_is_out_and_the_survivor_wins(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 7]))
        game._seats[USER].hp = 1
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual((snap['phase'], snap['winner'], snap['sides'][USER]['hp']), ('game_over', CHARACTER, 0))
        self.assertEqual(snap['events'][-1], {'type': 'game_end', 'winner': CHARACTER})
        self.assertEqual((snap['to_move'], snap['legal_actions']), (None, []))

    def test_both_out_at_once_ends_without_a_winner(self):
        game = bj.Game(Rigged([10, 6, 9], [10, 6, 8]))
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

    def test_rejected_action_changes_nothing(self):
        game = bj.Game(random.Random(1))
        before = game.snapshot()
        with self.assertRaises(bj.IllegalAction):
            game.act('split')
        self.assertEqual(game.snapshot(), before)


def play_out(game, user_stand_at=15, limit=500):
    for _ in range(limit):
        snap = game.snapshot()
        if snap['phase'] == 'game_over':
            return snap
        if snap['to_move'] == USER:
            game.act(HIT if snap['sides'][USER]['points'] < user_stand_at else STAND)
        else:
            game.advance()
    raise AssertionError('game did not end')


class WholeGameTest(unittest.TestCase):
    def test_same_seed_same_game(self):
        def log(seed):
            game, steps = bj.Game(random.Random(seed)), []
            while not steps or steps[-1]['phase'] != 'game_over':
                snap = game.snapshot()
                steps.append(snap)
                if snap['phase'] == 'game_over':
                    break
                if snap['to_move'] == USER:
                    game.act(HIT if snap['sides'][USER]['points'] < 15 else STAND)
                else:
                    game.advance()
            return steps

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
        for step in (game.advance, game.time_out, lambda: game.act(HIT)):
            with self.assertRaises(bj.IllegalAction):
                step()

    def test_snapshot_is_json(self):
        game = bj.Game(random.Random(3))
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual(json.loads(json.dumps(snap)), snap)


if __name__ == '__main__':
    unittest.main()
