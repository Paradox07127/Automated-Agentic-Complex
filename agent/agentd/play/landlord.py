"""Three seats. Card ids 0..51 are groups of four from 3 through 2, then the two jokers."""
from collections import Counter
from dataclasses import dataclass
from itertools import combinations

from play.blackjack import IllegalAction


def rank(card):
    return card // 4 if card < 52 else card - 39


@dataclass(frozen=True)
class Move:
    kind: str
    high: int
    cards: tuple

    def beats(self, other):
        if other is None:
            return True
        if self.kind == other.kind:
            return len(self.cards) == len(other.cards) and self.high > other.high
        return self.kind == "rocket" or self.kind == "bomb" and other.kind != "rocket"


def moves(hand):
    """One representative per choice of ranks. Suits never affect a comparison."""
    groups = {}
    for card in sorted(hand):
        groups.setdefault(rank(card), []).append(card)
    if 13 in groups and 14 in groups:
        yield Move("rocket", 14, (52, 53))
    for r, group in groups.items():
        for n, kind in enumerate(("single", "pair", "triple", "bomb"), 1):
            if len(group) < n:
                break
            body = tuple(group[:n])
            yield Move(kind, r, body)
            if n >= 3:
                for size, wing in ((1, "single"), (2, "pair")):
                    options = [g[:size] for k, g in groups.items() if k != r and len(g) >= size]
                    for parts in combinations(options, n - 2):
                        yield Move(kind + "_" + wing, r, body + tuple(c for part in parts for c in part))
    for copies, minimum, kind in ((1, 5, "straight"), (2, 3, "pairs"), (3, 2, "plane")):
        for start in groups:
            body = ()
            for end in range(start, 12):  # A is the last rank allowed in a run.
                if len(groups.get(end, ())) < copies:
                    break
                body += tuple(groups[end][:copies])
                span = end - start + 1
                if span < minimum:
                    continue
                yield Move(kind, end, body)
                if copies != 3:
                    continue
                rest = [g for k, g in groups.items() if not start <= k <= end]
                for size, wing in ((1, "single"), (2, "pair")):
                    # A pair may supply two singles. Pair wings must have distinct ranks.
                    options = [g[:size] for g in rest if len(g) >= size]
                    if size == 1:
                        options = [[c] for g in rest for c in g]
                    seen = set()
                    for parts in combinations(options, span):
                        tail = tuple(c for part in parts for c in part)
                        key = tuple(map(rank, tail))
                        if key not in seen:
                            seen.add(key)
                            yield Move("plane_" + wing, end, body + tail)


def _mask(cards):
    # Each rank occupies a nibble. The high bit is free for parallel subtraction with borrow detection.
    return sum(1 << (4 * rank(c)) for c in cards)


def _partitions(options):
    """Exact minimum combination search on one hand. Every partition uses its lowest rank once or more."""
    groups = [[] for _ in range(15)]
    for m in options:
        mask = _mask(m.cards)
        groups[min(map(rank, m.cards))].append(mask)
    for group in groups:
        group.sort(reverse=True)
    best = {0: 0}
    guard = 0x888888888888888

    def minimum(state):
        if state not in best:
            low = ((state & -state).bit_length() - 1) // 4
            size = 21
            for take in groups[low]:
                diff = (state | guard) - take
                if diff & guard != guard:
                    continue
                size = min(size, 1 + minimum(diff ^ guard))
                if size == 1:
                    break
            best[state] = size
        return best[state]

    return minimum


def ordered(hand, target, *, enemies=(), partner=None, played=()):
    """Rank legal actions using only public observations and the acting seat's own hand."""
    patterns = list(moves(hand))
    legal = [m for m in patterns if m.beats(target)]
    if len(legal) < 2:
        return legal
    minimum = _partitions(patterns)
    state = _mask(hand)
    count = Counter(map(rank, hand))
    unseen = Counter(map(rank, set(range(54)).difference(hand, played)))
    last_single = 1 in enemies
    last_pair = 2 in enemies
    high = max(unseen, default=-1)

    def cost(move):
        used = Counter(map(rank, move.cards))
        bomb = move.kind in ("bomb", "rocket")
        split = any(count[k] == 4 and used[k] < 4 for k in used) or (
            52 in hand and 53 in hand and (52 in move.cards) != (53 in move.cards))
        left = minimum(state - _mask(move.cards))
        # Retain control for a two-play finish. When blocking a last single, avoid feeding a low single.
        control = move.kind == "rocket" or move.kind == "single" and move.high >= high
        danger = (last_single and move.kind == "single" or last_pair and move.kind == "pair") and not control
        feed = not target and not last_single and partner == 1 and move.kind == "single"
        value = -move.high if danger else move.high
        return (left != 0, not (left == 1 and control), danger, not feed, left + split + 0.5 * bomb,
                bomb, split, value, sum(map(rank, move.cards)))

    return sorted(legal, key=cost)


