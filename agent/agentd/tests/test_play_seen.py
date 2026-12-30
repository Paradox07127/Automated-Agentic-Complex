"""What her model is told of the game she sits at: enough to talk about it, and nothing she could not see from her seat."""
import random
import unittest

import support  # noqa: F401
from play import blackjack as bj
from play.landlord import Landlord
from play.seen import seen
from play.table import Table
from test_blackjack import Rigged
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

    def test_every_hand_is_open_once_the_round_is_over_and_not_a_step_before(self):
        game = dealt(user="3")
        self.assertNotIn("no secret any more", told(game))
        game.step("play", game.hands[0])
        self.assertIn("The round is over: the landlord won. Left in hand, no secret any more: you 2, 2 x J, 4 x 10; the third player 3 x K",
                      told(game))
        self.assertNotIn("is your secret", told(game))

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

    def test_an_empty_table_tells_nothing(self):
        self.assertEqual(Table(random.Random(7), timer=Timers()).told(), "")


if __name__ == "__main__":
    unittest.main()
