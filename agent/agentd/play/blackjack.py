"""Twenty-one between the user and the character as the game's 巫数乱斗 plays it, without its relics and shop: the rules
and the game state machine.

At the game's start one shuffled 52-card deck is dealt out, DECK_SIZE cards to each seat, one at a time round the seats;
that deck is the seat's own for the whole game and nobody deals after. Every round each seat's deck is shuffled and each
seat draws FORCED_DRAWS cards from it; then each turn every seat still in the round chooses at once whether to draw, and the
choices are revealed seat by seat from the dealer, who only sets that order and moves on one seat each round. A seat that
stands draws no more this round; one over its own cap is bust and stands. When nobody still chooses, the round is settled:
every seat but the first place (ties all count as first; a bust seat never is) loses hp_loss(round) HP. A seat at 0 HP is
out, and the game ends when at most one is left. The hands go back to their owners' decks as the next round starts.
Pure logic: the caller injects a random.Random, so the same seed plays the same game, and keeps a choice's time limit
(CHOICE_S, then time_out())."""

USER, CHARACTER = "user", "character"
SEATS = (USER, CHARACTER)  # round the table: the order of the deal and of a turn's reveal from the dealer
HIT, STAND, ADVANCE = "hit", "stand", "advance"
SUITS = ("spades", "hearts", "diamonds", "clubs")
SCORE_CAP = 21  # a seat's cap unless something raises its own
MAX_HP = 10  # CardGameBlackjackConst.initialHp
DECK_SIZE = 10
FORCED_DRAWS = 1  # the game's count is the server's; one is ours
CHOICE_S = 15  # seconds a choice waits before the seat stands; the game's limit is the server's
STAND_AT = 17
HP_LOSS = ((1, 1), (2, 2), (4, 3))  # CardGameBlackjackRoundSettleTable: (from round, HP every seat but the first loses)


class IllegalAction(ValueError):
    pass


def card_points(rank):
    """Ace 1 (hand_points counts it 11 where that is better), number cards their rank, J/Q/K 10."""
    return min(rank, 10)


def hand_points(hand, cap=SCORE_CAP):
    """The (rank, suit) hand's points: each ace counts 11 instead of 1 while the sum stays at or under cap."""
    points = sum(card_points(rank) for rank, _suit in hand)
    for _ace in range(sum(rank == 1 for rank, _suit in hand)):
        if points + 10 > cap:
            break
        points += 10
    return points


def hp_loss(round_no):
    """HP every seat but the first place loses in round round_no."""
    return next(loss for first, loss in reversed(HP_LOSS) if round_no >= first)


def character_action(hand, cap=SCORE_CAP):
    """The character's choice from her own (rank, suit) hand under her cap."""
    return HIT if hand_points(hand, cap) < STAND_AT else STAND


class _Seat:
    def __init__(self):
        self.hp, self.cap = MAX_HP, SCORE_CAP
        self.deck, self.hand, self.stood = [], [], False
        self.lost = 0  # HP the settled round took

    @property
    def points(self):
        return hand_points(self.hand, self.cap)

    @property
    def busted(self):
        return self.points > self.cap


