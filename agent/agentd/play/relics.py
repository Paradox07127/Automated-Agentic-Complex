from play import shop

CHOOSES_SUIT = frozenset({"R71", "R72", "R74", "R76"})
PEEK = "R63"
PEEK_DECK, PEEK_CARDS = 12, 3
SMALL_HAND = 3
FACES = (11, 12, 13)
RANDOM = "random"


class Effects:
    def __init__(self, game, name, relic, reason):
        """reason: the gold events' own, "settle" for what a round's settle pays."""
        self.game, self.name, self.relic, self.reason = game, name, relic, reason
        self.seat, self.rng = game._seats[name], game._rng
        self.hand, self.deck = self.seat.hand, self.seat.deck
        self.effects, self.saved = [], False

    @property
    def owned(self):
        return self.deck + self.hand + self.seat.discards

    @property
    def unheld(self):
        return self.deck + self.seat.discards

    @property
    def over(self):
        return self.seat.points - self.seat.cap

    @property
    def previous(self):
        """The card drawn before the one being drawn this round; None for the round's first."""
        return self.seat.drawn[-2] if len(self.seat.drawn) > 1 else None

    @property
    def suit_chosen(self):
        return self.seat.state[self.relic]["suit"]

    def limited(self, n=1):
        state = self.seat.state[self.relic]
        if state["used"] != self.game.round:
            state["used"], state["times"] = self.game.round, 0
        state["times"] += 1
        return state["times"] <= n

    def pick(self, cards, n=1):
        return self.rng.sample(cards, min(n, len(cards)))

    def _log(self, kind, value):
        if value == 0:
            return
        self.effects.append({"type": kind, "value": value})

    def cap(self, n, this_round=False):
        if this_round:
            self.seat.round_cap += n
        else:
            self.seat.base_cap += n
        self._log("cap", n)

    def extra(self, n, this_round=False):
        if this_round:
            self.seat.round_extra += n
        else:
            self.seat.extra += n
        self._log("extra", n)

    def points(self, n):
        self.seat.bonus += n
        self._log("points", n)

    def set_points(self, n):
        before = self.seat.points
        self.seat.bonus, self.seat.counted = n, list(self.seat.hand)
        self._log("points", n - before)

    def gold(self, n):
        applied = self.game._gold(self.name, n, self.reason)
        if applied:
            self._log("gold", applied)

    def hp(self, n):
        applied = self.game._heal(self.name, n)
        if applied:
            self._log("hp", applied)

    def gain(self, rank, enh=RANDOM, suit=None, temp=False, shuffle=False):
        """A card of rank into the deck: at its bottom, or at a random place when shuffled in; suit None: a random
        one."""
        suit = suit or self.rng.choice(shop.SUITS)
        if enh == RANDOM:
            enh = self.rng.choice(shop.ENHANCES)
        new = shop.card(rank, suit, enh, temp)
        self._log("gain", shop.shown(new))
        self.game._gain_card(self.name, new, self.rng.randrange(len(self.deck) + 1) if shuffle else None)

    def copy(self, c):
        self._log("copy", shop.shown(c))
        for other in self.game._order():
            if other != self.name:
                self.game._gain_card(other, shop.card(c["rank"], c["suit"], c["enh"]))

    def enhance(self, c, enh):
        c["enh"] = enh
        self._log("enh", shop.shown(c))

    def rank(self, c, rank):
        c["rank"] = rank
        self._log("rank", shop.shown(c))

    def suit(self, c, suit):
        c["suit"] = suit
        self._log("suit", shop.shown(c))

    def delete(self, c):
        self._log("delete", shop.shown(c))
        self.game._delete(self.name, c)

    def discard(self, c):
        self._log("discard", shop.shown(c))
        self.game._discard(self.name, c)


def number_card(card):
    return 2 <= card["rank"] <= 10


def face(card):
    return card["rank"] in FACES


def royal(hand):
    return sorted(card["rank"] for card in hand) == list(FACES)


def suited(card, suit):
    return card["suit"] == suit or card["enh"] == "colorful"


def one_suit(cards):
    return len({card["suit"] for card in cards if card["enh"] != "colorful"}) <= 1


