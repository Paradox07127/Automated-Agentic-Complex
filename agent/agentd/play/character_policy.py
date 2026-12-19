"""Her choices at the table of twenty-one. The game's own AI players decide on its server and publish no rules; these
follow what their play shows (a stand once the next draw busts about half the time on the seat's own deck and its cap
after the draw, a draw while a relic still saves a bust) and, in the shop, the players' own advice (raise the cap first,
then build on one family of relics), quick as the game's AI players are.

view: the seat's snapshot side ("side"), its draw pile ("pile", cards), the relics already used this round ("used"),
"hand_cap", its shelf ("shop", as the snapshot's) and its choice waiting ("pending", as the snapshot's)."""
from play.relics import number_card
from play.shop import KINGDOM_CAP, PACKS, RELIC_SLOTS, SLOTLESS, SUITS

HIT, STAND = "hit", "stand"
STAND_BUST_P = 0.5
SAVERS = ("R96", "R55")  # relics that save one bust a round: she draws while one is unused and can save the draw
STEP_S = (0.8, 1.5)  # seconds before each shop step
READY_S = (2.0, 6.0)  # seconds from the shop's opening to her being ready
TIER_A = ("R35", "R32", "R99", "R96", "R91", "R92", "R31", "R36")  # cap and extra points first
FAMILIES = {"seven": ("R51", "R52", "R53", "R54", "R55", "R56"),
            "portrait": ("R41", "R42", "R43", "R44", "R45", "R46", "R47"),
            "suit": ("R71", "R72", "R73", "R74", "R75", "R76", "R77"),
            "color": ("R81", "R82", "R83", "R84", "R85", "R86", "R87"),
            "deck": ("R61", "R62", "R63", "R64", "R65", "R66"),
            "hand": ("R23", "R25", "R24", "R27", "R21", "R26")}  # the game's genres, each by her liking
FAMILY_FROM = 2  # relics of one family she owns before she prefers it
TIER_B = ("R25", "R23")
TIER_C = ("R93", "R94", "R98", "R81")
NEVER = ("R22", "R34")  # in two seats they help the other side
CHANGE_GOLD = 4  # gold she needs before a card change
CHANGE_PICKS = ("rewind", "colorful")  # the enhancements she gives with a card change
SUIT_FAMILIES = ("suit", "color")  # the families a colorful card counts in: hers give colorful first
PACK_GAP = 7  # the gap to the cap at which she judges a pack card: the gap the game's AI players stood at


def points(card):
    """A card's points in a bust chance: an ace 1, J/Q/K 10."""
    return min(card["rank"], 10)


def drawn(card, side):
    """(points, cap raise) the card brings side when drawn: R32 adds 10 to a number card, R36 raises the cap by 4 at a
    number card of 8 or more, a kingdom card by KINGDOM_CAP."""
    number, owned = number_card(card), side["relics"]
    return (points(card) + 10 * (number and "R32" in owned),
            4 * (number and card["rank"] >= 8 and "R36" in owned) + KINGDOM_CAP * (card["enh"] == "kingdom"))


def bust_p(now, cap_after, pile, side):
    """The chance that the next draw from pile takes now points over cap_after, as drawn() counts each card for side."""
    if not pile:
        return 1.0
    return sum(now + gain > cap_after + raised for gain, raised in (drawn(card, side) for card in pile)) / len(pile)


def next_cap(cap, owned):
    """Her cap once she has drawn: R35 lowers it and R22 raises it at each of her draws."""
    return cap - 5 * ("R35" in owned) + 2 * ("R22" in owned)


def draw_or_stand(view):
    side = view["side"]
    if side["points"] >= side["score_cap"] or len(side["hand"]) >= view["hand_cap"] or not view["pile"]:
        return STAND
    unused = [relic for relic in SAVERS if relic in side["relics"] and relic not in view["used"]]
    # R55 saves only a bust at 24 or less
    if "R96" in unused or "R55" in unused and any(side["points"] + drawn(c, side)[0] <= 24 for c in view["pile"]):
        return HIT
    risk = bust_p(side["points"], next_cap(side["score_cap"], side["relics"]), view["pile"], side)
    return STAND if risk >= STAND_BUST_P else HIT


def family(owned):
    """The family of relics she builds on: the one she owns most of, at least FAMILY_FROM; else None."""
    counts = {name: sum(relic in members for relic in owned) for name, members in FAMILIES.items()}
    best = max(counts, key=counts.get)
    return best if counts[best] >= FAMILY_FROM else None


def rank(relic, owned):
    """(tier, place) of a relic she would buy, lower first; None for one she never buys."""
    if relic in NEVER or relic == "R95" and "R46" not in owned:
        return None
    if relic in TIER_A:
        return 0, TIER_A.index(relic)
    mine = family(owned)
    if mine is not None and relic in FAMILIES[mine]:
        return 1, FAMILIES[mine].index(relic)
    if relic in TIER_B:
        return 1, max(len(members) for members in FAMILIES.values()) + TIER_B.index(relic)
    if relic in TIER_C:
        return 2, TIER_C.index(relic)
    return 3, 0