class Game:
    """One game. act() takes the user's choice for the current turn and time_out() stands for the user; advance() plays a
    turn the user sits out, or starts the next round. snapshot() is the JSON-ready state with the events of the last step."""

    def __init__(self, rng):
        self._rng = rng
        self._seats = {name: _Seat() for name in SEATS}
        shared = [(rank, suit) for suit in SUITS for rank in range(1, 14)]
        rng.shuffle(shared)
        for k in range(DECK_SIZE * len(SEATS)):
            self._seats[SEATS[k % len(SEATS)]].deck.append(shared[k])
        self.dealer = rng.choice(SEATS)
        self.round = 0
        self.turn = 0
        self.phase = "play"
        self.round_winner = None
        self.winner = None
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
        if USER not in self.choosing():
            raise IllegalAction("the user does not choose now")
        if action == HIT and not self._seats[USER].deck:
            raise IllegalAction("the user's deck is empty")
        self._events = []
        self._play_turn({USER: action})

    def time_out(self):
        if USER not in self.choosing():
            raise IllegalAction("the user does not choose now")
        self._events = []
        self._play_turn({USER: STAND}, timeout=True)

    def advance(self):
        choosing = self.choosing()
        if choosing and USER not in choosing:
            self._events = []
            self._play_turn({})
        elif self.phase == "round_over":
            self._events = []
            self._start_round()
        else:
            raise IllegalAction("nothing to advance")

    def snapshot(self):
        choosing = self.choosing()
        if USER in choosing:
            legal = [HIT, STAND] if self._seats[USER].deck else [STAND]
        else:
            legal = [ADVANCE] if choosing or self.phase == "round_over" else []
        return {
            "round": self.round,
            "turn": self.turn,
            "phase": self.phase,
            "dealer": self.dealer,
            "to_move": USER if USER in choosing else CHARACTER if choosing else None,
            "legal_actions": legal,
            "choice_s": CHOICE_S,
            "max_hp": MAX_HP,
            "hp_at_stake": hp_loss(self.round),
            "sides": {name: {
                "hand": [_card(c) for c in seat.hand],
                "points": seat.points,
                "score_cap": seat.cap,
                "busted": seat.busted,
                "stood": seat.stood,
                "hp": seat.hp,
                "hp_lost": seat.lost,
                "deck_count": len(seat.deck),
            } for name, seat in self._seats.items()},
            "round_winner": self.round_winner,
            "winner": self.winner,
            "events": [dict(e, card=_card(e["card"])) if "card" in e else dict(e) for e in self._events],
        }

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
            seat.deck += seat.hand
            seat.hand, seat.stood, seat.lost = [], False, 0
            self._rng.shuffle(seat.deck)
        self._events.append({"type": "round_start", "round": self.round, "dealer": self.dealer,
                             "hp_at_stake": hp_loss(self.round)})
        for _draw in range(FORCED_DRAWS):
            for name in self._order():
                self._draw(name, forced=True)

    def _play_turn(self, choices, timeout=False):
        """choices: the user's, when the user chooses; every other seat that chooses picks its own now."""
        for name in self.choosing():
            if name not in choices:
                seat = self._seats[name]
                choices[name] = character_action(seat.hand, seat.cap) if seat.deck else STAND
        for name in self._order():
            if name not in choices:
                continue
            if choices[name] == STAND:
                self._seats[name].stood = True
                self._events.append({"type": "stand", "side": name, "timeout": timeout and name == USER})
            else:
                self._draw(name, forced=False)
        self.turn += 1
        if not self.choosing():
            self._settle()

    def _draw(self, name, forced):
        seat = self._seats[name]
        card = seat.deck.pop(0)
        seat.hand.append(card)
        self._events.append({"type": "draw", "side": name, "card": card, "forced": forced})
        if seat.busted:
            seat.stood = True
            self._events.append({"type": "bust", "side": name, "points": seat.points})
        elif seat.points == seat.cap:
            seat.stood = True
            self._events.append({"type": "twenty_one", "side": name})

    def _settle(self):
        playing = self._order()
        scores = {name: self._seats[name].points for name in playing if not self._seats[name].busted}
        top = max(scores.values(), default=None)
        first = [name for name, points in scores.items() if points == top]
        loss, lost = hp_loss(self.round), {}
        for name in playing:
            if name not in first:
                seat = self._seats[name]
                seat.lost = lost[name] = min(loss, seat.hp)
                seat.hp -= seat.lost
        self.round_winner = first[0] if len(first) == 1 else None
        self.phase = "round_over"
        self._events.append({"type": "round_end", "round": self.round, "winner": self.round_winner, "hp_loss": lost})
        left = [name for name in playing if self._seats[name].hp > 0]
        if len(left) <= 1:
            self.phase = "game_over"
            self.winner = left[0] if left else None
            self._events.append({"type": "game_end", "winner": self.winner})


def _card(card):
    rank, suit = card
    return {"rank": rank, "suit": suit, "face_up": True}