def suits_in(cards):
    plain = {card["suit"] for card in cards if card["enh"] != "colorful"}
    return min(len(shop.SUITS), len(plain) + sum(card["enh"] == "colorful" for card in cards))


def _cap(n):
    return lambda fx: fx.cap(n)


def _plain(fx, enh):
    for card in fx.pick([card for card in fx.unheld if card["enh"] is None]):
        fx.enhance(card, enh)


# The points a relic adds to a seat's hand as the round settles.
PAYS = {
    "R23": lambda seat: len(seat.hand) // 5 * 2,
    "R26": lambda seat: 10 * (len(seat.hand) >= shop.HAND_CAP),
    "R41": lambda seat: 3 * (sum(map(face, seat.hand)) >= 2),
    "R46": lambda seat: 66 - seat.points if royal(seat.hand) else 0,
    "R54": lambda seat: 21 * (seat.points == 21),
    "R66": lambda seat: len(seat.deck) // 3,
    "R73": lambda seat: 6 * (bool(seat.hand) and one_suit(seat.hand)),
    "R81": lambda seat: suits_in(seat.hand),
}


def _r21_settle(fx):
    if len(fx.hand) >= 4:
        for card in fx.hand:
            fx.enhance(card, fx.rng.choice(shop.ENHANCES))


def _r22_draw(fx, card):
    fx.cap(2, this_round=True)
    for other in fx.game._order():
        if other != fx.name:
            fx.game._seats[other].round_cap += 2


def _r23_settle(fx):
    if n := PAYS["R23"](fx.seat):
        fx.extra(n, this_round=True)
        fx.gold(n)


def _r25_draw(fx, card):
    if any(other["rank"] == card["rank"] for other in fx.hand if other is not card):
        fx.extra(1, this_round=True)
    else:
        fx.cap(1, this_round=True)


def _pays(fx):
    if n := PAYS[fx.relic](fx.seat):
        fx.extra(n, this_round=True)


def _r27_draw(fx, card):
    if number_card(card) and card["rank"] < 5:
        fx.gold(1)
    elif number_card(card):
        fx.rank(card, card["rank"] - 1)


def _r31(fx):
    fx.cap(2)
    fx.gain(10)


def _r32_draw(fx, card):
    if number_card(card):
        fx.points(10)


def _r34_round_start(fx):
    numbers = [card for card in fx.deck if number_card(card)]
    if numbers:
        fx.copy(max(numbers, key=lambda card: card["rank"]))


def _r36_draw(fx, card):
    if number_card(card) and card["rank"] >= 8:
        fx.cap(4, this_round=True)


def _r37_bust(fx):
    if fx.over > 0 and fx.limited():
        fx.hp(1)
        fx.cap(2)
        fx.gold(3)


def _r41_settle(fx):
    if n := PAYS["R41"](fx.seat):
        fx.extra(n, this_round=True)
        fx.gold(3)
    else:
        for card in fx.pick(fx.unheld):
            fx.rank(card, fx.rng.choice(FACES))


def _r42_round_start(fx):
    if fx.owned and all(face(card) for card in fx.owned):
        fx.extra(len(fx.owned), this_round=True)


def _r42_gain(fx):
    for card in fx.pick([card for card in fx.unheld if not face(card)], 2):
        fx.delete(card)


def _r43_settle(fx):
    n = sum(face(card) for card in fx.hand)
    if n:
        fx.gold(2 * n)


def _r43_gain(fx):
    for _ in range(2):
        fx.gain(fx.rng.choice(FACES))


def _r44_bust(fx):
    if fx.over >= 9 and fx.limited():
        fx.cap(10, this_round=True)


def _r45_draw(fx, card):
    if face(card) and fx.previous is not None and face(fx.previous):
        fx.extra(3, this_round=True)
        if card["enh"] is None:
            fx.enhance(card, "gold")


def _r46_settle(fx):
    if royal(fx.hand):
        fx.set_points(66)
        fx.hp(2)


def _r47_draw(fx, card):
    if all(face(held) for held in fx.hand) and fx.limited(3):
        fx.cap(3, this_round=True)
        fx.gold(1)