class Lobby:
    def __init__(self, rng):
        self.phase = "lobby"

    def snapshot(self):
        return {"mode": "lobby", "phase": self.phase}


class Landlord:
    def __init__(self, rng):
        self.rng = rng
        self.deal = 0
        self._deal()

    def _deal(self):
        self.deal += 1
        deck = list(range(54))
        self.rng.shuffle(deck)
        self.hands = [sorted(deck[i:51:3], reverse=True) for i in range(3)]
        self.kitty = deck[51:]
        self.phase = "bid"
        self.turn = self.rng.randrange(3)
        self.bidder = self.first = self.landlord = self.winner = None
        self.bids = 0
        self.lead = self.target = None
        self.history = []

    def _bid(self, yes):
        if yes:
            if self.first is None:
                self.first = self.turn
            self.bidder = self.turn
        self.bids += 1
        if self.bids < 3:
            self.turn = (self.turn + 1) % 3
        elif self.bidder is None:
            self._deal()
        elif self.bids == 3 and self.first != self.bidder:
            self.turn = self.first  # one last chance for the original caller
        else:
            self.landlord = self.turn = self.bidder
            self.hands[self.turn] = sorted(self.hands[self.turn] + self.kitty, reverse=True)
            self.phase = "trick"

    def _play(self, move):
        if move:
            self.lead, self.target = self.turn, move
            hand = self.hands[self.turn]
            for c in move.cards:
                hand.remove(c)
            if not hand:
                self.phase = "game_over"
                self.winner = self.turn
                return
        self.turn = (self.turn + 1) % 3
        if self.turn == self.lead:
            self.target = self.lead = None

    def step(self, action, cards=()):
        if self.phase == "game_over" or len(set(cards)) != len(cards):
            raise IllegalAction()
        row = {"seat": self.turn, "action": action, "cards": list(cards)}
        if self.phase == "bid" and action in ("call", "decline") and not cards:
            self.history.append(row)
            self._bid(action == "call")
            return
        if self.phase != "trick":
            raise IllegalAction()
        move = None
        if action == "play":
            hand = self.hands[self.turn]
            if not cards or not set(cards).issubset(hand):
                raise IllegalAction()
            move = next((m for m in moves(cards) if len(m.cards) == len(cards) and m.beats(self.target)), None)
            if move is None:
                raise IllegalAction()
            row.update(kind=move.kind, cards=list(move.cards))
        elif action != "pass" or cards or not self.target:
            raise IllegalAction()
        self.history.append(row)
        self._play(move)

    def options(self):
        opponents, partner = [], None
        for i, cards in enumerate(self.hands):
            if i != self.turn:
                if self.landlord in (i, self.turn):
                    opponents.append(len(cards))
                else:
                    partner = len(cards)
        return ordered(self.hands[self.turn], self.target, enemies=opponents, partner=partner,
                       played=(c for row in self.history for c in row["cards"]))

    def computer(self):
        # Only this seat's hand and public information are available to the policy.
        hand = self.hands[self.turn]
        if self.phase == "bid":
            counts = Counter(map(rank, hand))
            power = 4 * counts[14] + 3 * counts[13] + 2 * counts[12] + counts[11] + 4 * list(counts.values()).count(4)
            self.step("call" if power >= (9 if self.bidder is not None else 6) else "decline")
            return
        options = self.options()
        teammate = self.lead is not None and self.landlord not in (self.lead, self.turn)
        if not options or teammate and len(options[0].cards) < len(hand):
            self.step("pass")
        else:
            self.step("play", options[0].cards)

    def snapshot(self):
        hints = []
        if self.phase == "trick" and self.turn == 0:
            hints = [list(m.cards) for m in self.options()]
        return {"mode": "landlord", "phase": self.phase, "deal": self.deal, "turn": self.turn,
                "landlord": self.landlord, "bidder": self.bidder, "winner": self.winner,
                "kitty": self.kitty[:] if self.landlord is not None else [],
                "hand": self.hands[0][:], "counts": list(map(len, self.hands)),
                "lead": self.lead, "target": list(self.target.cards) if self.target else [],
                "history": self.history[-3:], "hints": hints}
