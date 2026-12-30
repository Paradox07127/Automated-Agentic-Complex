"""Twenty-one: the soft ace, a bust's cost and the game's end."""
from pathlib import Path
import random
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import blackjack as bj  # noqa: E402
from play.shop import card  # noqa: E402

USER, CHARACTER, HIT, STAND = bj.USER, bj.CHARACTER, bj.HIT, bj.STAND


class Rigged(random.Random):
    """Shuffles the 52-card deck so that the deal, one card at a time round the seats from the dealer, gives each seat the
    given ranks first (in that order), and leaves each round's shuffle of a seat's own deck as it is."""

    def __init__(self, user=(), her=()):
        super().__init__(0)
        self.decks = {USER: list(user), CHARACTER: list(her)}

    def choice(self, seq):
        return USER if USER in seq else super().choice(seq)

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
        deck[:] = [picks[seat][k] for k in range(10) for seat in (USER, CHARACTER)] + rest


def h(*pairs):
    return [card(rank, suit) for rank, suit in pairs]


class EventTest(unittest.TestCase):
    def test_a_drawn_enhance_says_what_it_did_before_the_card_turns_plain(self):
        for enh, effect in (('gold', ('gold', bj.GOLD_CARD)), ('kingdom', ('cap', bj.KINGDOM_CAP))):
            game = bj.Game(Rigged([2, 3], [2, 3]))
            game._events.clear()
            game._take(USER, card(4, 'spades', enh), False)
            said = next(e for e in game._events if e['type'] == 'enhanced')
            self.assertEqual((said['card']['enh'], said['effects']), (enh, [{'type': effect[0], 'value': effect[1]}]))
            self.assertEqual([e['type'] for e in game._events][:2], ['draw', 'enhanced'])

    def test_a_gold_card_that_pays_nothing_tells_nothing(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        game._gain_relic(USER, 'R99')
        game._events.clear()
        drawn = card(4, 'spades', 'gold')
        game._take(USER, drawn, False)
        self.assertEqual(([e['type'] for e in game._events], drawn['enh']), (['draw'], None))

    def test_a_seat_without_cards_stands_at_the_deal_without_a_choice(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        game._events.clear()
        game._seats[USER].deck = []
        game._draw(USER, True)
        self.assertEqual(([e['type'] for e in game._events], game.snapshot()['decide_s']), (['stand'], 0))

    def test_an_opened_pack_is_named(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        game.phase, seat = 'shop', game._seats[USER]
        for each in game._seats.values():
            each.visit = bj.Visit(game._rng, False, [])
        at = next(k for k, slot in enumerate(seat.visit.slots) if slot['kind'] == 'pack')
        seat.gold = 5
        game.shop('buy', slot=at)
        self.assertEqual(game.snapshot()['pending']['pack'], seat.visit.slots[at]['id'])

    def test_a_look_before_the_draw_names_its_blessing(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        game._gain_relic(USER, bj.relics.PEEK)
        game._seats[USER].deck = h(*[(2, 'hearts')] * bj.relics.PEEK_DECK)
        game._events.clear()
        game._draw(USER, False)
        self.assertEqual([(e['relic'], e['effects'][0]['type']) for e in game._events if e['type'] == 'relic'],
                         [(bj.relics.PEEK, 'choose_draw')])

    def test_a_blessing_is_told_before_what_it_sets_off(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        game._events.clear()
        game._gain_relic(USER, 'R61')
        self.assertEqual([e['effects'][0]['type'] for e in game._events if e['type'] == 'relic'], ['gain', 'copy'])

    def test_a_card_taken_from_a_pack_is_told(self):
        game = bj.Game(Rigged([2, 3], [2, 3]))
        game._events.clear()
        game._ask(USER, {'kind': 'pack', 'offer': h((9, 'clubs'))})
        game._resolve(USER, 0)
        self.assertIn(('card_gain', 9), [(e['type'], e.get('card', {}).get('rank')) for e in game._events])


class PointsTest(unittest.TestCase):
    def test_a_soft_hand_can_take_a_ten_without_busting(self):
        game = bj.Game(Rigged())
        seat = game._seats[CHARACTER]
        seat.hand = h((1, 'hearts'), (5, 'clubs'))
        seat.deck = h((10, 'spades'), (9, 'diamonds'))
        view = game._view(CHARACTER)
        self.assertEqual(game._side(CHARACTER)['bust_pct'], 0)
        self.assertEqual(bj.character_policy.draw_or_stand(view), HIT)
        offer = h((10, 'spades'), (4, 'clubs'), (5, 'diamonds'))
        self.assertEqual(bj.character_policy.answer(view, {'kind': 'peek', 'offer': offer}), 2)

    def test_an_ace_counts_one_once_eleven_would_go_over(self):
        self.assertEqual(bj.hand_points(h((1, 'spades'), (13, 'hearts'), (5, 'clubs'))), 16)
        self.assertEqual(bj.hand_points(h((1, 'spades'), (1, 'hearts'), (10, 'clubs'), (9, 'clubs'))), 21)


class RoundTest(unittest.TestCase):
    def test_a_bust_stands_at_once_and_loses_the_round(self):
        game = bj.Game(Rigged([10, 10, 2], [10, 10]))
        game.act(HIT)
        game.act(HIT)
        snap = game.snapshot()
        self.assertTrue(snap['sides'][USER]['busted'] and snap['sides'][USER]['stood'])
        self.assertEqual(snap['round_winner'], CHARACTER)
        self.assertEqual([snap['sides'][s]['hp'] for s in (USER, CHARACTER)], [bj.MAX_HP - 1, bj.MAX_HP])


class CarryOverTest(unittest.TestCase):
    def settled(self, hand, relic):
        game = bj.Game(Rigged([2, 3], [10, 7]))
        game._gain_relic(USER, relic)
        game._seats[USER].hand = h(*hand)
        game._settle()
        return game

    def test_a_card_the_bust_saver_already_counted_takes_no_points_with_it(self):
        game = bj.Game(Rigged([10, 10, 5, 2], [10, 7]))
        for relic in ('R95', 'R96'):
            game._gain_relic(USER, relic)
        seat = game._seats[USER]
        while len(seat.drawn) < 4:
            points = seat.points
            game._draw(USER, forced=False)
        self.assertEqual((points, seat.points, len(seat.hand)), (1, 3, 3))

    def test_the_shop_starts_with_no_points_of_the_last_round(self):
        game = self.settled([(7, 'spades'), (7, 'hearts'), (7, 'clubs')], 'R54')
        game.end_summary()
        self.assertEqual(game.snapshot()['sides'][USER]['points'], 0)

    def test_a_jack_queen_king_heals_when_it_counts_66_already(self):
        game = bj.Game(Rigged([2, 3], [10, 7]))
        game._gain_relic(USER, 'R46')
        seat = game._seats[USER]
        seat.hand, seat.bonus, seat.hp = h((11, 'spades'), (12, 'hearts'), (13, 'clubs')), 36, 5
        game._settle()
        self.assertEqual((seat.points, seat.hp), (66, 7))

    def test_the_gold_a_blessing_pays_at_the_settle_counts_as_the_settle_s(self):
        game = self.settled([(10, 'spades')], 'R93')
        self.assertIn((3, 'settle'), [(e['delta'], e['reason']) for e in game._events if e['type'] == 'gold' and e['side'] == USER])

    def test_the_final_deck_holds_no_card_that_left_it(self):
        game = bj.Game(Rigged([2, 3], [10, 7]))
        seat = game._seats[USER]
        game._gain_relic(USER, 'R56')
        seat.hp, seat.stood, seat.bust = 1, True, True
        kept = len(seat.deck)
        game._settle()
        self.assertEqual(game.phase, 'game_over')
        game.end_summary()
        self.assertEqual(len(game.snapshot()['sides'][USER]['deck']), kept)

    def test_the_computer_takes_the_card_it_can_put_back_when_every_offer_busts(self):
        game = bj.Game(Rigged())
        game._seats[CHARACTER].hand = h((10, 'spades'), (9, 'hearts'))
        offer = h((3, 'spades'), (9, 'clubs'), (10, 'clubs'))
        offer[1]['enh'] = 'rewind'
        self.assertEqual(bj.character_policy.answer(game._view(CHARACTER), {'kind': 'peek', 'offer': offer}), 1)


def play_out(game, buys=False):
    for _ in range(2000):
        snap = game.snapshot()
        if snap['phase'] == 'game_over':
            return snap
        if snap['pending'] is not None:
            game.shop('pick', choice={'peek': 0, 'rewind': 'keep', 'suit': 'spades'}.get(snap['pending']['kind']))
        elif snap['phase'] == 'shop' and not snap['sides'][USER]['ready']:
            can = [k for k, slot in enumerate(snap['shop']['slots'])
                   if buys and not slot['sold'] and not slot['full'] and slot['price'] <= snap['sides'][USER]['gold']]
            game.shop(*('buy', can[0]) if can else ('finish',))
        elif snap['phase'] == 'shop':
            game.computer_step()
        elif USER in game.choosing():
            game.act(HIT if snap['sides'][USER]['points'] < (17 if buys else 15) and HIT in snap['legal_actions'] else STAND)
        elif snap['phase'] == 'round_over':
            game.end_summary()
        else:
            game.advance()
    raise AssertionError('game did not end')


class WholeGameTest(unittest.TestCase):
    def test_a_game_ends_with_one_survivor_or_none(self):
        for seed in range(30):
            game = bj.Game(random.Random(seed), seed % 3)
            snap = play_out(game)
            left = [s for s, side in snap['sides'].items() if side['hp'] > 0]
            self.assertEqual(sorted(snap["places"]), sorted(game.names))
            self.assertEqual(snap["places"].get(snap["winner"], 1), 1)
            self.assertEqual(snap["places"][USER], snap["user_place"])
            self.assertIn(snap["user_place"], range(1, len(game.names) + 1))
            self.assertLessEqual(len(left), 1)
            self.assertEqual(snap['winner'], left[0] if left else None)
            self.assertEqual(snap['events'][-1], {'type': 'game_end', 'winner': snap['winner']})

    def test_a_user_who_draws_to_17_and_buys_what_comes_wins_some_easy_games(self):
        won = sum(play_out(bj.Game(random.Random(seed)), buys=True)["winner"] == USER for seed in range(100))
        self.assertGreaterEqual(won, 10, "of 100 games")


class HardTest(unittest.TestCase):
    def test_she_risks_a_bust_rather_than_stand_on_a_lost_round(self):
        for level in ("easy", "hard"):
            game = bj.Game(Rigged([10, 10], [10, 5, 10, 11, 12, 13, 13, 5, 6, 6]), level=level)
            game.act(HIT)
            game.act(STAND)
            self.assertEqual(len(game._seats[CHARACTER].hand), 3, level)

    def test_she_draws_no_card_on_a_round_already_won(self):
        for level in ("easy", "hard"):
            game = bj.Game(Rigged([10, 10, 10], [10, 5, 2, 2, 2, 3, 3, 3, 4, 4]), level=level)
            game.act(HIT)
            game.act(HIT)  # the user busts
            game.advance()
            self.assertEqual((len(game._seats[CHARACTER].hand), game.round_winner), (3, CHARACTER), level)

    def test_what_a_blessing_pays_at_the_settle_counts_before_she_stands(self):
        for level in ("easy", "hard"):
            game = bj.Game(Rigged(), level=level)
            user, her = game._seats[USER], game._seats[CHARACTER]
            user.hand, user.stood = h((9, "spades"), (9, "hearts")), True
            her.hand, her.deck = h((10, "clubs"), (9, "clubs")), h((1, "clubs"), (2, "clubs"))
            self.assertEqual(game._draw_or_stand(CHARACTER), STAND, level)
            user.relics.append("R81")  # one point for each suit in the hand
            self.assertEqual(game._draw_or_stand(CHARACTER), HIT, level)

    def test_every_choice_in_a_shop_is_played_on_for_as_many_rounds(self):
        game = bj.Game(Rigged(), level="hard")
        game.phase, game.round = "shop", 4
        for seat in game._seats.values():  # as R56 can leave them: nobody can lose any more
            seat.deck, seat.hand = [], []
            seat.visit = bj.Visit(game._rng, False, seat.relics)
        game._seats[USER].visit.ready = True
        rounds, start = {}, bj.Game._start_round

        def next_round(played):
            start(played)
            rounds.setdefault(played, []).append(played.round)
            self.assertLess(played.round, 100, "the game never ends")
        with patch.object(bj.Game, "_start_round", next_round), \
                patch.object(bj.character_policy, "shop_plan", return_value=[{"action": "finish"}]):
            self.assertEqual(bj.lookahead.shop_step(game, CHARACTER), {"action": "finish"})
        self.assertGreater(len(rounds), bj.lookahead.SHOP_GAMES // 4)
        self.assertEqual({played[-1] for played in rounds.values()}, {4 + bj.lookahead.PLAY_ROUNDS})

    def test_she_pays_to_refresh_only_when_she_can_then_buy(self):
        game = bj.Game(Rigged(), level="hard")
        game._settle()
        game.end_summary()
        her = game._seats[CHARACTER]
        her.visit.refreshes = 1
        for slot in her.visit.slots:
            slot["id"] = "R22"  # one she does not want
        for bought, gold, refreshes in ((False, 3, False), (False, 4, True), (True, 6, False), (True, 7, True)):
            her.visit.relic_bought, her.gold = bought, gold
            plan = bj.character_policy.shop_plan(game._view(CHARACTER))
            self.assertEqual({"action": "refresh"} in plan, refreshes, (bought, gold))

    def test_a_lone_choice_is_taken_without_playing_on(self):
        game = bj.Game(Rigged(), level="hard")
        game._settle()
        game.end_summary()
        her = game._seats[CHARACTER]
        her.gold, her.visit.refreshes = 0, 1
        with patch.object(bj.lookahead, "_won", side_effect=AssertionError("played on")):
            self.assertEqual(bj.lookahead.shop_step(game, CHARACTER), {"action": "finish"})

    def test_a_computer_draws_when_only_its_relic_can_save_it(self):
        game = bj.Game(Rigged([2], [3]))
        her, user = game._seats[CHARACTER], game._seats[USER]
        her.hand, her.deck, her.relics = h((10, "spades"), (9, "hearts")), h((3, "clubs"), (10, "clubs")), ["R37"]
        her.state = {"R37": {"used": None, "times": 0, "suit": None}}
        user.hand, user.stood = h((10, "hearts"), (10, "diamonds")), True
        self.assertEqual(bj.character_policy.draw_or_stand(game._view(CHARACTER)), HIT)
        her.state["R37"]["used"] = game.round
        self.assertEqual(bj.character_policy.draw_or_stand(game._view(CHARACTER)), STAND)

    def test_an_ace_a_blessing_replaced_adds_nothing_to_a_look(self):
        game = bj.Game(Rigged([2], [3]))
        her = game._seats[CHARACTER]
        her.hand = h((1, "spades"), (10, "spades"), (11, "spades"), (12, "spades"))
        her.bonus, her.counted, her.base_cap = 7, list(her.hand), 24
        offer = h((6, "clubs"), (9, "clubs"), (4, "clubs"))
        self.assertEqual(bj.character_policy.answer(game._view(CHARACTER), {"kind": "peek", "offer": offer}), 1)

    def test_a_computer_buys_no_pack_whose_cards_it_never_takes(self):
        game = bj.Game(Rigged([2], [3]), level="hard")
        her = game._seats[CHARACTER]
        game.phase, her.gold, her.relics = "shop", 1, ["R25", "R31", "R36", "R37"]
        her.visit = bj.Visit(game._rng, False, her.relics)
        for slot in her.visit.slots:
            if slot["kind"] == "pack":
                slot.update(id="FaceCardPack")
        self.assertEqual(bj.character_policy.shop_plan(game._view(CHARACTER)), [{"action": "finish"}])

    def test_she_shops_while_a_choice_of_the_user_waits(self):
        game = bj.Game(Rigged([10, 10], [10, 5]), level="hard")
        game._settle()
        game.end_summary()
        waiting = {"kind": "pack", "offer": h((2, "spades"), (3, "hearts"), (4, "clubs"))}
        game._seats[USER].pending = waiting
        while game.next_step_s() is not None:
            game.computer_step()
        self.assertTrue(game._seats[CHARACTER].relics)
        self.assertIs(game._seats[USER].pending, waiting)

    def test_she_shops_while_the_user_has_yet_to_pick_the_suit_of_a_blessing(self):
        game = bj.Game(Rigged([10, 10], [10, 5]), level="hard")
        game._settle()
        game.end_summary()
        game._gain_relic(USER, "R71")
        self.assertEqual(game._seats[USER].pending["kind"], "suit")
        with patch.multiple(bj.lookahead, DRAW_GAMES=4, SHOP_GAMES=4):
            while game.next_step_s() is not None:
                game.computer_step()
        self.assertTrue(game._seats[CHARACTER].visit.ready)
        self.assertIsNone(game._seats[USER].state["R71"]["suit"], "it stays the user's to pick")

    def test_a_hard_game_of_four_ends_with_one_survivor_or_none(self):
        game = bj.Game(random.Random(4), 2, "hard")
        with patch.multiple(bj.lookahead, DRAW_GAMES=4, SHOP_GAMES=4):
            snap = play_out(game)
        self.assertLessEqual(sum(side["hp"] > 0 for side in snap["sides"].values()), 1)
