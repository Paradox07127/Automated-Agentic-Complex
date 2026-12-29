from play.relics import number_card
from play.shop import FIRST_RELIC_PRICE, HIT, KINGDOM_CAP, RELIC_PRICE, RELIC_SLOTS, STAND, SUITS, card_points, full, slots_used

STAND_BUST_P = 0.5
SAVERS = ("R96", "R55")
STEP_S = (0.8, 1.5)  # seconds before each shop step
READY_S = (2.0, 6.0)  # seconds from the shop's opening to her being ready
# The relics she buys, best first, by what each adds to the games won between two seats that play by these rules. The
# others lose games: each takes one of the few slots.
WANTED = ("R99", "R31", "R96", "R36", "R25", "R91", "R65", "R37", "R76", "R23", "R81", "R82")
POOR = ("R22", "R34", "R95", "R99")  # an easy computer buys any other
R99_FROM = 2  # relic slots used before she takes R99, which ends her income
CHANGE_GOLD = 4
CHANGE_PICKS = ("kingdom", "rewind")
PACK_GAP = 7  # the gap to the cap at which she judges a pack card: the gap the game's AI players stood at


def drawn(card, side):
    """R32 adds 10 to a number card; R36 raises the cap by 4 at 8 or more, a kingdom card by KINGDOM_CAP."""
    number, owned = number_card(card), side["relics"]
    return (card_points(card["rank"]) + 10 * (number and "R32" in owned),
            4 * (number and card["rank"] >= 8 and "R36" in owned) + KINGDOM_CAP * (card["enh"] == "kingdom"))


def bust_p(now, cap_after, pile, side):
    if not pile:
        return 1.0
    tens, raises, room, busts = "R32" in side["relics"], "R36" in side["relics"], cap_after - now, 0
    for card in pile:  # drawn, spelt out: the look-ahead spends most of its time here
        rank = card["rank"]
        over = (rank if rank < 10 else 10) - room - KINGDOM_CAP * (card["enh"] == "kingdom")
        if 2 <= rank <= 10:
            over += 10 * tens - 4 * (raises and rank >= 8)
        busts += over > 0
    return busts / len(pile)


def next_cap(cap, owned):
    return cap - 5 * ("R35" in owned) + 2 * ("R22" in owned)


def draw_or_stand(view):
    side = view["side"]
    if side["points"] >= side["score_cap"] or len(side["hand"]) >= view["hand_cap"] or not view["pile"]:
        return STAND
    score, top = view["score"], view["top"]
    if score > top and not view["playing"]:
        return STAND
    unused = [relic for relic in SAVERS if relic in side["relics"] and relic not in view["used"]]
    # R55 saves only a bust at 24 or less
    if "R96" in unused or "R55" in unused and any(view["minimum"] + drawn(c, side)[0] <= 24 for c in view["pile"]):
        return HIT
    # Below top a bust costs no more than to stand, so R37's 2 more on the cap count: it raises that after the bust.
    raised = 2 * (score < top and "R37" in side["relics"] and "R37" not in view["used"])
    risk = bust_p(view["minimum"], next_cap(side["score_cap"], side["relics"]) + raised, view["pile"], side)
    return STAND if risk >= (1 if score < top else STAND_BUST_P) else HIT  # to stand below top loses the round


def wants(relic, owned):
    return relic in WANTED and (relic != "R99" or slots_used(owned) >= R99_FROM)


def shop_steps(view, rng):
    return timed(shop_plan(view), rng)


def easy_plan(view):
    """One relic a visit: the first she wants, else the first that is not a poor one."""
    side, owned = view["side"], view["side"]["relics"]
    offers = [(not wants(slot["id"], owned), k) for k, slot in enumerate(view["shop"]["slots"])
              if slot["kind"] == "relic" and not slot["sold"] and slot["price"] <= side["gold"] and not slot["full"]
              and slot["id"] not in POOR]
    return [{"action": "buy", "slot": k} for _, k in sorted(offers)[:1]] + [{"action": "finish"}]


