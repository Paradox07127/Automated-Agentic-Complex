"""Twenty-one between the user and the character as the game's 巫数乱斗 plays it, with its gold, shop and relics: the
rules and the game state machine.

At the game's start a random dealer is picked and one shuffled 52-card deck is dealt out, DECK_SIZE cards to each seat,
one at a time round the seats from the dealer; that deck is the seat's own for the whole game and nobody deals after.
Every round each seat's deck is shuffled and each seat draws FORCED_DRAWS cards from it; then each turn every seat still
in the round chooses at once whether to draw, and the choices are revealed seat by seat from the dealer, who only sets
that order and moves on one seat each round. A seat that stands draws no more this round; one still over its own cap
once the draw's relics have acted is bust and stands. When nobody still chooses, or after TURN_LIMIT turns, the round is
settled: first place (ties all count as first; a bust seat never is) loses no HP, the others lose the settle table's HP,
and every seat gets the table's gold for its place. A seat at 0 HP is out, and the game ends when at most one is left:
that one wins, or, all out in the same round, they all tie. Otherwise the shop opens (play/shop.py): each seat buys
relics (play/relics.py), card packs and card changes until both are done or SHOP_S runs out, and the next round starts
with every card back in its owner's deck.

A seat's cap is its permanent cap plus this round's changes; its points are its hand's plus what relics added, and its
extra points count only at the settle. An enhanced card does its part when drawn: gold pays GOLD_CARD and kingdom raises
this round's cap by KINGDOM_CAP, each then plain; rewind lets its seat discard it. The user answers a choice the game
waits for (`pending`) with pick; the character's choices come from play/character_policy.py.
Pure logic: the caller injects a random.Random, so the same seed plays the same game, and keeps the time limits
(CHOICE_S, then time_out(); SHOP_S, then shop_timeout(); her shop steps, character_step() after next_step_s(); a settled
round's summary, end_summary() after SETTLE_IN_S + SETTLE_COUNT_S)."""
from play import character_policy, relics
from play.shop import (ENHANCES, KINGDOM_CAP, RELIC_SLOTS, SHOP_S, SUITS, Visit, card, change_offer, changed, full,
                       option_view, pack_offer, shown, slots_used)

USER, CHARACTER = "user", "character"
SEATS = (USER, CHARACTER)  # round the table: the order of the deal and of a turn's reveal from the dealer
HIT, STAND, ADVANCE = "hit", "stand", "advance"
BUY, LOCK, REFRESH, FINISH, PICK = "buy", "lock", "refresh", "finish", "pick"
SHOP_ACTIONS = (BUY, LOCK, REFRESH, FINISH, PICK)
SCORE_CAP = 21  # a seat's permanent cap until a relic changes it
MAX_HP = 10  # CardGameBlackjackConst.initialHp
DECK_SIZE = 10
FORCED_DRAWS = 1  # the game's count is the server's; one is ours
CHOICE_S = 20  # seconds a choice waits; the game's limit is the server's
TURN_LIMIT = 15  # turns in a round before it settles as it stands; the game's count is the server's
# A settled round's summary, as the game's round settle panel times it: its rows play in (START_SETTLE_ANI_TIME 0.8, the
# rows, the HP, SETTLE_ANI_WAIT_TIME 1.0), then it counts FINISH_RANK_PHASE_WAIT_TIME down to the shop or the game's result.
SETTLE_IN_S, SETTLE_COUNT_S = 3.0, 3.9
HAND_CAP = 15
GOLD_CARD = 5
# CardGameBlackjackRoundSettleTable for two seats: (from round, HP every seat but the first loses, gold of the first,
# of the second, of a bust seat)
SETTLE = ((1, 1, 6, 5, 3), (2, 2, 6, 5, 3), (4, 3, 6, 5, 3), (6, 3, 8, 7, 5), (7, 3, 9, 8, 6), (8, 3, 10, 9, 7))
DEFAULTS = {"peek": 0, "rewind": "keep", "pack": None, "change": None, "suit": SUITS[0]}  # a choice not made in time


class IllegalAction(ValueError):
    pass


def card_points(rank):
    """Ace 1 (hand_points counts it 11 where that is better), number cards their rank, J/Q/K 10."""
    return min(rank, 10)


