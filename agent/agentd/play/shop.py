"""The shop between two rounds of twenty-one, by the game's ids. A shelf's relic slots are typed as the game's goods
table types them: a recommended slot rolls one of the genre pools (CardGameShopGoodsTable's SmallCardRelic …
ColorRelic, a relic's genre being its id's decade), a common slot the general and special relics (R9x), a random slot
any relic. The game publishes neither its weights and odds nor its later refresh costs; ours: GENRE_WEIGHT, every good
equally likely, DISCOUNT_P, a shelf never offers a relic its seat owns or shows twice, refreshes cost 0, 1, 2 … in a
visit (the game was seen at 0 then 1), and locks end with the visit."""
import itertools

SHOP_S = 90  # the shop's time; then everyone still shopping is done
HIT, STAND = "hit", "stand"
HAND_CAP = 15
SUITS = ("spades", "hearts", "diamonds", "clubs")
ENHANCES = ("colorful", "gold", "rewind", "kingdom")
KINGDOM_CAP = 3  # a drawn kingdom card raises this round's cap by this much
RELIC_SLOTS = 4  # relics a seat may own besides the slotless ones
SLOTLESS = frozenset({"R95", "R96", "R98", "R99"})  # the extra relics, which take no relic slot
RELIC_PRICE, FIRST_RELIC_PRICE = 6, 3  # a visit's first relic bought costs FIRST_RELIC_PRICE
PRICES = {"pack": 1, "change": 2}
RELIC_SLOT_TYPES = ("recommended", "common", "random")  # the shelf's relic slots, in order
SHELF_RELICS = len(RELIC_SLOT_TYPES)
GENRE_POOLS = {2: "SmallCardRelic", 3: "BigCardRelic", 4: "FaceCardRelic", 5: "SevenRelic", 6: "ManyCardRelic",
               7: "FlushRelic", 8: "ColorRelic", 9: "GeneralRelic"}  # by a relic's id decade
SPECIAL_POOL = "SpecialRelic"  # the slotless relics
COMMON_POOLS = ("GeneralRelic", SPECIAL_POOL)
GENRE_WEIGHT = 3  # a recommended slot's weight of a genre: 1, plus this for each relic of it its seat owns
DISCOUNT_P, DISCOUNT = 0.2, 1  # a good's chance of the game's "Normal" discount, and its gold off
GOODS = ("pack", "change", "pack", "change", "pack")  # the goods slots after the first round, two or (relics full) five
PACKS = {
    "SmallCardPack": [(rank, suit) for suit in SUITS for rank in range(2, 7)],
    "LargeCardPack": [(rank, suit) for suit in SUITS for rank in range(7, 11)],
    "FaceCardPack": [(rank, suit) for suit in SUITS for rank in range(11, 14)],
    "EnhancedCardPack": [(rank, suit) for suit in SUITS for rank in range(1, 14)],  # each shown card with an enhancement
    **{f"{suit.capitalize()}CardPack": [(rank, suit) for rank in range(1, 14)] for suit in SUITS},
}
PACK_CARDS = 3
_ENH_IDS = {"colorful": "Colorful", "gold": "Mining", "rewind": "TransBack", "kingdom": "Royal"}
OPTIONS = {  # a card change's option: (what it changes, to what)
    **{f"EnhanceChange_{_ENH_IDS[enh]}": ("enh", enh) for enh in ENHANCES},
    **{f"SuitChange_{suit.capitalize()}": ("suit", suit) for suit in SUITS},
    **{f"FreeChange_{_ENH_IDS[enh]}": ("enh", enh) for enh in ENHANCES},
    **{f"FreeChange_{suit.capitalize()}": ("suit", suit) for suit in SUITS},
    "FreeChange_Ace": ("rank", 1), "FreeChange_Rank7": ("rank", 7), "FreeChange_Delete": ("delete", None),
}
CHANGES = {name: [option for option in OPTIONS if option.startswith(prefix)]
           for name, prefix in (("EnhanceCardChange", "EnhanceChange_"), ("SuitCardChange", "SuitChange_"),
                                ("FreeCardChange", "FreeChange_"))}
CHANGE_CARDS = 7  # deck cards a change shows
FREE_OPTIONS = 4  # options of FreeCardChange, drawn from all of its own
GOODS_IDS = {"pack": tuple(PACKS), "change": tuple(CHANGES)}
_UIDS = itertools.count()  # each card made gets the next


def card_points(rank):
    """Ace 1 (hand_points counts it 11 where that is better), number cards their rank, J/Q/K 10."""
    return min(rank, 10)


def card(rank, suit, enh=None, temp=False):
    """A card of a seat's deck; temp: it leaves at the round's end; uid: no other card has it, and a card made later
    has a larger one."""
    return {"rank": rank, "suit": suit, "enh": enh, "temp": temp, "uid": next(_UIDS)}


