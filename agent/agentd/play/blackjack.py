"""Twenty-one between the user and the character: the rules and the game state machine.

Each side draws from its own 52-card deck, shuffled again at the start of every round. Every turn both sides choose
at once whether to draw; the drawn cards are revealed one per side, starting with the dealer, and stay face up.
A side that stands draws no more this round; one over SCORE_CAP is bust. When neither side can draw, the round is
settled and the loser loses hp_loss(round) HP; the game ends when a side has no HP left.
Pure logic: the caller injects a random.Random, so the same seed plays the same game."""

USER, CHARACTER = "user", "character"
HIT, STAND, ADVANCE = "hit", "stand", "advance"
SUITS = ("spades", "hearts", "diamonds", "clubs")
SCORE_CAP = 21
MAX_HP = 10
STAND_AT = 17


class IllegalAction(ValueError):
    pass


def card_points(rank):
    """Ace 1, number cards their rank, J/Q/K 10."""
    return min(rank, 10)


def hand_points(hand):
    return sum(card_points(rank) for rank, _suit in hand)


def hp_loss(round_no):
    """HP the loser of round round_no loses."""
    return round_no


def character_action(hand):
    """The character's choice from her own (rank, suit) hand."""
    return HIT if hand_points(hand) < STAND_AT else STAND


class _Side:
    def __init__(self):
        self.hp = MAX_HP
        self.deck, self.hand, self.stood = [], [], False

    @property
    def points(self):
        return hand_points(self.hand)

    @property
    def busted(self):
        return self.points > SCORE_CAP

    @property
    def active(self):
        return not self.stood and self.points < SCORE_CAP


class Game:
    """One game. act() takes the user's choice for the current turn; advance() plays a turn the user sits out, or
    starts the next round. snapshot() is the JSON-ready state with the events of the last step."""

    def __init__(self, rng):
        self._rng = rng
        self._sides = {USER: _Side(), CHARACTER: _Side()}
        self.dealer = rng.choice((USER, CHARACTER))
        self.round = 0
        self.turn = 0
        self.phase = "play"
        self.round_winner = None
        self.winner = None
        self._events = [{"type": "game_start", "dealer": self.dealer}]
        self._start_round()

    def act(self, action):
        if action not in (HIT, STAND):
            raise IllegalAction(f"unknown action {action!r}")
        if self._to_move() != USER:
            raise IllegalAction("not the user's turn")
        self._events = []
        choices = {USER: action}
        if self._sides[CHARACTER].active:
            choices[CHARACTER] = character_action(self._sides[CHARACTER].hand)
        self._play_turn(choices)

    def advance(self):
        to_move = self._to_move()
        if to_move == CHARACTER:
            self._events = []
            self._play_turn({CHARACTER: character_action(self._sides[CHARACTER].hand)})
        elif self.phase == "round_over":
            self._events = []
            self._start_round()
        else:
            raise IllegalAction("nothing to advance")

    def snapshot(self):
        to_move = self._to_move()
        legal = [HIT, STAND] if to_move == USER else [ADVANCE] if to_move or self.phase == "round_over" else []
        return {
            "round": self.round,
            "turn": self.turn,
            "phase": self.phase,
            "dealer": self.dealer,
            "to_move": to_move,
            "legal_actions": legal,
            "score_cap": SCORE_CAP,
            "max_hp": MAX_HP,
            "hp_at_stake": hp_loss(self.round),
            "sides": {name: {
                "hand": [_card(c) for c in side.hand],
                "points": side.points,
                "busted": side.busted,
                "stood": side.stood,
                "hp": side.hp,
                "deck_count": len(side.deck),
            } for name, side in self._sides.items()},
            "round_winner": self.round_winner,
            "winner": self.winner,
            "events": [dict(e, card=_card(e["card"])) if "card" in e else dict(e) for e in self._events],
        }

    def _to_move(self):
        if self.phase != "play":
            return None
        if self._sides[USER].active:
            return USER
        return CHARACTER if self._sides[CHARACTER].active else None

    def _start_round(self):
        self.round += 1
        self.turn = 1
        self.phase = "play"
        self.round_winner = None
        for name in (USER, CHARACTER):
            side = self._sides[name]
            side.deck = [(rank, suit) for suit in SUITS for rank in range(1, 14)]
            self._rng.shuffle(side.deck)
            side.hand, side.stood = [], False
        self._events.append({"type": "round_start", "round": self.round, "hp_at_stake": hp_loss(self.round)})

    def _play_turn(self, choices):
        other = CHARACTER if self.dealer == USER else USER
        for name in (self.dealer, other):
            if name not in choices:
                continue
            side = self._sides[name]
            if choices[name] == STAND:
                side.stood = True
                self._events.append({"type": "stand", "side": name})
                continue
            card = side.deck.pop(0)
            side.hand.append(card)
            self._events += [{"type": "hit", "side": name}, {"type": "deal", "side": name, "card": card}]
            if side.busted:
                self._events.append({"type": "bust", "side": name, "points": side.points})
            elif side.points == SCORE_CAP:
                self._events.append({"type": "twenty_one", "side": name})
        self.turn += 1
        if not any(side.active for side in self._sides.values()):
            self._settle()

    def _settle(self):
        user, character = self._sides[USER], self._sides[CHARACTER]
        if user.busted != character.busted:
            winner = CHARACTER if user.busted else USER
        elif user.busted or user.points == character.points:
            winner = None
        else:
            winner = USER if user.points > character.points else CHARACTER
        loss = 0
        if winner:
            loser = self._sides[CHARACTER if winner == USER else USER]
            loss = min(hp_loss(self.round), loser.hp)
            loser.hp -= loss
        self.round_winner = winner
        self.phase = "round_over"
        self._events.append({"type": "round_end", "round": self.round, "winner": winner, "hp_loss": loss})
        if winner and self._sides[CHARACTER if winner == USER else USER].hp == 0:
            self.phase = "game_over"
            self.winner = winner
            self._events.append({"type": "game_end", "winner": winner})


def _card(card):
    rank, suit = card
    return {"rank": rank, "suit": suit, "face_up": True}
