"""The relics of twenty-one's shop, by the game's ids only: what each one does at which trigger, as the game's own
descriptions say (the catalogue's semantics). A handler, at one of the triggers gain, round_start, draw, bust,
settle, shop_enter, card_gained or purchase, gets the firing's Effects, which applies each change to its seat and lists
it for the seat's `relic` event; a relic absent from HANDLERS is not built yet and never shows on a shelf."""
from play import shop

CHOOSES_SUIT = frozenset({"R71", "R72", "R74", "R76"})  # relics that ask their owner for a suit when gained
CAP = "cap"  # the family of relics about the cap and busting, R31-R37
FAMILIES = {2: "hand", 3: CAP, 4: "portrait", 5: "seven", 6: "deck", 7: "suit", 8: "color", 9: "general"}  # by id decade
PEEK = "R63"  # looks at the top PEEK_CARDS of a deck of at least PEEK_DECK and draws the one its owner picks
PEEK_DECK, PEEK_CARDS = 12, 3
SMALL_HAND = 3  # R95's hand cap: its owner's fourth card pushes out the first


class Effects:
    """What one firing of one relic does to its seat in game (blackjack.Game, through its own hooks); effects lists
    each change for the `relic` event."""

    def __init__(self, game, name, relic):
        self.game, self.name, self.relic = game, name, relic
        self.seat, self.rng = game._seats[name], game._rng
        self.effects, self.saved = [], False

    @property
    def hand(self):
        return self.seat.hand

    @property
    def deck(self):
        return self.seat.deck

    @property
    def cap_now(self):
        return self.seat.cap

    def once_per_round(self):
        state = self.seat.state[self.relic]
        if state["used"] == self.game.round:
            return False
        state["used"] = self.game.round
        return True

    def _log(self, kind, value):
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

    def gold(self, n):
        applied = self.game._gold(self.name, n, "relic")
        if applied:
            self._log("gold", applied)

    def hp(self, n):
        applied = self.game._heal(self.name, n)
        if applied:
            self._log("hp", applied)

    def gain(self, rank):
        """A card of rank, a random suit and a random enhancement into the deck."""
        new = shop.card(rank, shop.SUITS[self.rng.randrange(len(shop.SUITS))],
                        shop.ENHANCES[self.rng.randrange(len(shop.ENHANCES))])
        self._log("gain", shop.shown(new))
        self.game._gain_card(self.name, new)

    def copy(self, c):
        """A copy of c into every other seat's deck."""
        self._log("copy", shop.shown(c))
        for other in self.game._order():
            if other != self.name:
                self.game._gain_card(other, dict(c, temp=False))

    def enhance(self, c, enh):
        c["enh"] = enh
        self._log("enh", shop.shown(c))

    def discard(self, c):
        self._log("discard", shop.shown(c))
        self.game._discard(self.name, c)

    def save(self):
        """The bust this firing answers does not happen."""
        self.saved = True


def family(relic):
    return FAMILIES.get(int(relic[1]))


def number_card(card):
    """2 to 10: the game's number cards (an ace and J/Q/K are not)."""
    return 2 <= card["rank"] <= 10


def _cap(n):
    return lambda fx: fx.cap(n)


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
    if fx.once_per_round():
        fx.hp(1)
        fx.cap(2)
        fx.gold(3)


def _r94(fx):
    plain = [card for card in fx.deck if card["enh"] is None]
    if plain:
        fx.enhance(plain[fx.rng.randrange(len(plain))], "gold")


def _r95_draw(fx, card):
    if len(fx.hand) > SMALL_HAND:
        fx.discard(fx.hand[0])


def _r96_bust(fx):
    if fx.once_per_round():
        fx.points(-fx.cap_now)  # the points over the cap become the points
        fx.save()


def _r98_purchase(fx):
    if fx.rng.random() < 0.5:
        fx.extra(1)


def _r99(fx):
    fx.cap(6)
    fx.extra(6)  # and its owner gains no gold from now on (blackjack.Game._gold)


HANDLERS = {
    "R31": {"gain": _r31, "shop_enter": _r31},
    "R32": {"gain": _cap(5), "draw": _r32_draw},
    "R33": {"round_start": lambda fx: fx.gold(9), "draw": lambda fx, card: fx.gold(-2)},
    "R34": {"gain": _cap(3), "round_start": _r34_round_start},
    "R35": {"gain": _cap(25), "draw": lambda fx, card: fx.cap(-5, this_round=True)},
    "R36": {"draw": _r36_draw},
    "R37": {"bust": _r37_bust},
    PEEK: {},  # blackjack's draw does the look and the pick
    "R91": {"gain": _cap(4)},
    "R92": {"gain": lambda fx: fx.extra(3)},
    "R93": {"settle": lambda fx: fx.gold(3)},
    "R94": {"gain": _r94, "shop_enter": _r94},
    "R95": {"draw": _r95_draw},
    "R96": {"gain": _cap(3), "bust": _r96_bust},
    "R98": {"purchase": _r98_purchase},
    "R99": {"gain": _r99},
}
POOL = tuple(HANDLERS)  # the relics a shelf offers: only those built here
