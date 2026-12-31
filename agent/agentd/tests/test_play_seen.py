"""What her model is told of the game she sits at: enough to talk about it, and nothing she could not see from her seat."""
import random
import unittest

import support  # noqa: F401
from play import blackjack as bj
from play.landlord import Landlord
from play.seen import seen
from play.table import Table
from test_blackjack import Rigged, h
from test_landlord import cards
from test_play_director import Timers


def dealt(user="3456789", hers="TTTTJJ2", third="KKKAAAx", landlord=0):
    game = Landlord(random.Random(1), "easy")
    game.hands = [cards(user), cards(hers)[::-1], cards(third)]
    game.phase, game.kitty, game.landlord, game.bidder, game.turn = "trick", cards("4QX"), landlord, landlord, 0
    return game


def told(game):
    return seen(game, None)


class DouDizhuTest(unittest.TestCase):
    def test_she_knows_her_own_hand_and_only_how_many_cards_the_others_hold(self):
        text = told(dealt())
        self.assertIn("Your own hand: 2, 2 x J, 4 x 10.", text)
        self.assertIn("Cards left: the user 7, you 7, the third player 7.", text)
        for hidden in ("3 x K", "3 x A", "small joker", "9", "8"):
            self.assertNotIn(hidden, text)

    def test_her_hand_and_the_third_players_are_open_once_the_round_is_over_and_not_a_step_before(self):
        game = dealt(user="3")
        self.assertNotIn("no secret any more", told(game))
        game.step("play", game.hands[0])
        self.assertIn("The round is over: the landlord won. Left in hand, no secret any more: you 2, 2 x J, 4 x 10; the third player 3 x K",
                      told(game))
        self.assertNotIn("is your secret", told(game))

    def test_the_users_hand_is_not_told_after_the_round_either(self):
        game = dealt(user="35789", third="6", landlord=2)
        game.turn = 2
        game.step("play", game.hands[2])
        self.assertIn("no secret any more: you 2, 2 x J, 4 x 10. ", told(game))
        self.assertIn("The user has 5 left, which you do not see.", told(game))
        for hidden in ("3", "8", "9"):
            self.assertNotIn(hidden, told(game).split("Left in hand")[1])

    def test_a_play_she_let_pass_though_she_could_beat_it_is_known_to_her_until_the_next_one(self):
        for hers, could in (("TTTTJJ2", True), ("33445", False)):
            with self.subTest(hers=hers):
                game = dealt(user="569", hers=hers, third="33")
                game.step("play", [game.hands[0][2]])
                self.assertNotIn("could have beaten", told(game))
                game.step("pass")
                game.step("pass")
                self.assertEqual("could have beaten" in told(game), could)
                game.step("play", [game.hands[0][0]])
                self.assertNotIn("could have beaten", told(game))

    def test_only_against_the_third_player_as_landlord_is_the_user_on_her_side(self):
        self.assertEqual(["on one side" in told(dealt(landlord=seat)) for seat in range(3)], [False, False, True])


class TwentyOneTest(unittest.TestCase):
    def test_she_knows_the_open_hands_and_no_card_still_in_a_deck(self):
        table = Table(random.Random(7), timer=Timers())
        table.start(lambda rng: bj.Game(Rigged([10, 5], [2, 13])))
        table._reveal = False
        text, sides = table.told(), table.view()["game"]["sides"]
        self.assertIn(f"hand {sides['user']['hand'][0]['suit']} 10, 10 points", text)
        self.assertEqual(sum(text.count(suit) for suit in bj.SUITS), sum(len(side["hand"]) for side in sides.values()))

    def told(self, change=lambda game: None, user=(10, 5), her=(2, 13), extras=0):
        """What she is told of a game after change(game)."""
        table = Table(random.Random(7), timer=Timers())
        table.start(lambda rng: bj.Game(Rigged(user, her), extras))
        table._reveal = False
        change(table.game)
        return table.told()

    def test_while_the_decks_are_shown_no_card_that_comes_next_is_told(self):
        table = Table(random.Random(7), timer=Timers())
        table.start(lambda rng: bj.Game(Rigged([10, 5], [2, 13])))
        text = table.told()
        self.assertIn("the decks are being shown", text)
        self.assertEqual([suit for suit in bj.SUITS if suit in text], [])
        self.assertNotIn("bust over", text)

    def test_what_the_user_is_to_do_is_what_the_table_lets_them_do(self):
        def full(game):
            game._seats[bj.USER].deck = []

        def asked(game):
            game._seats[bj.USER].pending = {"kind": "rewind", "card": game._seats[bj.USER].hand[0]}

        def stood(game):
            game._seats[bj.USER].stood = True
        self.assertIn("the user is to draw or to stand", self.told())
        self.assertIn("the user is to stand, as they can draw no more", self.told(full))
        self.assertIn("the user is to keep or give back the card just drawn", self.told(asked))
        text = self.told(stood)
        self.assertNotIn("the user is to", text)
        self.assertIn("the user has nothing left to decide in it while the others go on", text)

    def test_the_shop_is_told_by_who_still_shops(self):
        def shop(game):
            game.phase = "shop"
            for name, seat in game._seats.items():
                seat.visit = bj.Visit(game._rng, False, [])
                seat.visit.ready = name == bj.USER
            game._plan = [{"after_s": 1.0}]

        def picking(game):
            shop(game)
            game._seats[bj.USER].visit.ready = False
            game._seats[bj.USER].pending = {"kind": "suit", "relic": "R1", "counts": {}, "last": None}

        def out(game):
            shop(game)
            game._seats["guest1"].hp = 0
        self.assertIn("the user is done, you are still shopping", self.told(shop))
        self.assertIn("the user is to name a suit for a blessing", self.told(picking))
        self.assertIn("the player at the user's left is out of the game", self.told(out, extras=1))

    def test_a_hand_goes_bust_by_its_own_points_and_the_extra_ones_are_told_apart(self):
        def extra(game):
            game._seats[bj.USER].extra = 12
        text = self.told(extra)
        self.assertIn("10 points, bust over 21, 12 extra points once the round is settled", text)
        self.assertNotIn("22 points", text)

    def test_a_shared_first_place_is_not_a_round_that_nobody_won(self):
        def ends(user, her):
            def change(game):
                for name, ranks in ((bj.USER, user), (bj.CHARACTER, her)):
                    seat = game._seats[name]
                    seat.hand, seat.stood = h(*((rank, "spades") for rank in ranks)), True
                    seat.bust = seat.points > seat.cap
                game._settle()
            return self.told(change)
        self.assertIn("the user and you share the first place", ends([10, 9], [10, 9]))
        self.assertIn("everybody went bust", ends([10, 9, 5], [10, 9, 6]))
        self.assertIn("you won it", ends([10, 8], [10, 9]))

    def test_an_empty_table_tells_nothing(self):
        self.assertEqual(Table(random.Random(7), timer=Timers()).told(), "")


if __name__ == "__main__":
    unittest.main()
