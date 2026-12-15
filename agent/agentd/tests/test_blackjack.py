import json
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play.blackjack import (CHARACTER, HIT, STAND, USER, IllegalAction, Game, card_points,  # noqa: E402
                            character_action, hand_points, hp_loss, MAX_HP, SCORE_CAP)


class StackedRandom(random.Random):
    """Puts the given ranks on top of each shuffled deck, in shuffle order (user deck, then character deck, per
    round), and picks the given dealer."""

    def __init__(self, tops, dealer=USER):
        super().__init__(0)
        self.tops = list(tops)
        self.dealer = dealer

    def choice(self, seq):
        return self.dealer

    def shuffle(self, deck):
        top = self.tops.pop(0) if self.tops else []
        rest = list(deck)
        front = []
        for rank in top:
            card = next(c for c in rest if c[0] == rank)
            rest.remove(card)
            front.append(card)
        deck[:] = front + rest


def types(events):
    return [e['type'] for e in events]


class PointsTest(unittest.TestCase):
    def test_number_cards_count_their_rank(self):
        self.assertEqual([card_points(rank) for rank in range(2, 11)], list(range(2, 11)))

    def test_face_cards_count_ten(self):
        self.assertEqual([card_points(rank) for rank in (11, 12, 13)], [10, 10, 10])

    def test_ace_is_always_one_never_eleven(self):
        self.assertEqual(card_points(1), 1)
        self.assertEqual(hand_points([(1, 'spades'), (13, 'hearts')]), 11)
        self.assertEqual(hand_points([(1, 'spades'), (1, 'hearts'), (9, 'clubs')]), 11)

    def test_hand_points_sum(self):
        self.assertEqual(hand_points([]), 0)
        self.assertEqual(hand_points([(10, 'spades'), (12, 'hearts'), (2, 'clubs')]), 22)

    def test_hp_loss_grows_with_the_round(self):
        self.assertEqual([hp_loss(n) for n in (1, 2, 3)], [1, 2, 3])


class CharacterPolicyTest(unittest.TestCase):
    def test_hits_below_seventeen(self):
        self.assertEqual(character_action([(10, 'spades'), (6, 'hearts')]), HIT)
        self.assertEqual(character_action([]), HIT)

    def test_stands_from_seventeen(self):
        self.assertEqual(character_action([(10, 'spades'), (7, 'hearts')]), STAND)
        self.assertEqual(character_action([(10, 'spades'), (9, 'hearts')]), STAND)