def _r51_settle(fx):
    if any(card["rank"] == 7 for card in fx.hand):
        for card in fx.pick(fx.unheld):
            fx.enhance(card, "rewind")


def _r51_shop_enter(fx):
    for card in fx.pick([card for card in fx.unheld if card["rank"] != 7]):
        fx.rank(card, 7)


def _r52_settle(fx):
    sevens = [card for card in fx.hand if card["rank"] == 7]
    if sevens:
        fx.gold(2)
    if len(sevens) >= 2:
        for card in sevens:
            fx.enhance(card, "gold")


def _r53(fx):
    for card in fx.owned:
        if number_card(card) and card["rank"] != 7:
            fx.rank(card, card["rank"] + (1 if card["rank"] < 7 else -1))


def _r54_settle(fx):
    if PAYS["R54"](fx.seat):
        fx.set_points(42)
        fx.gold(3)


def _r55_bust(fx):
    if 0 < fx.over and fx.seat.points <= 24 and fx.limited():
        fx.saved = True
        fx.set_points(21)
        for card in fx.pick([card for card in fx.unheld if card["rank"] != 7]):
            fx.rank(card, 7)


def _r56_settle(fx):
    if fx.hand and all(card["rank"] == 7 for card in fx.hand):
        fx.gain(7)
        fx.gain(7)
    else:
        for card in [card for card in fx.hand if card["rank"] != 7]:
            fx.delete(card)


def _r61_card_gained(fx, card):
    state = fx.seat.state[fx.relic]
    if state.get("cloning"):
        return
    state["cloning"] = True
    fx._log("copy", shop.shown(card))
    fx.game._gain_card(fx.name, shop.card(card["rank"], card["suit"], card["enh"], card["temp"]))
    state["cloning"] = False


def _r62_card_gained(fx, card):
    if fx.rng.random() < 0.5:
        fx.cap(1)


def _r64_gain(fx):
    if len(fx.owned) >= 12:
        for card in fx.pick(fx.unheld, 3):
            fx.delete(card)
        for _ in range(3):
            fx.gain(1)


def _r65_round_start(fx):
    n = len(fx.owned) // 5
    if n:
        fx.cap(2 * n, this_round=True)


def _r71(fx):
    suit = fx.suit_chosen
    for card in fx.pick([card for card in fx.unheld if not suited(card, suit)]):
        fx.suit(card, suit)
    fx.cap(1)


def _r72_card_gained(fx, card):
    if fx.suit_chosen is not None and suited(card, fx.suit_chosen):
        fx.cap(1)
        fx.gold(1)


def _r73_settle(fx):
    if n := PAYS["R73"](fx.seat):
        fx.extra(n, this_round=True)
        fx.gold(4)


def _r74_draw(fx, card):
    if fx.suit_chosen is not None and suited(card, fx.suit_chosen):
        fx.cap(1, this_round=True)
        fx.gold(1)


def _r75_round_start(fx):
    if fx.owned and one_suit(fx.owned):
        fx.extra(8, this_round=True)


def _r76_round_start(fx):
    n = sum(suited(card, fx.suit_chosen) for card in fx.owned) // 2 if fx.suit_chosen is not None else 0
    if n:
        fx.cap(n, this_round=True)
        fx.extra(n, this_round=True)


def _r77_draw(fx, card):
    if fx.previous is not None and any(suited(card, suit) and suited(fx.previous, suit) for suit in shop.SUITS):
        fx.extra(1, this_round=True)
        fx.gold(1)


def _suited_draw(change, *suits):
    def draw(fx, card):
        for suit in suits:
            if suited(card, suit):
                change(fx, 1, this_round=True)
    return draw


def _three_of(suit, then):
    def settle(fx):
        if sum(suited(card, suit) for card in fx.hand) >= 3:
            then(fx)
    return settle


def _r85_then(fx):
    for card in fx.pick([card for card in fx.unheld if number_card(card) and card["rank"] > 2], 2):
        fx.rank(card, card["rank"] - 1)


def _r94(fx):
    _plain(fx, "gold")


def _r95_draw(fx, card):
    if len(fx.hand) > SMALL_HAND:
        fx.discard(fx.hand[0])


