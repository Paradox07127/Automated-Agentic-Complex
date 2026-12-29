"""The game publishes neither its odds nor its later refresh costs: GENRE_WEIGHT, DISCOUNT_P and the costs are ours."""
import itertools

HIT, STAND = "hit", "stand"
HAND_CAP = 15
SUITS = ("spades", "hearts", "diamonds", "clubs")
_ENH_IDS = {"colorful": "Colorful", "gold": "Mining", "rewind": "TransBack", "kingdom": "Royal"}
ENHANCES = tuple(_ENH_IDS)
KINGDOM_CAP = 3
RELIC_SLOTS = 4
SLOTLESS = frozenset({"R95", "R96", "R98", "R99"})
RELIC_PRICE, FIRST_RELIC_PRICE = 6, 3
PRICES = {"relic": RELIC_PRICE, "pack": 1, "change": 2}
RELIC_SLOT_TYPES = ("recommended", "common", "random")
GENRE_POOLS = {2: "SmallCardRelic", 3: "BigCardRelic", 4: "FaceCardRelic", 5: "SevenRelic", 6: "ManyCardRelic",
               7: "FlushRelic", 8: "ColorRelic", 9: "GeneralRelic"}
SPECIAL_POOL = "SpecialRelic"
COMMON_POOLS = ("GeneralRelic", SPECIAL_POOL)
GENRE_WEIGHT = 3  # a recommended slot's weight of a genre: 1, plus this for each relic of it its seat owns
DISCOUNT_P, DISCOUNT = 0.2, 1
GOODS = ("pack", "change", "pack", "change", "pack")
PACKS = {
    "SmallCardPack": [(rank, suit) for suit in SUITS for rank in range(2, 7)],
    "LargeCardPack": [(rank, suit) for suit in SUITS for rank in range(7, 11)],
    "FaceCardPack": [(rank, suit) for suit in SUITS for rank in range(11, 14)],
    "EnhancedCardPack": [(rank, suit) for suit in SUITS for rank in range(1, 14)],
    **{f"{suit.capitalize()}CardPack": [(rank, suit) for rank in range(1, 14)] for suit in SUITS},
}
PACK_CARDS = 3
OPTIONS = {
    **{f"{kind}Change_{name}": ("enh", enh) for kind in ("Enhance", "Free") for enh, name in _ENH_IDS.items()},
    **{f"{kind}Change_{suit.capitalize()}": ("suit", suit) for kind in ("Suit", "Free") for suit in SUITS},
    "FreeChange_Ace": ("rank", 1), "FreeChange_Rank7": ("rank", 7), "FreeChange_Delete": ("delete", None),
}
CHANGES = {name: [option for option in OPTIONS if option.startswith(prefix)]
           for name, prefix in (("EnhanceCardChange", "EnhanceChange_"), ("SuitCardChange", "SuitChange_"),
                                ("FreeCardChange", "FreeChange_"))}
CHANGE_CARDS = 7
FREE_OPTIONS = 4
GOODS_IDS = {"pack": tuple(PACKS), "change": tuple(CHANGES)}
_UIDS = itertools.count()


def card_points(rank):
    return rank if rank < 10 else 10


def card(rank, suit, enh=None, temp=False):
    return {"rank": rank, "suit": suit, "enh": enh, "temp": temp, "uid": next(_UIDS)}


def shown(c):
    return {"rank": c["rank"], "suit": c["suit"], "face_up": True, "enh": c["enh"], "temp": c["temp"], "uid": c["uid"]}


def slots_used(owned):
    return sum(relic not in SLOTLESS for relic in owned)


def full(owned, relic):
    return relic not in SLOTLESS and slots_used(owned) >= RELIC_SLOTS


def relic_pool(relic):
    return SPECIAL_POOL if relic in SLOTLESS else GENRE_POOLS[int(relic[1])]


class Visit:
    def __init__(self, rng, first, owned):
        kinds = ("relic",) * len(RELIC_SLOT_TYPES)
        if not first:
            kinds = GOODS if slots_used(owned) >= RELIC_SLOTS else kinds + GOODS[:2]
        self.slots = [{"kind": kind, "locked": False} for kind in kinds]
        self.refreshes = 0
        self.relic_bought = False
        self.ready = False
        self.roll(rng, owned)

    def roll(self, rng, owned):
        from play.relics import HANDLERS
        shown = {slot["id"] for slot in self.slots if slot["locked"]}
        pool = [relic for relic in HANDLERS if relic not in owned and relic not in shown]
        for k, slot in enumerate(self.slots):
            if slot["locked"]:
                continue
            kind = slot["kind"]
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
            offered, held = {relic_pool(relic) for relic in pool}, [relic_pool(relic) for relic in owned]
            genres = {name: 1 + GENRE_WEIGHT * held.count(name)
                      for name in GENRE_POOLS.values() if name not in COMMON_POOLS and name in offered}
            if genres:
                genre, = rng.choices(list(genres), genres.values())
                pool = [relic for relic in pool if relic_pool(relic) == genre]
        elif slot_type == "common":
            pool = [relic for relic in pool if relic_pool(relic) in COMMON_POOLS] or pool
        return rng.choice(pool) if pool else None

    def price(self, k):
        slot = self.slots[k]
        if slot["kind"] == "relic" and not self.relic_bought:
            return FIRST_RELIC_PRICE
        return PRICES[slot["kind"]] - slot["discount"]

    def view(self, owned):
        return {"slots": [dict(slot, price=self.price(k), full_price=PRICES[slot["kind"]],
                               full=slot["kind"] == "relic" and slot["id"] is not None and full(owned, slot["id"]))
                          for k, slot in enumerate(self.slots)],
                "refresh_cost": self.refreshes}


def pack_offer(rng, pack):
    picks = rng.sample(PACKS[pack], PACK_CARDS)
    return [card(rank, suit, rng.choice(ENHANCES) if pack == "EnhancedCardPack" else None) for rank, suit in picks]


def change_offer(rng, change, deck_size):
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
