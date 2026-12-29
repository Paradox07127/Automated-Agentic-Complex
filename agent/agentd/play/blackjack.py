from play import character_policy, lookahead, relics
from play.shop import (ENHANCES, HAND_CAP, HIT, KINGDOM_CAP, RELIC_SLOTS, SLOTLESS, STAND, SUITS, Visit, card,
                       change_offer, changed, full, option_view, pack_offer, shown, slots_used)

USER, CHARACTER = "user", "character"
SEATS = (USER, CHARACTER)
ADVANCE = "advance"
BUY, LOCK, REFRESH, FINISH, PICK = "buy", "lock", "refresh", "finish", "pick"
SCORE_CAP = 21
MAX_HP = 10  # CardGameBlackjackConst.initialHp
DECK_SIZE = 10
FORCED_DRAWS = 1  # the game's count is the server's; one is ours
TURN_LIMIT = 15  # turns in a round before it settles as it stands; the game's count is the server's
# The game's settle panel: START_SETTLE_ANI_TIME, rows, HP, SETTLE_ANI_WAIT_TIME; FINISH_RANK_PHASE_WAIT_TIME.
SETTLE_IN_S, SETTLE_COUNT_S = 3.0, 3.9
LAID_S = 1.6  # the settled cards lie open this long before the panel covers the table
GOLD_CARD = 5
_HANDLERS = {trigger: {relic: on[trigger] for relic, on in relics.HANDLERS.items() if trigger in on}
             for trigger in {trigger for on in relics.HANDLERS.values() for trigger in on}}
# CardGameBlackjackRoundSettleTable for two seats, as _settle_row names its columns
SETTLE = ((1, 1, 6, 5, 3), (2, 2, 6, 5, 3), (4, 3, 6, 5, 3), (6, 3, 8, 7, 5), (7, 3, 9, 8, 6), (8, 3, 10, 9, 7))

DECIDE_S = 1.2  # every choice shows as made this long before its cards move, as in the game


class IllegalAction(ValueError):
    code = "illegal_action"