def shop_plan(view):
    if not view["careful"]:
        return easy_plan(view)
    side, shop = view["side"], view["shop"]
    gold, owned, slots = side["gold"], list(side["relics"]), shop["slots"]
    discount = any(slot["kind"] == "relic" and slot["price"] < slot["full_price"] for slot in slots)
    left = [k for k, slot in enumerate(slots) if not slot["sold"]]
    steps = []
    while True:
        offers = []
        for k in left:
            if slots[k]["kind"] != "relic" or full(owned, slots[k]["id"]):
                continue
            price = slots[k]["price" if discount else "full_price"]
            if wants(slots[k]["id"], owned) and price <= gold:
                offers.append((WANTED.index(slots[k]["id"]), k, price))
        if not offers:
            break
        _, k, price = min(offers)
        steps.append({"action": "buy", "slot": k})
        gold, discount = gold - price, False
        owned.append(slots[k]["id"])
        left.remove(k)
    wanted = any(slots[k]["kind"] == "relic" and wants(slots[k]["id"], owned) for k in left)
    cost, next_price = shop["refresh_cost"], FIRST_RELIC_PRICE if discount else RELIC_PRICE
    if not wanted and slots_used(owned) < RELIC_SLOTS and (cost == 0 or gold - cost >= next_price):
        steps.append({"action": "refresh"})
        return steps
    for k in left:
        # _pack_pick takes no plain face card.
        if slots[k]["kind"] == "pack" and slots[k]["id"] != "FaceCardPack" and gold >= slots[k]["price"]:
            steps.append({"action": "buy", "slot": k})
            gold -= slots[k]["price"]
            break
    for k in left:
        if slots[k]["id"] == "EnhanceCardChange" and gold >= CHANGE_GOLD:
            steps.append({"action": "buy", "slot": k})
            break
    steps.append({"action": "finish"})
    return steps


def timed(steps, rng):
    timed = [dict(step, after_s=round(rng.uniform(*STEP_S), 3)) for step in steps]
    if timed[-1]["action"] == "finish":
        before = sum(step["after_s"] for step in timed[:-1])
        timed[-1]["after_s"] = round(max(timed[-1]["after_s"], rng.uniform(*READY_S) - before), 3)
    return timed


def answer(view, pending):
    side, kind = view["side"], pending["kind"]
    if kind == "peek":
        brought = [drawn(card, side) for card in pending["offer"]]
        cap = next_cap(side["score_cap"], side["relics"])
        fit = [k for k, (gain, raised) in enumerate(brought) if view["minimum"] + gain <= cap + raised]
        if fit:
            def score(k):
                gain, raised = brought[k]
                low = view["minimum"] + gain
                aces = sum(c["rank"] == 1 for c in side["open"]) + (pending["offer"][k]["rank"] == 1)
                return low + 10 * min(aces, (cap + raised - low) // 10)
            return max(fit, key=score)
        return min(range(len(brought)), key=lambda k: (pending["offer"][k]["enh"] != "rewind", brought[k][0]))
    if kind == "rewind":
        return "discard" if side["points"] > side["score_cap"] else "keep"
    if kind == "suit":
        return max(SUITS, key=pending["counts"].get)
    if kind == "pack":
        return _pack_pick(view, pending["offer"])
    plain = [k for k in pending["cards"] if side["deck"][k]["enh"] is None]
    for enh in CHANGE_PICKS:
        if {"type": "enh", "value": enh} in pending["options"] and plain:
            return {"card": max(plain, key=lambda k: card_points(side["deck"][k]["rank"])),
                    "option": pending["options"].index({"type": "enh", "value": enh})}
    return None


def _pack_pick(view, offer):
    """The offered card that lowers her bust chance at PACK_GAP most; none when every one raises it."""
    side = view["side"]
    cap = side["base_cap"]
    now = bust_p(cap - PACK_GAP, cap, side["deck"], side)
    after = [(bust_p(cap - PACK_GAP, cap, side["deck"] + [card], side), card_points(card["rank"]), k)
             for k, card in enumerate(offer)]
    risk, _, k = min(after)
    return k if risk < now else None