def shown(c):
    """The card as the snapshot shows it."""
    return {"rank": c["rank"], "suit": c["suit"], "face_up": True, "enh": c["enh"], "temp": c["temp"], "uid": c["uid"]}


def slots_used(owned):
    return sum(relic not in SLOTLESS for relic in owned)


def full(owned, relic):
    return relic not in SLOTLESS and slots_used(owned) >= RELIC_SLOTS


def relic_pool(relic):
    """The goods table's relic pool the relic is in."""
    return SPECIAL_POOL if relic in SLOTLESS else GENRE_POOLS[int(relic[1])]


class Visit:
    """One seat's shelf in one shop: slots of {kind, slot_type, id, pool, discount, locked, sold}; id None: no relic
    left. The first shop offers relics only, a seat with every relic slot used goods only. pool: the relics a shelf may
    offer."""

    def __init__(self, rng, first, owned, pool):
        self.pool = pool
        if first:
            self.kinds = ["relic"] * SHELF_RELICS
        elif slots_used(owned) >= RELIC_SLOTS:
            self.kinds = list(GOODS)
        else:
            self.kinds = ["relic"] * SHELF_RELICS + list(GOODS[:2])
        self.slots = [{"locked": False}] * len(self.kinds)
        self.refreshes = 0
        self.relic_bought = False
        self.ready = False
        self.roll(rng, owned)

    def roll(self, rng, owned):
        """Every slot but the locked ones again; a relic is one its seat does not own and the shelf does not show."""
        shown = {slot["id"] for slot in self.slots if slot["locked"]}
        pool = [relic for relic in self.pool if relic not in owned and relic not in shown]
        for k, kind in enumerate(self.kinds):
            if self.slots[k]["locked"]:
                continue
            slot_type, relics, discount = kind, None, 0
            if kind == "relic":
                slot_type = RELIC_SLOT_TYPES[k]
                ident = self._relic(rng, slot_type, pool, owned)
                if ident is not None:
                    pool.remove(ident)
                    relics = relic_pool(ident)
            else:
                ident = rng.choice(GOODS_IDS[kind])
                if rng.random() < DISCOUNT_P:
                    discount = DISCOUNT
            self.slots[k] = {"kind": kind, "slot_type": slot_type, "id": ident, "pool": relics, "discount": discount,
                             "locked": False, "sold": ident is None}

    @staticmethod
    def _relic(rng, slot_type, pool, owned):
        """The relic a slot of slot_type rolls from pool; any of pool when its own pools have none; None when pool is
        empty."""
        if slot_type == "recommended":
            genres = {name: 1 + GENRE_WEIGHT * sum(relic_pool(relic) == name for relic in owned)
                      for name in GENRE_POOLS.values() if name not in COMMON_POOLS
                      and any(relic_pool(relic) == name for relic in pool)}
            if genres:
                genre, = rng.choices(list(genres), genres.values())
                pool = [relic for relic in pool if relic_pool(relic) == genre]
        elif slot_type == "common":
            pool = [relic for relic in pool if relic_pool(relic) in COMMON_POOLS] or pool
        return rng.choice(pool) if pool else None

    def full_price(self, k):
        kind = self.slots[k]["kind"]
        return RELIC_PRICE if kind == "relic" else PRICES[kind]

    def price(self, k):
        if self.slots[k]["kind"] == "relic" and not self.relic_bought:
            return FIRST_RELIC_PRICE
        return self.full_price(k) - self.slots[k]["discount"]

    def view(self, owned):
        return {"slots": [dict(slot, price=self.price(k), full_price=self.full_price(k),
                               full=slot["kind"] == "relic" and slot["id"] is not None and full(owned, slot["id"]))
                          for k, slot in enumerate(self.slots)],
                "refresh_cost": self.refreshes}


def pack_offer(rng, pack):
    """The PACK_CARDS different cards the pack shows."""
    picks = rng.sample(PACKS[pack], PACK_CARDS)
    return [card(rank, suit, rng.choice(ENHANCES) if pack == "EnhancedCardPack" else None) for rank, suit in picks]


def change_offer(rng, change, deck_size):
    """(deck indexes of the cards shown, the options) of a card change on a deck of deck_size cards."""
    cards = sorted(rng.sample(range(deck_size), min(CHANGE_CARDS, deck_size)))
    options = CHANGES[change]
    if change == "FreeCardChange":
        options = [options[k] for k in sorted(rng.sample(range(len(options)), FREE_OPTIONS))]
    return cards, list(options)


def option_view(option):
    what, to = OPTIONS[option]
    return {"type": what, "value": to}


def changed(old, option):
    """The card after the option, None when it deletes it; the same card when it changes nothing."""
    what, to = OPTIONS[option]
    return None if what == "delete" else {**old, what: to}