def _r96_bust(fx):
    if fx.over > 0 and fx.limited():
        fx.set_points(fx.over)
        fx.saved = True


def _r98_purchase(fx):
    if fx.rng.random() < 0.5:
        fx.extra(1)


def _r99(fx):
    fx.cap(6)
    fx.extra(6)


HANDLERS = {
    "R21": {"settle": _r21_settle},
    "R22": {"gain": _cap(-5), "draw": _r22_draw},
    "R23": {"gain": lambda fx: fx.extra(2), "settle": _r23_settle},
    "R24": {"draw": lambda fx, card: fx.gain(3, temp=True, shuffle=True)},
    "R25": {"draw": _r25_draw},
    "R26": {"settle": _pays},
    "R27": {"draw": _r27_draw},
    "R31": {"gain": _r31, "shop_enter": _r31},
    "R32": {"gain": _cap(5), "draw": _r32_draw},
    "R33": {"round_start": lambda fx: fx.gold(9), "draw": lambda fx, card: fx.gold(-2)},
    "R34": {"gain": _cap(3), "round_start": _r34_round_start},
    "R35": {"gain": _cap(25), "draw": lambda fx, card: fx.cap(-5, this_round=True)},
    "R36": {"draw": _r36_draw},
    "R37": {"bust": _r37_bust},
    "R41": {"settle": _r41_settle},
    "R42": {"gain": _r42_gain, "round_start": _r42_round_start},
    "R43": {"gain": _r43_gain, "settle": _r43_settle},
    "R44": {"bust": _r44_bust},
    "R45": {"draw": _r45_draw},
    "R46": {"settle": _r46_settle},
    "R47": {"draw": _r47_draw},
    "R51": {"settle": _r51_settle, "shop_enter": _r51_shop_enter},
    "R52": {"settle": _r52_settle},
    "R53": {"gain": _r53, "shop_enter": _r53},
    "R54": {"settle": _r54_settle},
    "R55": {"bust": _r55_bust},
    "R56": {"settle": _r56_settle},
    "R61": {"gain": lambda fx: fx.gain(1, "rewind"), "card_gained": _r61_card_gained},
    "R62": {"gain": _cap(-4), "card_gained": _r62_card_gained},
    PEEK: {},
    "R64": {"gain": _r64_gain},
    "R65": {"round_start": _r65_round_start},
    "R66": {"settle": _pays},
    "R71": {"gain": _r71, "shop_enter": _r71},
    "R72": {"card_gained": _r72_card_gained},
    "R73": {"settle": _r73_settle},
    "R74": {"draw": _r74_draw},
    "R75": {"round_start": _r75_round_start},
    "R76": {"round_start": _r76_round_start},
    "R77": {"draw": _r77_draw},
    "R81": {"settle": _pays, "shop_enter": lambda fx: _plain(fx, "colorful")},
    "R82": {"draw": _suited_draw(Effects.cap, "hearts", "diamonds")},
    "R83": {"draw": _suited_draw(Effects.cap, "spades", "clubs")},
    "R84": {"draw": _suited_draw(Effects.extra, "hearts"),
            "settle": _three_of("hearts", lambda fx: _plain(fx, "colorful"))},
    "R85": {"draw": _suited_draw(Effects.extra, "spades"), "settle": _three_of("spades", _r85_then)},
    "R86": {"draw": _suited_draw(Effects.extra, "diamonds"), "settle": _three_of("diamonds", lambda fx: fx.cap(1))},
    "R87": {"draw": _suited_draw(Effects.extra, "clubs"),
            "settle": _three_of("clubs", lambda fx: fx.gain(1, "colorful"))},
    "R91": {"gain": _cap(4)},
    "R92": {"gain": lambda fx: fx.extra(3)},
    "R93": {"settle": lambda fx: fx.gold(3)},
    "R94": {"gain": _r94, "shop_enter": _r94},
    "R95": {"draw": _r95_draw},
    "R96": {"gain": _cap(3), "bust": _r96_bust},
    "R98": {"purchase": _r98_purchase},
    "R99": {"gain": _r99},
}
POOL = tuple(HANDLERS)
