"""Her choices at the table: draw or stand as the game's AI players were seen to (each case below is one observed decision,
its video and time), her shopping by the players' advice, quick as the game's AI players are, and her answers to the
choices the game asks."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from play import character_policy as policy  # noqa: E402
from play.shop import card  # noqa: E402

HIT, STAND = policy.HIT, policy.STAND


def pile(*ranks):
    return [card(rank, "clubs") for rank in ranks]


def view(points, cap, ranks, owned=(), used=(), hand=2, base_cap=21, gold=0, deck=None, slots=(), refresh_cost=0):
    shown = [card(2, "spades")] * hand
    side = {"points": points, "score_cap": cap, "base_cap": base_cap, "hand": shown, "relics": list(owned),
            "gold": gold, "deck": deck if deck is not None else pile(*ranks)}
    return {"side": side, "pile": pile(*ranks), "used": list(used), "hand_cap": 15,
            "shop": {"slots": list(slots), "refresh_cost": refresh_cost}, "pending": None}


def slot(kind, ident, price, full_price=None, sold=False):
    return {"kind": kind, "id": ident, "price": price, "full_price": full_price or price, "locked": False, "sold": sold}


HIGH = (10, 13, 9, 8, 3, 2)  # a pile where four cards in six take a gap of 7 over


class ObservedDecisionTest(unittest.TestCase):
    """The rows of the research's decision table. The videos show points and cap, not the seat's own deck: each pile
    here is one that fits the choice seen."""

    def test_BV1fNmQz2ECy_0m02_25_of_32_stands(self):
        self.assertEqual(policy.draw_or_stand(view(25, 32, (10, 13, 9, 8, 12, 3, 2, 5))), STAND)

    def test_BV1gBmUztE9p_6m50_with_R35_draws_at_10_65_15_60_25_55_28_55(self):
        for points, cap in ((10, 65), (15, 60), (25, 55), (28, 55)):
            self.assertEqual(policy.draw_or_stand(view(points, cap, HIGH, owned=("R35",))), HIT, (points, cap))

    def test_BV1gBmUztE9p_7m20_with_R35_stands_at_38_50_against_the_next_cap_45(self):
        self.assertEqual(policy.draw_or_stand(view(38, 50, HIGH, owned=("R35",))), STAND)
        self.assertEqual(policy.draw_or_stand(view(38, 50, HIGH)), HIT)  # without R35 the gap is 12

    def test_BV1gBmUztE9p_7m45_round_9_draws_at_30_55_and_stands_at_42_50(self):
        self.assertEqual(policy.draw_or_stand(view(30, 55, HIGH, owned=("R35",))), HIT)
        self.assertEqual(policy.draw_or_stand(view(42, 50, HIGH, owned=("R35",))), STAND)

    def test_BV17WmZzfEVR_0m04_with_R96_unused_draws_at_8_25_11_25_and_21_27(self):
        for points, cap in ((8, 25), (11, 25), (21, 27)):
            self.assertEqual(policy.draw_or_stand(view(points, cap, HIGH, owned=("R96",))), HIT, (points, cap))
        self.assertEqual(policy.draw_or_stand(view(21, 27, HIGH, owned=("R96",), used=("R96",))), STAND)

    def test_BV17WmZzfEVR_0m48_with_R96_used_draws_at_3_and_draws_at_13_29_the_stand_seen_there_is_not_followed(self):
        self.assertEqual(policy.draw_or_stand(view(3, 29, HIGH, owned=("R96",), used=("R96",))), HIT)
        # The seat stood at 13/29 with no bust risk; the research found no rule for it.
        self.assertEqual(policy.draw_or_stand(view(13, 29, HIGH, owned=("R96",), used=("R96",))), HIT)


class DrawRuleTest(unittest.TestCase):
    def test_the_bust_chance_counts_an_ace_1_and_faces_10(self):
        self.assertEqual(policy.bust_p(20, 21, pile(1, 1, 13, 2), view(0, 21, ())["side"]), 0.5)
        self.assertEqual(policy.bust_p(5, 21, [], view(0, 21, ())["side"]), 1.0)

    def test_she_stands_at_half_or_more(self):
        self.assertEqual(policy.draw_or_stand(view(16, 21, (10, 10, 2, 3))), STAND)
        self.assertEqual(policy.draw_or_stand(view(16, 21, (10, 2, 3, 4))), HIT)

    def test_her_cap_a_full_hand_or_an_empty_pile_stand_even_with_a_save_left(self):
        for v in (view(21, 21, (1,), owned=("R96",)), view(5, 30, (1,), owned=("R96",), hand=15),
                  view(5, 30, (), owned=("R96",))):
            self.assertEqual(policy.draw_or_stand(v), STAND)

    def test_R55_unused_draws_only_where_a_card_left_keeps_her_at_24_or_less_and_R22_raises_the_next_cap(self):
        self.assertEqual(policy.draw_or_stand(view(19, 21, (10, 10), owned=("R55",))), STAND)
        self.assertEqual(policy.draw_or_stand(view(14, 21, (6, 10, 10), owned=("R55",))), HIT)
        self.assertEqual(policy.next_cap(30, ("R22",)), 32)
        self.assertEqual(policy.next_cap(30, ("R35", "R22")), 27)


def steps(v, seed=0):
    return [(s["action"], s.get("slot")) for s in policy.shop_steps(v, random.Random(seed))]


class ShopTest(unittest.TestCase):
    def test_the_first_relic_at_3_by_tier_then_a_second_at_full_price_if_gold_allows(self):
        shelf = [slot("relic", "R93", 3, 6), slot("relic", "R92", 3, 6), slot("relic", "R35", 3, 6)]
        self.assertEqual(steps(view(0, 21, (), gold=9, slots=shelf, refresh_cost=1)), [("buy", 2), ("buy", 1), ("finish", None)])
        self.assertEqual(steps(view(0, 21, (), gold=8, slots=shelf)), [("buy", 2), ("finish", None)])
        self.assertEqual(steps(view(0, 21, (), gold=9, slots=shelf)), [("buy", 2), ("buy", 1), ("refresh", None)])

    def test_she_never_buys_the_relics_that_help_the_other_seat_nor_R95_without_R46(self):
        shelf = [slot("relic", "R22", 3, 6), slot("relic", "R34", 3, 6), slot("relic", "R95", 3, 6)]
        self.assertEqual(steps(view(0, 21, (), gold=20, slots=shelf, refresh_cost=1)), [("finish", None)])
        self.assertEqual(steps(view(0, 21, (), gold=20, slots=shelf, refresh_cost=1, owned=("R46",))),
                         [("buy", 2), ("finish", None)])

    def test_owning_two_of_a_family_puts_it_before_the_rest(self):
        shelf = [slot("relic", "R93", 3, 6), slot("relic", "R63", 3, 6)]
        self.assertEqual(steps(view(0, 21, (), gold=3, slots=shelf, refresh_cost=1)), [("buy", 0), ("finish", None)])
        self.assertEqual(steps(view(0, 21, (), gold=3, slots=shelf, refresh_cost=1, owned=("R61", "R65"))),
                         [("buy", 1), ("finish", None)])

    def test_a_refresh_only_while_free_and_with_no_tier_a_or_b_relic_on_the_shelf(self):
        weak = [slot("relic", "R93", 6), slot("relic", "R98", 6)]
        self.assertEqual(steps(view(0, 21, (), gold=2, slots=weak)), [("refresh", None)])
        self.assertEqual(steps(view(0, 21, (), gold=2, slots=weak, refresh_cost=1)), [("finish", None)])
        strong = [slot("relic", "R91", 6), slot("relic", "R98", 6)]
        self.assertEqual(steps(view(0, 21, (), gold=2, slots=strong)), [("finish", None)])

    def test_a_pack_only_of_her_family_and_a_change_only_with_4_gold(self):
        goods = [slot("pack", "FaceCardPack", 1), slot("pack", "SmallCardPack", 1), slot("change", "EnhanceCardChange", 2)]
        self.assertEqual(steps(view(0, 21, (), gold=3, slots=goods, refresh_cost=1)), [("finish", None)])
        self.assertEqual(steps(view(0, 21, (), gold=5, slots=goods, refresh_cost=1, owned=("R41", "R43"))),
                         [("buy", 0), ("buy", 2), ("finish", None)])
        self.assertEqual(steps(view(0, 21, (), gold=4, slots=goods[2:], refresh_cost=1)), [("buy", 0), ("finish", None)])
        free = [slot("change", "SuitCardChange", 2)]
        self.assertEqual(steps(view(0, 21, (), gold=9, slots=free, refresh_cost=1)), [("finish", None)])

    def test_each_step_takes_a_second_or_so_and_she_is_ready_within_two_to_six(self):
        shelf = [slot("relic", "R35", 3, 6), slot("relic", "R32", 3, 6)]
        for seed in range(30):
            timed = policy.shop_steps(view(0, 21, (), gold=9, slots=shelf, refresh_cost=1), random.Random(seed))
            self.assertTrue(all(0.8 <= s["after_s"] <= 1.5 for s in timed[:-1]))
            self.assertTrue(2.0 <= sum(s["after_s"] for s in timed) <= 6.0, timed)
            self.assertNotIn("lock", [s["action"] for s in timed])


class AnswerTest(unittest.TestCase):
    def test_a_peek_takes_the_highest_card_that_does_not_bust_else_the_lowest(self):
        v = view(15, 21, ())
        self.assertEqual(policy.answer(v, {"kind": "peek", "offer": pile(9, 5, 2)}), 1)
        self.assertEqual(policy.answer(v, {"kind": "peek", "offer": pile(9, 8, 10)}), 1)

    def test_a_peek_counts_the_points_and_cap_her_relics_add_to_a_card(self):
        offer = {"kind": "peek", "offer": pile(6, 13)}
        self.assertEqual(policy.answer(view(12, 21, (), owned=("R32",)), offer), 1)  # 6 + 10 is 28; K is 22
        self.assertEqual(policy.answer(view(12, 21, ()), offer), 0)
        self.assertEqual(policy.answer(view(12, 21, (), owned=("R36",)), {"kind": "peek", "offer": pile(6, 10)}), 1)

    def test_the_bust_chance_counts_what_her_relics_add_to_a_card(self):
        self.assertEqual(policy.bust_p(12, 21, pile(6, 13, 1), view(0, 21, (), owned=("R32",))["side"]), 2 / 3)
        self.assertEqual(policy.bust_p(12, 21, pile(10, 13), view(0, 21, (), owned=("R36",))["side"]), 0.5)

    def test_a_rewind_card_that_busts_her_is_discarded(self):
        self.assertEqual(policy.answer(view(24, 21, ()), {"kind": "rewind", "card": card(9, "clubs")}), "discard")
        self.assertEqual(policy.answer(view(18, 21, ()), {"kind": "rewind", "card": card(3, "clubs")}), "keep")

    def test_a_pack_card_of_her_family_else_one_that_lowers_her_bust_chance_else_none(self):
        deck = pile(10, 10, 9, 8, 5)
        face = {"kind": "pack", "offer": [card(4, "hearts"), card(12, "hearts"), card(9, "hearts")]}
        self.assertEqual(policy.answer(view(0, 21, (), deck=deck, owned=("R41", "R42")), face), 1)
        self.assertEqual(policy.answer(view(0, 21, (), deck=deck), face), 0)
        high = {"kind": "pack", "offer": [card(10, "hearts"), card(13, "hearts"), card(9, "hearts")]}
        self.assertIsNone(policy.answer(view(0, 21, (), deck=pile(2, 3)), high))

    def test_a_change_gives_rewind_to_her_highest_plain_card_and_a_suit_goes_to_her_most(self):
        deck = [card(10, "clubs", "gold"), card(9, "clubs"), card(3, "clubs")]
        pending = {"kind": "change", "change": "EnhanceCardChange", "cards": [0, 1, 2],
                   "options": [{"type": "enh", "value": "colorful"}, {"type": "enh", "value": "rewind"}]}
        self.assertEqual(policy.answer(view(0, 21, (), deck=deck), pending), {"card": 1, "option": 1})
        royal = dict(pending, options=[{"type": "enh", "value": "kingdom"}, {"type": "suit", "value": "hearts"}])
        self.assertIsNone(policy.answer(view(0, 21, (), deck=deck), royal))
        counts = {"spades": 1, "hearts": 4, "diamonds": 2, "clubs": 3}
        self.assertEqual(policy.answer(view(0, 21, ()), {"kind": "suit", "relic": "R72", "counts": counts, "last": None}),
                         "hearts")


if __name__ == '__main__':
    unittest.main()