def _suit(deck):
    return max(SUITS, key=lambda suit: sum(card["suit"] == suit for card in deck))


def _packs_for(mine, deck):
    """The packs her family wants: a pack of its cards, any pack for the family of a big deck."""
    return {"portrait": ("FaceCardPack",), "seven": ("SmallCardPack",), "hand": ("SmallCardPack",),
            "suit": (f"{_suit(deck).capitalize()}CardPack",), "color": ("EnhancedCardPack",),
            "deck": tuple(PACKS)}.get(mine, ())


def shop_steps(view, rng):
    """Her steps on this shelf, each {"action", "slot"?, "after_s"}: relics by rank while gold allows, a free refresh
    when the shelf has nothing of tier A or B (then she plans again), a pack of her family, an enhancement change when
    gold is left; then finish."""
    side, shop = view["side"], view["shop"]
    gold, owned, slots = side["gold"], list(side["relics"]), shop["slots"]
    discount = any(slot["kind"] == "relic" and slot["price"] < slot["full_price"] for slot in slots)
    left = [k for k, slot in enumerate(slots) if not slot["sold"]]
    steps = []
    while True:
        offers = []
        for k in left:
            relic = slots[k]["id"]
            price = slots[k]["price"] if discount else slots[k]["full_price"]
            fits = relic in SLOTLESS or sum(r not in SLOTLESS for r in owned) < RELIC_SLOTS
            if slots[k]["kind"] == "relic" and rank(relic, owned) is not None and price <= gold and fits:
                offers.append((rank(relic, owned), k, price))
        if not offers:
            break
        _, k, price = min(offers)
        steps.append({"action": "buy", "slot": k})
        gold, discount = gold - price, False
        owned.append(slots[k]["id"])
        left.remove(k)
    good = [k for k in left if slots[k]["kind"] == "relic" and (rank(slots[k]["id"], owned) or (9,))[0] <= 1]
    if shop["refresh_cost"] == 0 and not good:
        steps.append({"action": "refresh"})
        return _timed(steps, rng)
    packs = _packs_for(family(owned), side["deck"])
    for k in left:
        if slots[k]["kind"] == "pack" and slots[k]["id"] in packs and gold >= slots[k]["price"]:
            steps.append({"action": "buy", "slot": k})
            gold -= slots[k]["price"]
            break
    for k in left:
        if slots[k]["id"] == "EnhanceCardChange" and gold >= CHANGE_GOLD:
            steps.append({"action": "buy", "slot": k})
            break
    steps.append({"action": "finish"})
    return _timed(steps, rng)


def _timed(steps, rng):
    timed = [dict(step, after_s=round(rng.uniform(*STEP_S), 3)) for step in steps]
    if timed[-1]["action"] == "finish":
        before = sum(step["after_s"] for step in timed[:-1])
        timed[-1]["after_s"] = round(max(timed[-1]["after_s"], rng.uniform(*READY_S) - before), 3)
    return timed


def answer(view, pending):
    """Her answer to the choice waiting, in the shape POST /play/blackjack/shop's pick takes."""
    side, kind = view["side"], pending["kind"]
    if kind == "peek":
        brought = [drawn(card, side) for card in pending["offer"]]
        fit = [k for k, (gain, raised) in enumerate(brought) if side["points"] + gain <= side["score_cap"] + raised]
        if fit:
            return max(fit, key=lambda k: brought[k][0])
        return min(range(len(brought)), key=lambda k: brought[k][0])
    if kind == "rewind":
        return "discard" if side["points"] > side["score_cap"] else "keep"
    if kind == "suit":
        return max(SUITS, key=lambda suit: pending["counts"].get(suit, 0))
    if kind == "pack":
        return _pack_pick(view, pending["offer"])
    if kind == "change":
        plain = [k for k in pending["cards"] if side["deck"][k]["enh"] is None]
        picks = CHANGE_PICKS[::-1] if family(side["relics"]) in SUIT_FAMILIES else CHANGE_PICKS
        for enh in picks:
            if {"type": "enh", "value": enh} in pending["options"] and plain:
                return {"card": max(plain, key=lambda k: points(side["deck"][k])),
                        "option": pending["options"].index({"type": "enh", "value": enh})}
        return None
    return None


def _pack_pick(view, offer):
    """The offered card of her family; else the one that lowers her bust chance at PACK_GAP most; else none."""
    side = view["side"]
    mine = family(side["relics"])
    fits = {"portrait": lambda card: card["rank"] >= 11, "seven": lambda card: card["rank"] in (6, 7),
            "suit": lambda card: card["suit"] == _suit(side["deck"]), "color": lambda card: card["enh"] == "colorful",
            "hand": lambda card: card["rank"] <= 4, "deck": lambda card: True}.get(mine)
    for k, card in enumerate(offer):
        if fits is not None and fits(card):
            return k
    cap = side["base_cap"]
    now = bust_p(cap - PACK_GAP, cap, side["deck"], side)
    after = [(bust_p(cap - PACK_GAP, cap, side["deck"] + [card], side), points(card), k) for k, card in enumerate(offer)]
    risk, _, k = min(after)
    return k if risk < now else None