def hand_points(hand, cap=SCORE_CAP):
    points = aces = 0
    for c in hand:
        rank = c["rank"]
        points += rank if rank < 10 else 10
        aces += rank == 1
    return points + 10 * max(0, min(aces, (cap - points) // 10))


def _settle_row(round_no):
    return next(row for row in reversed(SETTLE) if round_no >= row[0])


def _deck_order(c):
    return SUITS.index(c["suit"]), c["rank"], ENHANCES.index(c["enh"]) + 1 if c["enh"] else 0, c["temp"]


class _Seat:
    def __init__(self):
        self.hp, self.base_cap, self.extra, self.gold = MAX_HP, SCORE_CAP, 0, 0
        self.relics, self.state = [], {}
        self.deck, self.hand, self.discards = [], [], []
        self.doomed = []
        self.visit = self.pending = None
        self.new_round()

    def new_round(self):
        self.round_cap = self.round_extra = self.bonus = 0
        self.counted = []  # the cards whose points a blessing's set score, now in bonus, replaced
        self.stood = self.bust = False
        self.drawn = []
        self.lost = 0

    @property
    def cap(self):
        return self.base_cap + self.round_cap

    @property
    def points(self):
        return hand_points(self._open(), self.base_cap + self.round_cap - self.bonus) + self.bonus

    def _open(self):
        return [c for c in self.hand if c not in self.counted] if self.counted else self.hand

    def can_draw(self):
        return bool(self.deck) and (len(self.hand) < HAND_CAP or "R95" in self.relics)

    @property
    def minimum(self):
        points = self.bonus
        for c in self._open():
            rank = c["rank"]
            points += rank if rank < 10 else 10
        return points

    def bust_pct(self):
        """The game's 爆牌概率: the share of the pile one draw would bust with, ace 1, before what the draw itself fires."""
        if not self.deck:
            return 0
        room = self.cap - self.minimum
        busts = 0
        for c in self.deck:
            rank = c["rank"]
            busts += (rank if rank < 10 else 10) > room
        return int(busts * 100 / len(self.deck) + 0.5)

    def pick_tip(self):
        return "no_cards" if not self.deck else "full" if not self.can_draw() else "bust"


class Game:
    def __init__(self, rng, extras=0, level="easy"):
        self._rng = rng
        self.level = level
        self.careful = level == "hard"  # how the computers shop, in lookahead's copies too, whose level is easy
        self._asked = USER  # the seat whose choices come from outside; None in lookahead's copies
        # Round the table from the user's left; the guests sit at her sides.
        self.names = (USER, "guest1", CHARACTER, "guest2")[:2 + extras] if extras else SEATS
        self._seats = {name: _Seat() for name in self.names}
        self.places = {}  # where each side that is out, or won, came
        self.dealer = rng.choice(self.names)
        shared = [card(rank, suit) for suit in SUITS for rank in range(1, 14)]
        rng.shuffle(shared)
        dealt = self._order()
        for k in range(DECK_SIZE * len(self.names)):
            self._seats[dealt[k % len(dealt)]].deck.append(shared[k])
        self.round = 0
        self.turn = 0
        self.phase = "play"
        self.summary = False
        self.round_winner = None
        self.winner = None
        self.bought = []
        self._queue = []
        self._plan = []
        self._events = [{"type": "game_start", "dealer": self.dealer}]
        self._start_round()

    def choosing(self):
        if self.phase != "play":
            return []
        return [name for name, seat in self._seats.items() if seat.hp > 0 and not seat.stood]

    def act(self, action):
        user = self._seats[USER]
        if USER not in self.choosing() or user.pending is not None:
            raise IllegalAction("the user does not choose now")
        if action == HIT and not user.can_draw():
            raise IllegalAction("the user cannot draw")
        self._step()
        self._play_turn({USER: action})

    def advance(self):
        choosing = self.choosing()
        if not choosing or USER in choosing:
            raise IllegalAction("nothing to advance")
        self._step()
        self._play_turn({})

    def end_summary(self):
        if not self.summary:
            raise IllegalAction("no summary is up")
        self._step()
        self.summary = False
        if self.phase == "round_over":
            self._open_shop()
        else:
            for seat in self._seats.values():
                self._fold(seat)

    def shop(self, action, slot=None, choice=None):
        user = self._seats[USER]
        if action == PICK:
            if user.pending is None:
                raise IllegalAction("nothing waits for a pick")
            self._check_choice(choice)
            self._step()
            in_play = self.phase == "play"
            self._resolve(USER, choice)
            if in_play:
                self._drain()
        else:
            if self.phase != "shop" or user.visit.ready or user.pending is not None:
                raise IllegalAction(f"{action!r} is not a shop step now")
            self._check_shop(USER, action, slot)
            self._step()
            self._shop_action(USER, action, slot)
        self._tidy()

    def computer_step(self):
        shopping = self._shopping()
        if not shopping:
            raise IllegalAction("no computer is shopping")
        self._step()
        if shopping[0] == CHARACTER:
            self._character_step()
        else:
            for step in self._shop_steps(shopping[0]):
                self._purchase(shopping[0], step)
        self._tidy()

    def next_step_s(self):
        """Seconds until the computers' next shop step; None while none of them shops. Only she takes her time, and only
        while the user shops too."""
        shopping = self._shopping()
        if not shopping:
            return None
        return self._plan[0]["after_s"] if shopping[0] == CHARACTER and not self._seats[USER].visit.ready else 0.0

    def _shopping(self):
        """The computers still shopping, she last."""
        if self.phase != "shop":
            return []
        return [name for name in self.names if name not in SEATS and not self._seats[name].visit.ready] \
            + [CHARACTER] * (not self._seats[CHARACTER].visit.ready)

    def snapshot(self):
        choosing = self.choosing()
        user = self._seats[USER]
        if USER in choosing:
            legal = [] if user.pending is not None else [HIT, STAND] if user.can_draw() else [STAND]
        else:
            legal = [ADVANCE] if choosing else []
        pending = self._pending_view(user.pending)
        return {
            "level": self.level,
            "round": self.round,
            "turn": self.turn,
            "phase": self.phase,
            "dealer": self.dealer,
            "legal_actions": legal,
            "settle_shown_s": SETTLE_IN_S + SETTLE_COUNT_S,
            "settle_count_s": SETTLE_COUNT_S,
            "max_hp": MAX_HP,
            "hp_at_stake": _settle_row(self.round)[1],
            "sides": {name: self._side(name) for name in self.names},
            "user_place": self.places.get(USER),
            "places": dict(self.places),
            "shop": user.visit.view(user.relics) if self.phase == "shop" else None,
            "pending": pending,
            "round_winner": self.round_winner,
            "winner": self.winner,
            "decide_s": DECIDE_S if any(e["type"] in ("draw", "stand") and not e.get("forced") for e in self._events) else 0,
            "events": [dict(e) for e in self._events],
        }

    def _step(self):
        self._events, self.bought = [], []

    def _emit(self, event, at=None):
        if self.phase == "shop" and event.get("side") in self.names[1:] and event["type"] != "ready":
            return
        self._events.insert(len(self._events) if at is None else at, event)

    def _order(self):
        k = self.names.index(self.dealer)
        return [name for name in self.names[k:] + self.names[:k] if self._seats[name].hp > 0]

    def _start_round(self):
        if self.round:
            k = self.names.index(self.dealer)
            self.dealer = next(name for name in self.names[k + 1:] + self.names[:k + 1] if self._seats[name].hp > 0)
        self.round += 1
        self.turn = 1
        self.phase = "play"
        self.round_winner = None
        for seat in self._seats.values():
            self._fold(seat)
            seat.new_round()
        self._emit({"type": "round_start", "round": self.round, "dealer": self.dealer,
                    "hp_at_stake": _settle_row(self.round)[1]})
        for name in self._order():
            self._fire(name, "round_start")
        for seat in self._seats.values():
            self._rng.shuffle(seat.deck)
        self._queue = [("draw", name, True) for _draw in range(FORCED_DRAWS) for name in self._order()]
        self._queue.append(("dealt", None, None))
        self._drain()

    def _fold(self, seat):
        seat.deck = [c for c in seat.deck + seat.hand + seat.discards
                     if not c["temp"] and c not in seat.doomed]
        seat.hand, seat.discards, seat.doomed = [], [], []

    def _play_turn(self, choices):
        for name in self.choosing():
            if name not in choices:
                choices[name] = self._draw_or_stand(name) if self._seats[name].can_draw() else STAND
        self._queue = [("stand", name, None) if choices[name] == STAND else ("draw", name, False)
                       for name in self._order() if name in choices] + [("end", None, None)]
        self._drain()

    def _draw_or_stand(self, name):
        return lookahead.draw_or_stand(self, name) if self.level == "hard" \
            else character_policy.draw_or_stand(self._view(name))

    def _drain(self):
        while self._queue and self._seats[USER].pending is None:
            kind, name, flag = self._queue.pop(0)
            if kind == "stand":
                self._seats[name].stood = True
                self._emit({"type": "stand", "side": name})
            elif kind == "draw":
                self._draw(name, forced=flag)
            elif kind == "end":
                self.turn += 1
                if self.turn > TURN_LIMIT or not self.choosing():
                    self._settle()
            elif not self.choosing():
                self._settle()

    def _draw(self, name, forced):
        seat = self._seats[name]
        if not seat.deck:
            seat.stood = True
            self._emit({"type": "stand", "side": name, "forced": forced})
            return
        if relics.PEEK in seat.relics and len(seat.deck) >= relics.PEEK_DECK:
            self._emit({"type": "relic", "side": name, "relic": relics.PEEK, "effects": [{"type": "choose_draw", "value": 0}]})
            self._ask(name, {"kind": "peek", "offer": seat.deck[:relics.PEEK_CARDS], "forced": forced})
            return
        self._take(name, seat.deck.pop(0), forced)

    def _take(self, name, c, forced):
        seat = self._seats[name]
        seat.hand.append(c)
        seat.drawn.append(c)
        self._emit({"type": "draw", "side": name, "card": shown(c), "forced": forced})
        if c["enh"] == "gold":
            at = len(self._events)
            self._enhanced(name, c, "gold", self._gold(name, GOLD_CARD, "gold_card"), at)
        elif c["enh"] == "kingdom":
            self._enhanced(name, c, "cap", KINGDOM_CAP)
            seat.round_cap += KINGDOM_CAP
        self._fire(name, "draw", card=c)
        if c["enh"] == "rewind" and c in seat.hand:
            self._ask(name, {"kind": "rewind", "card": c})
            return
        self._check(name)

    def _enhanced(self, name, c, effect, value, at=None):
        """A drawn card's enhance takes effect once: told with the card as it came, which is plain from here on."""
        if value:
            self._emit({"type": "enhanced", "side": name, "card": shown(c), "effects": [{"type": effect, "value": value}]}, at)
        c["enh"] = None

    def _check(self, name):
        seat = self._seats[name]
        over = seat.points - seat.cap
        if over > 0 and not self._fire(name, "bust") and seat.points > seat.cap:
            seat.bust = seat.stood = True
            self._emit({"type": "bust", "side": name, "points": seat.points})
        elif over == 0 or over > 0 and seat.points == seat.cap:
            seat.stood = True
            self._emit({"type": "twenty_one", "side": name})

    def _discard(self, name, c):
        seat = self._seats[name]
        at = seat.hand.index(c)
        seat.discards.append(seat.hand.pop(at))
        self._emit({"type": "discard", "side": name, "card": shown(c), "at": at})

    def _settle(self):
        playing = self._order()
        for name in playing:
            self._fire(name, "settle")
        scores = {name: self._seats[name].points + self._extra(name) for name in playing if not self._seats[name].bust}
        top = max(scores.values(), default=None)
        first = [name for name, score in scores.items() if score == top]
        _, loss, *gold = _settle_row(self.round)
        lost = {}
        for name in playing:
            seat = self._seats[name]
            self._gold(name, gold[0 if name in first else 2 if seat.bust else 1], "settle")
            if name not in first:
                seat.lost = lost[name] = min(loss, seat.hp)
                seat.hp -= seat.lost
        self.round_winner = first[0] if len(first) == 1 else None
        self.phase = "round_over"
        self.summary = True
        self._emit({"type": "round_end", "round": self.round, "winner": self.round_winner, "hp_loss": lost})
        left = [name for name in playing if self._seats[name].hp > 0]
        self.places.update({name: len(left) + 1 for name in playing if name not in left})
        if len(left) == 1:
            self.places[left[0]] = 1
        if len(left) <= 1:
            self.phase = "game_over"
            self.winner = left[0] if left else None
            self._emit({"type": "game_end", "winner": self.winner})

    def _settled(self, name):
        """What name's hand would count if the round settled now."""
        seat = self._seats[name]
        return seat.points + self._extra(name) + sum(relics.PAYS[r](seat) for r in seat.relics if r in relics.PAYS)

    def _extra(self, name):
        return self._seats[name].extra + self._seats[name].round_extra

    def _gold(self, name, delta, reason):
        seat = self._seats[name]
        if delta > 0 and "R99" in seat.relics:
            return 0
        applied = max(delta, -seat.gold)
        if applied:
            seat.gold += applied
            self._emit({"type": "gold", "side": name, "delta": applied, "reason": reason})
        return applied

    def _heal(self, name, n):
        seat = self._seats[name]
        given = min(n, MAX_HP - seat.hp)
        seat.hp += given
        return given

    def _gain_card(self, name, c, at=None):
        deck = self._seats[name].deck
        deck.insert(len(deck) if at is None else at, c)
        self._fire(name, "card_gained", card=c)

    def _delete(self, name, c):
        seat = self._seats[name]
        if c in seat.hand:
            seat.doomed.append(c)
        else:
            (seat.deck if c in seat.deck else seat.discards).remove(c)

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
        saved = False
        handlers = _HANDLERS[trigger]
        for relic in [relic for relic in self._seats[name].relics if relic in handlers]:
            if only is not None and relic != only:
                continue
            fx = relics.Effects(self, name, relic, "settle" if trigger == "settle" else "relic")
            at = len(self._events)
            handlers[relic](fx, **kw)
            saved = saved or fx.saved
            if fx.effects:
                # Told before what it sets off, which its handler has already told.
                self._emit({"type": "relic", "side": name, "relic": relic, "effects": fx.effects}, at)
        return saved

    def _ask(self, name, pending):
        self._seats[name].pending = pending
        if name == self._asked:
            return
        self._resolve(name, character_policy.answer(self._view(name), self._pending_view(pending)))

    def _check_choice(self, choice):
        seat = self._seats[USER]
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
            seat.deck.remove(c)
            self._take(name, c, pending["forced"])
        elif kind == "rewind":
            if choice == "discard":
                self._discard(name, pending["card"])
            self._check(name)
        elif kind == "pack":
            if choice is not None:
                taken = dict(pending["offer"][choice])
                self._emit({"type": "card_gain", "side": name, "card": shown(taken)})
                self._gain_card(name, taken)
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
            self._emit({"type": "card_change", "side": name, "card": shown(old),
                        "to": None if new is None else shown(new)})

    def _open_shop(self):
        self.phase = "shop"
        for seat in self._seats.values():
            self._fold(seat)
            seat.new_round()
        self._emit({"type": "shop_start", "round": self.round})
        for name in self._order():
            self._fire(name, "shop_enter")
        for seat in self._seats.values():
            seat.visit = Visit(self._rng, self.round == 1, seat.relics, relics.POOL)
            seat.visit.ready = seat.hp == 0
        self._tidy()
        if self.level == "easy":  # a hard computer's step takes long: computer_step takes them one at a time
            for name in [name for name in self.names if name not in SEATS]:
                self._shop_out(name)
        if self.phase == "shop" and not self._seats[CHARACTER].visit.ready:
            self._plan = self._shop_steps(CHARACTER)
            if self._seats[USER].hp == 0 and self.level == "easy":
                self._her_rest()

    def _shop_steps(self, name):
        if self.level == "hard":
            return character_policy.timed([lookahead.shop_step(self, name)], self._rng)
        return character_policy.timed(character_policy.shop_plan(self._view(name)), self._rng)

    def _shop_out(self, name):
        while self.phase == "shop" and not self._seats[name].visit.ready:
            for step in character_policy.shop_plan(self._view(name)):
                self._purchase(name, step)

    def shop_choices(self, name):
        steps = [{"action": FINISH}, {"action": REFRESH}] + [{"action": BUY, "slot": k}
                                                             for k in range(len(self._seats[name].visit.slots))]
        return [step for step in steps if self._allows(name, step)]

    def _allows(self, name, step):
        try:
            self._check_shop(name, step["action"], step.get("slot"))
        except IllegalAction:
            return False
        return True

    def _tidy(self):
        if self.phase == "shop":
            for seat in self._seats.values():
                seat.deck.sort(key=_deck_order)

    def _check_shop(self, name, action, slot):
        seat = self._seats[name]
        visit = seat.visit
        if action in (BUY, LOCK):
            if not 0 <= slot < len(visit.slots) or visit.slots[slot]["sold"]:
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
                self._ask(name, {"kind": "pack", "pack": goods["id"], "offer": pack_offer(self._rng, goods["id"])})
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
            if name == USER and not self._seats[CHARACTER].visit.ready and self.level == "easy":
                self._her_rest()
            elif all(s.visit.ready for s in self._seats.values()):
                self._close_shop()

    def _purchase(self, name, step):
        if self._allows(name, step):
            self._shop_action(name, step["action"], step.get("slot"))

    def _character_step(self):
        step = self._plan.pop(0)
        self._purchase(CHARACTER, step)
        if self.phase == "shop" and not self._seats[CHARACTER].visit.ready \
                and (step["action"] == REFRESH or not self._plan):
            self._tidy()
            self._plan = self._shop_steps(CHARACTER)

    def _her_rest(self):
        while self.phase == "shop" and not self._seats[CHARACTER].visit.ready:
            self._character_step()

    def _close_shop(self):
        self._emit({"type": "shop_end"})
        for seat in self._seats.values():
            seat.visit = None
        self._plan = []
        self._start_round()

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
            "hp": seat.hp,
            "hp_lost": seat.lost,
            "deck_backs": [c["enh"] for c in reversed(seat.deck)],
            "deck_uids": [c["uid"] for c in reversed(seat.deck)],
            "discards": [shown(c) for c in seat.discards],
            "deck": [shown(c) for c in sorted(seat.deck + seat.hand + seat.discards, key=_deck_order)],
            "bust_pct": seat.bust_pct(),
            "pick_tip": seat.pick_tip(),
            "remaining": [shown(c) for c in sorted(seat.deck, key=_deck_order)],
            "gold": seat.gold,
            "relics": list(seat.relics),
            "relics_used": slots_used(seat.relics),
            "relic_slots": RELIC_SLOTS,
            "slotless_relics": sorted(SLOTLESS),
            "ready": seat.visit is not None and seat.visit.ready,
        }

    def _view(self, name):
        """What character_policy reads, which must not change the cards in it. top: the best score of another who stands,
        or who leads and more likely busts than not with one more card; playing: whether another may still draw."""
        seat = self._seats[name]
        side = {"hand": seat.hand, "open": seat._open(), "points": seat.points, "score_cap": seat.cap, "base_cap": seat.base_cap,
                "gold": seat.gold, "relics": seat.relics, "deck": seat.deck + seat.hand + seat.discards}
        score, top, playing = self._settled(name), -1, False
        for other in self._order() if self.phase == "play" else ():
            if other == name:
                continue
            rival = self._seats[other]
            theirs = self._settled(other)
            playing = playing or not rival.stood
            if not rival.bust and theirs > top and (rival.stood or theirs > score and rival.bust_pct() >= 50):
                top = theirs
        return {"side": side, "careful": self.careful, "score": score, "top": top, "playing": playing,
                "minimum": seat.minimum, "pile": seat.deck, "hand_cap": HAND_CAP,
                "used": [relic for relic, state in seat.state.items() if state["used"] == self.round],
                "shop": seat.visit.view(seat.relics) if seat.visit is not None else None}

    @staticmethod
    def _pending_view(pending):
        if pending is None:
            return None
        if pending["kind"] in ("peek", "pack"):
            return {**{key: pending[key] for key in ("kind", "pack") if key in pending}, "offer": [shown(c) for c in pending["offer"]]}
        if pending["kind"] == "rewind":
            return {"kind": "rewind", "card": shown(pending["card"])}
        if pending["kind"] == "change":
            return {**pending, "options": [option_view(option) for option in pending["options"]]}
        return dict(pending)