class RoundTest(unittest.TestCase):
    def test_start_announces_dealer_and_round(self):
        game = Game(StackedRandom([], dealer=CHARACTER))
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['game_start', 'round_start'])
        self.assertEqual(snap['dealer'], CHARACTER)
        self.assertEqual((snap['round'], snap['turn'], snap['phase']), (1, 1, 'play'))
        self.assertEqual(snap['to_move'], USER)
        self.assertEqual(snap['legal_actions'], [HIT, STAND])
        for side in (USER, CHARACTER):
            self.assertEqual(snap['sides'][side]['hand'], [])
            self.assertEqual(snap['sides'][side]['hp'], MAX_HP)
            self.assertEqual(snap['sides'][side]['deck_count'], 52)

    def test_hit_deals_one_face_up_card_to_each_drawing_side(self):
        game = Game(StackedRandom([[5], [9]]))
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['hit', 'deal', 'hit', 'deal'])
        self.assertEqual([e['side'] for e in snap['events']], [USER, USER, CHARACTER, CHARACTER])
        self.assertEqual(snap['sides'][USER]['hand'], [{'rank': 5, 'suit': 'spades', 'face_up': True}])
        self.assertEqual(snap['sides'][CHARACTER]['points'], 9)
        self.assertEqual(snap['sides'][USER]['deck_count'], 51)
        self.assertEqual(snap['turn'], 2)

    def test_reveal_order_starts_at_the_dealer(self):
        game = Game(StackedRandom([[5], [9]], dealer=CHARACTER))
        game.act(HIT)
        self.assertEqual([e['side'] for e in game.snapshot()['events']], [CHARACTER, CHARACTER, USER, USER])

    def test_user_bust_loses_the_round(self):
        game = Game(StackedRandom([[10, 10, 2], [10, 7]]))
        game.act(HIT)
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertTrue(snap['sides'][USER]['busted'])
        self.assertIn({'type': 'bust', 'side': USER, 'points': 22}, snap['events'])
        self.assertEqual(snap['phase'], 'round_over')
        self.assertEqual(snap['round_winner'], CHARACTER)
        self.assertEqual(snap['events'][-1], {'type': 'round_end', 'round': 1, 'winner': CHARACTER, 'hp_loss': 1})
        self.assertEqual(snap['sides'][USER]['hp'], MAX_HP - 1)
        self.assertEqual(snap['sides'][CHARACTER]['hp'], MAX_HP)

    def test_character_bust_loses_to_a_low_hand(self):
        game = Game(StackedRandom([[2], [10, 6, 10]]))
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertEqual((snap['to_move'], snap['legal_actions']), (CHARACTER, ['advance']))
        game.advance()
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['hit', 'deal', 'bust', 'round_end'])
        self.assertEqual(snap['round_winner'], USER)
        self.assertEqual(snap['sides'][CHARACTER]['hp'], MAX_HP - 1)

    def test_higher_points_win(self):
        game = Game(StackedRandom([[10, 9], [10, 8]]))
        game.act(HIT)
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertEqual(snap['round_winner'], USER)
        self.assertEqual((snap['sides'][USER]['points'], snap['sides'][CHARACTER]['points']), (19, 18))

    def test_equal_points_tie_and_cost_no_hp(self):
        game = Game(StackedRandom([[10, 8], [10, 8]]))
        game.act(HIT)
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertIsNone(snap['round_winner'])
        self.assertEqual(snap['events'][-1], {'type': 'round_end', 'round': 1, 'winner': None, 'hp_loss': 0})
        self.assertEqual([snap['sides'][s]['hp'] for s in (USER, CHARACTER)], [MAX_HP, MAX_HP])

    def test_both_bust_is_a_tie(self):
        game = Game(StackedRandom([[10, 6, 9], [10, 6, 8]]))
        game.act(HIT)
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertTrue(snap['sides'][USER]['busted'] and snap['sides'][CHARACTER]['busted'])
        self.assertIsNone(snap['round_winner'])

    def test_twenty_one_stops_drawing(self):
        game = Game(StackedRandom([[10, 1, 10], [10, 8]]))
        game.act(HIT)
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertIn({'type': 'twenty_one', 'side': USER}, snap['events'])
        self.assertEqual(snap['sides'][USER]['points'], SCORE_CAP)
        self.assertEqual(snap['round_winner'], USER)

    def test_stand_is_final_for_the_round(self):
        game = Game(StackedRandom([[], [10, 2, 3]]))
        game.act(STAND)
        self.assertTrue(game.snapshot()['sides'][USER]['stood'])
        with self.assertRaises(IllegalAction):
            game.act(HIT)

    def test_next_round_resets_hands_and_raises_the_stake(self):
        game = Game(StackedRandom([[10, 10, 2], [10, 7]]))
        for _ in range(3):
            game.act(HIT)
        game.advance()
        snap = game.snapshot()
        self.assertEqual(types(snap['events']), ['round_start'])
        self.assertEqual((snap['round'], snap['turn'], snap['phase'], snap['hp_at_stake']), (2, 1, 'play', 2))
        for side in (USER, CHARACTER):
            self.assertEqual(snap['sides'][side]['hand'], [])
            self.assertFalse(snap['sides'][side]['stood'] or snap['sides'][side]['busted'])
            self.assertEqual(snap['sides'][side]['deck_count'], 52)
        self.assertEqual(snap['sides'][USER]['hp'], MAX_HP - 1)


class IllegalActionTest(unittest.TestCase):
    def test_unknown_action(self):
        game = Game(random.Random(1))
        with self.assertRaises(IllegalAction):
            game.act('double')

    def test_advance_while_the_user_must_act(self):
        game = Game(random.Random(1))
        with self.assertRaises(IllegalAction):
            game.advance()

    def test_act_between_rounds(self):
        game = Game(StackedRandom([[10, 10, 2], [10, 7]]))
        for _ in range(3):
            game.act(HIT)
        with self.assertRaises(IllegalAction):
            game.act(STAND)

    def test_rejected_action_changes_nothing(self):
        game = Game(random.Random(1))
        before = game.snapshot()
        with self.assertRaises(IllegalAction):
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
            game, steps = Game(random.Random(seed)), []
            for _ in range(500):
                snap = game.snapshot()
                steps.append(snap)
                if snap['phase'] == 'game_over':
                    return steps
                if snap['to_move'] == USER:
                    game.act(HIT if snap['sides'][USER]['points'] < 15 else STAND)
                else:
                    game.advance()
            raise AssertionError('game did not end')

        self.assertEqual(log(42), log(42))
        self.assertNotEqual(log(42), log(43))

    def test_game_ends_when_one_side_runs_out_of_hp(self):
        for seed in range(20):
            snap = play_out(Game(random.Random(seed)))
            loser = USER if snap['winner'] == CHARACTER else CHARACTER
            self.assertIn(snap['winner'], (USER, CHARACTER))
            self.assertEqual(snap['sides'][loser]['hp'], 0)
            self.assertGreater(snap['sides'][snap['winner']]['hp'], 0)
            self.assertEqual(snap['events'][-1], {'type': 'game_end', 'winner': snap['winner']})
            self.assertEqual((snap['to_move'], snap['legal_actions']), (None, []))

    def test_nothing_is_legal_after_the_game(self):
        game = Game(random.Random(0))
        play_out(game)
        with self.assertRaises(IllegalAction):
            game.advance()
        with self.assertRaises(IllegalAction):
            game.act(HIT)

    def test_snapshot_is_json(self):
        game = Game(random.Random(3))
        game.act(HIT)
        snap = game.snapshot()
        self.assertEqual(json.loads(json.dumps(snap)), snap)


if __name__ == '__main__':
    unittest.main()