def hand_points(hand, cap=SCORE_CAP):
    """The hand's points: each ace counts 11 instead of 1 while the sum stays at or under cap."""
    points = sum(card_points(c["rank"]) for c in hand)
    for _ace in range(sum(c["rank"] == 1 for c in hand)):
        if points + 10 > cap:
            break
        points += 10
    return points


def _settle_row(round_no):
    return next(row for row in reversed(SETTLE) if round_no >= row[0])


def hp_loss(round_no):
    """HP every seat but the first place loses in round round_no."""
    return _settle_row(round_no)[1]


def settle_gold(round_no, place):
    """Gold of a seat at place 1 or 2 in round round_no; place 0 is a bust seat."""
    return _settle_row(round_no)[(4, 2, 3)[place]]


def _deck_order(c):
    return SUITS.index(c["suit"]), c["rank"], ENHANCES.index(c["enh"]) + 1 if c["enh"] else 0, c["temp"]


class _Seat:
    def __init__(self):
        self.hp, self.base_cap, self.extra, self.gold = MAX_HP, SCORE_CAP, 0, 0
        # state: relic -> {"used": the round its limited part last fired, "times" it fired then, "suit" its owner chose}
        self.relics, self.state = [], {}
        self.deck, self.hand, self.discards = [], [], []  # deck: the draw pile, its top first
        self.doomed = []  # cards of the hand a relic deleted: they leave when the round's cards go back
        self.visit = self.pending = None
        self.new_round()

    def new_round(self):
        self.round_cap = self.round_extra = self.bonus = 0
        self.stood = self.bust = self.timed_out = False
        self.drawn = []  # the cards drawn this round, in order
        self.lost = 0  # HP the settled round took

    @property
    def cap(self):
        return self.base_cap + self.round_cap

    @property
    def points(self):
        return hand_points(self.hand, self.cap - self.bonus) + self.bonus

    def can_draw(self):
        return bool(self.deck) and (len(self.hand) < HAND_CAP or "R95" in self.relics)

    def bust_pct(self):
        """The game's 爆牌概率: the share of the pile one draw would bust with, ace 1, before what the draw itself fires."""
        if not self.deck:
            return 0
        busts = sum(self.points + card_points(c["rank"]) > self.cap for c in self.deck)
        return int(busts * 100 / len(self.deck) + 0.5)

    def pick_tip(self):
        return "no_cards" if not self.deck else "full" if not self.can_draw() else "bust"


