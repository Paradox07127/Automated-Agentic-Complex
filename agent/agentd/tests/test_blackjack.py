"""The rules of twenty-one as the game's 巫数乱斗 plays them: own decks dealt once, a forced first draw, simultaneous
choices, the soft ace, the per-seat cap and extra points, the settle table's damage and gold, the turn and hand limits,
the enhanced cards, the shop between rounds and the game's end."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402
from play import character_policy  # noqa: E402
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
    def test_an_ace_counts_one_once_eleven_would_go_over(self):
        self.assertEqual(bj.hand_points(h((1, 'spades'), (13, 'hearts'), (5, 'clubs'))), 16)
        self.assertEqual(bj.hand_points(h((1, 'spades'), (1, 'hearts'), (10, 'clubs'), (9, 'clubs'))), 21)

    def test_hp_loss_and_gold_follow_the_round_settle_table(self):
        self.assertEqual([bj.hp_loss(n) for n in range(1, 9)], [1, 2, 2, 3, 3, 3, 3, 3])
        self.assertEqual(bj.hp_loss(40), 3)
        self.assertEqual([[bj.settle_gold(n, place) for place in (1, 2, 0)] for n in (1, 5, 6, 7, 8, 15, 40)],
                         [[6, 5, 3], [6, 5, 3], [8, 7, 5], [9, 8, 6], [10, 9, 7], [10, 9, 7], [10, 9, 7]])


class DeckTest(unittest.TestCase):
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


class RoundTest(unittest.TestCase):
    def test_a_timed_out_choice_stands(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        game.time_out()
        snap = game.snapshot()
        self.assertIn({'type': 'stand', 'side': USER, 'timeout': True}, snap['events'])
        self.assertTrue(snap['sides'][USER]['stood'])
        with self.assertRaises(bj.IllegalAction):
            game.time_out()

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

    def test_a_tie_for_first_costs_nobody_hp(self):
        game = bj.Game(Rigged([10, 8], [10, 8]))
        game.act(HIT)
        game.act(STAND)
        snap = game.snapshot()
        self.assertIsNone(snap['round_winner'])
        self.assertEqual(snap['events'][-1], {'type': 'round_end', 'round': 1, 'winner': None, 'hp_loss': {}})
        self.assertEqual([snap['sides'][s]['hp'] for s in (USER, CHARACTER)], [bj.MAX_HP, bj.MAX_HP])
        self.assertEqual([snap['sides'][s]['gold'] for s in (USER, CHARACTER)], [6, 6])

    def test_the_side_names_the_relics_that_take_no_slot(self):
        game = bj.Game(Rigged([10, 8], [10, 8]))
        game._seats[USER].relics.extend(['R95', 'R21'])
        side = game.snapshot()['sides'][USER]
        self.assertEqual(side['relics_used'], 1)
        self.assertEqual(side['slotless_relics'], ['R95', 'R96', 'R98', 'R99'])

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


class EnhancementTest(unittest.TestCase):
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


class HerPeekTest(unittest.TestCase):
    def test_her_peek_judges_the_fit_against_her_cap_after_the_draw(self):
        offer = [card(9, 'hearts'), card(3, 'spades')]
        for relics, pick in (([], 0), (['R35'], 1)):
            with self.subTest(relics=relics):
                side = {'points': 20, 'score_cap': 30, 'relics': relics}
                self.assertEqual(character_policy.answer({'side': side}, {'kind': 'peek', 'offer': offer}), pick)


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


class IllegalActionTest(unittest.TestCase):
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
    def test_a_game_ends_with_one_survivor_or_none(self):
        for seed in range(30):
            snap = play_out(bj.Game(random.Random(seed)))
            left = [s for s in (USER, CHARACTER) if snap['sides'][s]['hp'] > 0]
            self.assertLessEqual(len(left), 1)
            self.assertEqual(snap['winner'], left[0] if left else None)
            self.assertEqual(snap['events'][-1], {'type': 'game_end', 'winner': snap['winner']})


if __name__ == '__main__':
    unittest.main()