class Game:
    """One game. act() takes the user's choice for the current turn and time_out() answers it as a timeout; advance()
    plays a turn the user sits out; end_summary() ends a settled round's summary; shop() takes the user's shop steps and
    answers a choice waiting; character_step() takes her next shop step. snapshot() is the JSON-ready state with the
    events of the last step."""

    def __init__(self, rng):
        self._rng = rng
        self._seats = {name: _Seat() for name in SEATS}
        self.dealer = rng.choice(SEATS)
        shared = [card(rank, suit) for suit in SUITS for rank in range(1, 14)]
        rng.shuffle(shared)
        dealt = self._order()
        for k in range(DECK_SIZE * len(SEATS)):
            self._seats[dealt[k % len(dealt)]].deck.append(shared[k])
        self.round = 0
        self.turn = 0
        self.phase = "play"
        self.summary = False  # a settled round's summary is up, from the settle until end_summary()
        self.round_winner = None
        self.winner = None
        self.winners = []  # the game's last winners: its survivor, or every seat that went out in its last round
        self.bought = []  # the relics she bought in the last step
        self._queue = []  # what the turn or the round's deal has still to play: (kind, seat, flag)
        self._plan = []  # her shop steps still to take
        self._events = [{"type": "game_start", "dealer": self.dealer}]
        self._start_round()

    def choosing(self):
        """The seats that choose this turn, in seat order; none outside a round's play."""
        if self.phase != "play":
            return []
        return [name for name, seat in self._seats.items() if seat.hp > 0 and not seat.stood]

    def act(self, action):
        if action not in (HIT, STAND):
            raise IllegalAction(f"unknown action {action!r}")
        user = self._seats[USER]
        if USER not in self.choosing() or user.pending is not None:
            raise IllegalAction("the user does not choose now")
        if action == HIT and not user.can_draw():
            raise IllegalAction("the user cannot draw")
        self._step()
        self._play_turn({USER: action})

    def time_out(self):
        """The user's choice not made in time: a choice waiting takes its default, else the user stands."""
        if USER not in self.choosing():
            raise IllegalAction("the user does not choose now")
        self._step()
        pending = self._seats[USER].pending
        if pending is not None:
            self._resolve(USER, DEFAULTS[pending["kind"]])
            self._drain()
        else:
            self._play_turn({USER: STAND}, timeout=True)

    def advance(self):
        choosing = self.choosing()
        if not choosing or USER in choosing:
            raise IllegalAction("nothing to advance")
        self._step()
        self._play_turn({})

    def end_summary(self):
        """The settled round's summary has had its time: the shop opens, or after the game's last round its result shows."""
        if not self.summary:
            raise IllegalAction("no summary is up")
        self._step()
        self.summary = False
        if self.phase == "round_over":
            self._open_shop()

    def shop(self, action, slot=None, choice=None):
        """The user's step: buy, lock or unlock a slot, refresh, finish shopping, or pick (the answer to `pending`, in
        any phase)."""
        user = self._seats[USER]
        if action == PICK:
            if user.pending is None:
                raise IllegalAction("nothing waits for a pick")
            self._check_choice(USER, choice)
            self._step()
            in_play = self.phase == "play"
            self._resolve(USER, choice)
            if in_play:
                self._drain()
        else:
            if action not in SHOP_ACTIONS or self.phase != "shop" or user.visit.ready or user.pending is not None:
                raise IllegalAction(f"{action!r} is not a shop step now")
            self._check_shop(USER, action, slot)
            self._step()
            self._shop_action(USER, action, slot)
        self._tidy()

    def character_step(self):
        """Her next step in the shop."""
        if self.phase != "shop" or self._seats[CHARACTER].visit.ready:
            raise IllegalAction("she is not shopping")
        self._step()
        self._character_step()
        self._tidy()

    def next_step_s(self):
        """Seconds until her next shop step; None while she does not shop."""
        if self.phase != "shop" or self._seats[CHARACTER].visit.ready:
            return None
        return self._plan[0]["after_s"]

    def shop_timeout(self):
        """The shop's time is over: a choice waiting takes its default and everyone still shopping is done."""
        if self.phase != "shop":
            raise IllegalAction("the shop is not open")
        self._step()
        user = self._seats[USER]
        if user.pending is not None:
            self._resolve(USER, DEFAULTS[user.pending["kind"]])
        if not user.visit.ready:
            self._shop_action(USER, FINISH, None)
        else:
            self._her_rest()

    def snapshot(self):
        choosing = self.choosing()
        user = self._seats[USER]
        if USER in choosing:
            legal = [] if user.pending is not None else [HIT, STAND] if user.can_draw() else [STAND]
        else:
            legal = [ADVANCE] if choosing else []
        pending = self._pending_view(user.pending)
        return {
            "round": self.round,
            "turn": self.turn,
            "phase": self.phase,
            "dealer": self.dealer,
            "to_move": USER if USER in choosing else CHARACTER if choosing else None,
            "legal_actions": legal,
            "choice_s": CHOICE_S,
            "turn_limit": TURN_LIMIT,
            "shop_s": SHOP_S,
            "settle_count_s": SETTLE_COUNT_S,
            "max_hp": MAX_HP,
            "hp_at_stake": hp_loss(self.round),
            "sides": {name: self._side(name) for name in SEATS},
            "shop": {**user.visit.view(user.relics), "pending": pending} if self.phase == "shop" else None,
            "pending": pending,
            "round_winner": self.round_winner,
            "winner": self.winner,
            "winners": list(self.winners),
            "events": [dict(e) for e in self._events],
        }

    # The round.

    def _step(self):
        self._events, self.bought = [], []

    def _emit(self, event):
        """Her steps in the shop stay hers: of them only her being ready shows."""
        if self.phase == "shop" and event.get("side") == CHARACTER and event["type"] != "ready":
            return
        self._events.append(event)

    def _order(self):
        """The seats still in the game, from the dealer round the table."""
        k = SEATS.index(self.dealer)
        return [name for name in SEATS[k:] + SEATS[:k] if self._seats[name].hp > 0]

    def _start_round(self):
        if self.round:
            k = SEATS.index(self.dealer)
            self.dealer = next(name for name in SEATS[k + 1:] + SEATS[:k + 1] if self._seats[name].hp > 0)
        self.round += 1
        self.turn = 1
        self.phase = "play"
        self.round_winner = None
        for seat in self._seats.values():
            self._fold(seat)
            seat.new_round()
        self._emit({"type": "round_start", "round": self.round, "dealer": self.dealer, "hp_at_stake": hp_loss(self.round)})
        for name in self._order():
            self._fire(name, "round_start")
        for seat in self._seats.values():
            self._rng.shuffle(seat.deck)
        self._queue = [("draw", name, True) for _draw in range(FORCED_DRAWS) for name in self._order()] + [("dealt", None, None)]
        self._drain()

    def _fold(self, seat):
        """Hand and discards back into the deck; temporary cards leave."""
        seat.deck = [c for c in seat.deck + seat.hand + seat.discards
                     if not c["temp"] and not any(c is gone for gone in seat.doomed)]
        seat.hand, seat.discards, seat.doomed = [], [], []

    def _play_turn(self, choices, timeout=False):
        """choices: the user's, when the user chooses; every other seat that chooses picks its own now."""
        for name in self.choosing():
            if name not in choices:
                choices[name] = self._her_choice(name)
        self._queue = [("stand", name, timeout and name == USER) if choices[name] == STAND else ("draw", name, False)
                       for name in self._order() if name in choices] + [("end", None, None)]
        self._drain()

    def _her_choice(self, name):
        if not self._seats[name].can_draw():
            return STAND
        return character_policy.draw_or_stand(self._view(name))

    def _drain(self):
        """Plays the queue until it is done or the user has a choice to make."""
        while self._queue and self._seats[USER].pending is None:
            kind, name, flag = self._queue.pop(0)
            if kind == "stand":
                self._seats[name].stood = True
                self._seats[name].timed_out = flag
                self._emit({"type": "stand", "side": name, "timeout": flag})
            elif kind == "draw":
                self._draw(name, forced=flag)
            elif kind == "end":
                self.turn += 1
                if self.turn > TURN_LIMIT or not self.choosing():
                    self._settle()
            elif not self.choosing():  # the deal left nobody to choose
                self._settle()

    def _draw(self, name, forced):
        seat = self._seats[name]
        if not seat.deck:
            seat.stood = True
            self._emit({"type": "stand", "side": name, "timeout": False})
            return
        if relics.PEEK in seat.relics and len(seat.deck) >= relics.PEEK_DECK:
            self._ask(name, {"kind": "peek", "offer": seat.deck[:relics.PEEK_CARDS], "forced": forced})
            return
        self._take(name, seat.deck.pop(0), forced)

    def _take(self, name, c, forced):
        """c, off the seat's deck, into its hand: its enhancement, the draw's relics, a rewind's choice, then the check
        of the cap."""
        seat = self._seats[name]
        seat.hand.append(c)
        seat.drawn.append(c)
        self._emit({"type": "draw", "side": name, "card": shown(c), "forced": forced})
        if c["enh"] == "gold":
            c["enh"] = None
            self._gold(name, GOLD_CARD, "gold_card")
        elif c["enh"] == "kingdom":
            c["enh"] = None
            seat.round_cap += KINGDOM_CAP
        self._fire(name, "draw", card=c)
        held = any(other is c for other in seat.hand)
        if c["enh"] == "rewind" and held:
            self._ask(name, {"kind": "rewind", "card": c})  # its answer checks the cap
            return
        self._check(name)

    def _check(self, name):
        """Over the cap busts unless a bust relic saves it or leaves the points no longer over the cap."""
        seat = self._seats[name]
        if seat.points > seat.cap and not self._fire(name, "bust") and seat.points > seat.cap:
            seat.bust = seat.stood = True
            self._emit({"type": "bust", "side": name, "points": seat.points})
        elif seat.points == seat.cap:
            seat.stood = True
            self._emit({"type": "twenty_one", "side": name})

    def _discard(self, name, c):
        seat = self._seats[name]
        at = next(k for k, held in enumerate(seat.hand) if held is c)
        seat.discards.append(seat.hand.pop(at))
        self._emit({"type": "discard", "side": name, "card": shown(c), "at": at})

    def _settle(self):
        playing = self._order()
        for name in playing:
            self._fire(name, "settle")
        scores = {name: self._seats[name].points + self._extra(name) for name in playing if not self._seats[name].bust}
        top = max(scores.values(), default=None)
        first = [name for name, score in scores.items() if score == top]
        loss, lost = hp_loss(self.round), {}
        for name in playing:
            seat = self._seats[name]
            place = 1 if name in first else 0 if seat.bust else 2
            self._gold(name, settle_gold(self.round, place), "settle")
            if place != 1:
                seat.lost = lost[name] = min(loss, seat.hp)
                seat.hp -= seat.lost
        self.round_winner = first[0] if len(first) == 1 else None
        self.phase = "round_over"
        self.summary = True
        self._emit({"type": "round_end", "round": self.round, "winner": self.round_winner, "hp_loss": lost})
        left = [name for name in playing if self._seats[name].hp > 0]
        if len(left) <= 1:
            self.phase = "game_over"
            self.winners = left or playing  # all out in the same round: a tie of them all
            self.winner = left[0] if left else None
            self._emit({"type": "game_end", "winner": self.winner})

    def _extra(self, name):
        return self._seats[name].extra + self._seats[name].round_extra

    # Gold, cards and relics.

    def _gold(self, name, delta, reason):
        """Changes the seat's gold by delta (R99's owner gains none; gold never goes below 0); the change made."""
        seat = self._seats[name]
        if delta > 0 and "R99" in seat.relics:
            return 0
        applied = max(delta, -seat.gold)
        if applied:
            seat.gold += applied
            self._emit({"type": "gold", "side": name, "delta": applied, "reason": reason})
        return applied

    def _heal(self, name, n):
        """Up to n HP back, never over MAX_HP; the HP given."""
        seat = self._seats[name]
        given = min(n, MAX_HP - seat.hp)
        seat.hp += given
        return given

    def _gain_card(self, name, c, at=None):
        """c into the seat's deck, at its bottom or at index at."""
        deck = self._seats[name].deck
        deck.insert(len(deck) if at is None else at, c)
        self._fire(name, "card_gained", card=c)

    def _delete(self, name, c):
        seat = self._seats[name]
        if any(held is c for held in seat.hand):
            seat.doomed.append(c)
            return
        for cards in (seat.deck, seat.discards):
            for k, held in enumerate(cards):
                if held is c:
                    cards.pop(k)
                    return

    def _gain_relic(self, name, relic):
        seat = self._seats[name]
        seat.relics.append(relic)
        seat.state[relic] = {"used": None, "times": 0, "suit": None}
        if relic in relics.CHOOSES_SUIT:
            counts = {suit: sum(c["suit"] == suit for c in seat.deck) for suit in SUITS}
            self._ask(name, {"kind": "suit", "relic": relic, "counts": counts, "last": None})
        else:
            self._fire(name, "gain", only=relic)

    def _fire(self, name, trigger, only=None, **kw):
        """Every relic of the seat with a part at trigger, in slot order; True when one saved a bust."""
        saved = False
        for relic in list(self._seats[name].relics):
            handler = relics.HANDLERS.get(relic, {}).get(trigger)
            if handler is None or only is not None and relic != only:
                continue
            fx = relics.Effects(self, name, relic)
            handler(fx, **kw)
            saved = saved or fx.saved
            if fx.effects:
                self._emit({"type": "relic", "side": name, "relic": relic, "effects": fx.effects})
        return saved

    # Choices.

    def _ask(self, name, pending):
        """The seat's choice: the user's waits (True); hers is made now."""
        self._seats[name].pending = pending
        if name == USER:
            return True
        choice = character_policy.answer(self._view(name), self._pending_view(pending))
        try:
            self._check_choice(name, choice)
        except IllegalAction:
            choice = DEFAULTS[pending["kind"]]
        self._resolve(name, choice)
        return False

    def _check_choice(self, name, choice):
        seat = self._seats[name]
        pending = seat.pending
        kind = pending["kind"]
        if kind in ("peek", "pack"):
            ok = (choice is None and kind == "pack") or type(choice) is int and 0 <= choice < len(pending["offer"])
        elif kind == "rewind":
            ok = choice in ("keep", "discard")
        elif kind == "suit":
            ok = choice in SUITS
        elif choice is None:
            ok = True
        else:
            ok = isinstance(choice, dict) and set(choice) == {"card", "option"} and choice["card"] in pending["cards"] \
                and type(choice["card"]) is int and type(choice["option"]) is int \
                and 0 <= choice["option"] < len(pending["options"]) \
                and changed(seat.deck[choice["card"]], pending["options"][choice["option"]]) != seat.deck[choice["card"]]
        if not ok:
            raise IllegalAction(f"{choice!r} does not answer the {kind} choice")

    def _resolve(self, name, choice):
        seat = self._seats[name]
        pending, seat.pending = seat.pending, None
        kind = pending["kind"]
        if kind == "peek":
            c = pending["offer"][choice]
            seat.deck.pop(next(k for k, held in enumerate(seat.deck) if held is c))
            self._take(name, c, pending["forced"])
        elif kind == "rewind":
            if choice == "discard":
                self._discard(name, pending["card"])
            self._check(name)
        elif kind == "pack":
            if choice is not None:
                self._gain_card(name, dict(pending["offer"][choice]))
        elif kind == "suit":
            seat.state[pending["relic"]]["suit"] = choice
            self._fire(name, "gain", only=pending["relic"])
        elif choice is not None:
            old = seat.deck[choice["card"]]
            new = changed(old, pending["options"][choice["option"]])
            if new is None:
                seat.deck.pop(choice["card"])
            else:
                seat.deck[choice["card"]] = new
            self._emit({"type": "card_change", "side": name, "card": shown(old), "to": None if new is None else shown(new)})

    # The shop.

    def _open_shop(self):
        self.phase = "shop"
        for seat in self._seats.values():
            self._fold(seat)
        self._emit({"type": "shop_start", "round": self.round})
        for name in self._order():
            self._fire(name, "shop_enter")
        for seat in self._seats.values():
            seat.visit = Visit(self._rng, self.round == 1, seat.relics, relics.POOL)
        self._tidy()
        self._plan = character_policy.shop_steps(self._view(CHARACTER), self._rng)

    def _tidy(self):
        """In the shop each deck lies sorted, as the snapshot lists it, so a change's indexes are the deck's."""
        if self.phase == "shop":
            for seat in self._seats.values():
                seat.deck.sort(key=_deck_order)

    def _check_shop(self, name, action, slot):
        seat = self._seats[name]
        visit = seat.visit
        if action in (BUY, LOCK):
            if type(slot) is not int or not 0 <= slot < len(visit.slots) or visit.slots[slot]["sold"]:
                raise IllegalAction(f"slot {slot!r} has nothing to {action}")
            if action == BUY and seat.gold < visit.price(slot):
                raise IllegalAction("not enough gold")
            if action == BUY and visit.slots[slot]["kind"] == "relic" and full(seat.relics, visit.slots[slot]["id"]):
                raise IllegalAction("every relic slot is used")
        elif action == REFRESH and seat.gold < visit.refreshes:
            raise IllegalAction("not enough gold")

    def _shop_action(self, name, action, slot):
        seat = self._seats[name]
        visit = seat.visit
        if action == BUY:
            goods = visit.slots[slot]
            self._gold(name, -visit.price(slot), "buy")
            goods["sold"], goods["locked"] = True, False
            self._emit({"type": "buy", "side": name, "slot": slot, "id": goods["id"]})
            self._fire(name, "purchase")
            if goods["kind"] == "relic":
                visit.relic_bought = True
                if name == CHARACTER:
                    self.bought.append(goods["id"])
                self._gain_relic(name, goods["id"])
            elif goods["kind"] == "pack":
                self._ask(name, {"kind": "pack", "offer": pack_offer(self._rng, goods["id"])})
            else:
                self._tidy()
                cards, options = change_offer(self._rng, goods["id"], len(seat.deck))
                self._ask(name, {"kind": "change", "change": goods["id"], "cards": cards, "options": options})
        elif action == LOCK:
            visit.slots[slot]["locked"] = not visit.slots[slot]["locked"]
        elif action == REFRESH:
            cost = visit.refreshes
            self._gold(name, -cost, "refresh")
            visit.refreshes += 1
            visit.roll(self._rng, seat.relics)
            self._emit({"type": "refresh", "side": name, "cost": cost})
        else:
            visit.ready = True
            self._emit({"type": "ready", "side": name})
            if name == USER and not self._seats[CHARACTER].visit.ready:
                self._her_rest()  # her last step closes the shop
            elif all(s.visit.ready for s in self._seats.values()):
                self._close_shop()

    def _character_step(self):
        step = self._plan.pop(0)
        try:
            self._check_shop(CHARACTER, step["action"], step.get("slot"))
            self._shop_action(CHARACTER, step["action"], step.get("slot"))
        except IllegalAction:
            pass
        if self.phase == "shop" and not self._seats[CHARACTER].visit.ready and (step["action"] == REFRESH or not self._plan):
            self._tidy()
            self._plan = character_policy.shop_steps(self._view(CHARACTER), self._rng)

    def _her_rest(self):
        """Her steps still planned, at once: the user is done."""
        while self.phase == "shop" and not self._seats[CHARACTER].visit.ready:
            self._character_step()

    def _close_shop(self):
        self._emit({"type": "shop_end"})
        for seat in self._seats.values():
            seat.visit = None
        self._plan = []
        self._start_round()

    # Views.

    def _side(self, name):
        seat = self._seats[name]
        return {
            "hand": [shown(c) for c in seat.hand],
            "points": seat.points,
            "score_cap": seat.cap,
            "base_cap": seat.base_cap,
            "extra_points": self._extra(name),
            "base_extra": seat.extra,
            "busted": seat.bust,
            "stood": seat.stood,
            "timed_out": seat.timed_out,
            "hp": seat.hp,
            "hp_lost": seat.lost,
            "deck_count": len(seat.deck),
            "deck_backs": [c["enh"] for c in reversed(seat.deck)],  # the draw pile's backs from its bottom
            "deck_uids": [c["uid"] for c in reversed(seat.deck)],  # and their cards' uids
            "discards": [shown(c) for c in seat.discards],
            "deck": [shown(c) for c in sorted(seat.deck + seat.hand + seat.discards, key=_deck_order)],
            "bust_pct": seat.bust_pct(),
            "pick_tip": seat.pick_tip(),
            "remaining": [shown(c) for c in sorted(seat.deck, key=_deck_order)],  # the server's order is not in the client
            "gold": seat.gold,
            "relics": list(seat.relics),
            "relics_used": slots_used(seat.relics),
            "relic_suits": {relic: state["suit"] for relic, state in seat.state.items() if state["suit"] is not None},
            "relic_slots": RELIC_SLOTS,
            "ready": seat.visit is not None and seat.visit.ready,
        }

    def _view(self, name):
        """What the seat knows, for character_policy."""
        seat = self._seats[name]
        return {"round": self.round, "side": self._side(name), "pile": [shown(c) for c in seat.deck],
                "used": [relic for relic, state in seat.state.items() if state["used"] == self.round],
                "hand_cap": HAND_CAP, "shop": seat.visit.view(seat.relics) if seat.visit is not None else None,
                "pending": self._pending_view(seat.pending)}

    @staticmethod
    def _pending_view(pending):
        if pending is None:
            return None
        if pending["kind"] in ("peek", "pack"):
            return {"kind": pending["kind"], "offer": [shown(c) for c in pending["offer"]]}
        if pending["kind"] == "rewind":
            return {"kind": "rewind", "card": shown(pending["card"])}
        if pending["kind"] == "change":
            return {**pending, "options": [option_view(option) for option in pending["options"]]}
        return dict(pending)
