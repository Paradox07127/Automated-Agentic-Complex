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
    """One representative per choice of ranks. Suits never affect a comparison. Wings all differ in rank."""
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
                for size, wing in ((1, "single"), (2, "pair")):
                    options = [g[:size] for k, g in groups.items() if not start <= k <= end and len(g) >= size]
                    for parts in combinations(options, span):
                        yield Move("plane_" + wing, end, body + tuple(c for part in parts for c in part))


# The game's order of what its hint offers to lead with.
LEADS = ("single", "pair", "triple", "triple_single", "triple_pair", "straight", "pairs", "plane", "plane_single", "plane_pair",
         "bomb_single", "bomb_pair", "bomb", "rocket")


def hints(hand, target):
    """The game's hints in its order: every play that beats target and takes no card out of a bomb."""
    fours = {r for r, n in Counter(map(rank, hand)).items() if n == 4}

    def order(m):
        kind = LEADS.index(m.kind) if target is None or m.kind != target.kind else -1
        return kind, m.high, len(m.cards), tuple(map(rank, m.cards))

    return sorted((m for m in moves(hand) if m.beats(target) and (m.kind == "bomb" or fours.isdisjoint(map(rank, m.cards)))),
                  key=order)


def _mask(cards):
    # Each rank occupies a nibble. The high bit is free for parallel subtraction with borrow detection.
    return sum(1 << (4 * rank(c)) for c in cards)


def _partitions(options, free=()):
    """Exact minimum combination search on one hand; the plays of free do not count. Every partition uses its lowest
    rank once or more."""
    groups = [[] for _ in range(15)]
    for m in options:
        mask = _mask(m.cards)
        groups[min(map(rank, m.cards))].append((mask, m not in free))
    for group in groups:
        group.sort(reverse=True)
    best = {0: 0}
    guard = 0x888888888888888

    def minimum(state):
        if state not in best:
            low = ((state & -state).bit_length() - 1) // 4
            size = 21
            for take, counts in groups[low]:
                diff = (state | guard) - take
                if diff & guard != guard:
                    continue
                size = min(size, counts + minimum(diff ^ guard))
                if size == (0 if free else 1):
                    break
            best[state] = size
        return best[state]

    return minimum


def _beatable(move, unseen, size):
    """Whether size cards out of unseen, a count of each rank, can hold a play that beats move."""
    if move.kind == "rocket":
        return False
    if size > 1 and unseen[13] and unseen[14]:
        return True
    bomb = move.kind == "bomb"
    if size > 3 and any(unseen[r] == 4 and (not bomb or r > move.high) for r in range(13)):
        return True
    if bomb or size < len(move.cards):
        return False
    body = Counter(map(rank, move.cards))
    copies = body[move.high]
    run = move.kind.split("_")[0] in ("straight", "pairs", "plane")
    span = next(n for n in range(1, 13) if body[move.high - n] < copies) if run else 1
    wings = [n for r, n in body.items() if not move.high - span < r <= move.high]
    return any(all(unseen[r] >= copies for r in range(end - span + 1, end + 1))
               and sum(n >= min(wings, default=0) for r, n in unseen.items() if not end - span < r <= end) >= len(wings)
               for end in range(move.high + 1, 12 if run else 15))


def certain(hand, legal, *, enemies, played):
    """The plays of legal that empty the hand, or that no enemy can beat and that leave one which empties with one
    beatable play at most."""
    unseen, size = Counter(map(rank, set(range(54)).difference(hand, played))), max(enemies)
    patterns = list(moves(hand))
    safe = {m for m in patterns if not _beatable(m, unseen, size)}
    beatable, state = _partitions(patterns, safe), _mask(hand)
    return [m for m in legal if len(m.cards) == len(hand) or m in safe and beatable(state - _mask(m.cards)) <= 1]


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
        # Of leads that leave as few plays, the longest one without a two or a joker.
        lead = () if target else (max(used) >= 12, -len(move.cards))
        return (left != 0, not (left == 1 and control), danger, not feed, left + split + 0.5 * bomb,
                bomb, split, *lead, value, sum(map(rank, move.cards)))

    return sorted(legal, key=cost)


class InvalidPattern(IllegalAction):
    code = "invalid_pattern"


class CannotBeat(IllegalAction):
    code = "cannot_beat"


class Lobby:
    def __init__(self, rng):
        self.phase = "lobby"

    def snapshot(self):
        return {"mode": "lobby", "phase": self.phase}


class Landlord:
    def __init__(self, rng, level):
        """level: how the seats other than the user's play a trick, easy or hard."""
        self.rng = rng
        self.level = level
        self.deal = 0
        self._deal(rng.randrange(3))

    def _after(self, seat):
        """The user, the guest on their left, the character."""
        return (seat + 2) % 3

    def _deal(self, first):
        self.deal += 1
        deck = list(range(54))
        self.rng.shuffle(deck)
        self.hands = [sorted(deck[i:51:3], reverse=True) for i in range(3)]
        self.kitty = deck[51:]
        self.phase = "bid"
        self.turn = self.first = first
        self.bidder = self.landlord = self.winner = None
        self.bids, self.declined = [0, 0, 0], set()
        self.lead = self.target = None
        self.history = []

    def _bid(self, yes):
        """Two rounds at most: a seat's second bid takes it, as does a bid no other seat is left to answer."""
        if yes:
            self.bids[self.turn] += 1
            self.bidder = self.turn
        else:
            self.declined.add(self.turn)
        following = self._after(self.turn)
        left = [seat for seat in (following, self._after(following), self.turn) if seat not in self.declined]
        if not left:
            self._deal(self._after(self.first))
        elif self.bids[self.turn] == 2 or left == [self.bidder]:
            self.landlord = self.turn = self.bidder
            self.hands[self.turn] = sorted(self.hands[self.turn] + self.kitty, reverse=True)
            self.phase = "trick"
        else:
            self.turn = left[0]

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
        self.turn = self._after(self.turn)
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
            readings = [m for m in moves(cards) if len(m.cards) == len(cards)]
            if not readings:
                raise InvalidPattern()
            move = next((m for m in readings if m.beats(self.target)), None)
            if move is None:
                raise CannotBeat()
            row.update(kind=move.kind, cards=list(move.cards))
        elif action != "pass" or cards or not self.target:
            raise IllegalAction()
        self.history.append(row)
        self._play(move)

    def options(self):
        """What the rules would play, best first, and which of it wins for certain."""
        opponents, partner = [], None
        for i, cards in enumerate(self.hands):
            if i != self.turn:
                if self.landlord in (i, self.turn):
                    opponents.append(len(cards))
                else:
                    partner = len(cards)
        hand, played = self.hands[self.turn], [c for row in self.history for c in row["cards"]]
        plays = ordered(hand, self.target, enemies=opponents, partner=partner, played=played)
        return plays, certain(hand, plays, enemies=opponents, played=played)

    def computer(self):
        # Only this seat's hand and public information are available to the policy.
        hand = self.hands[self.turn]
        if self.phase == "bid":
            counts = Counter(map(rank, hand))
            power = 4 * counts[14] + 3 * counts[13] + 2 * counts[12] + counts[11] + 4 * list(counts.values()).count(4)
            self.step("call" if power >= (9 if self.bidder is not None else 6) else "decline")
            return
        if self.level == "hard":
            self._best()
            return
        options, wins = self.options()
        teammate = self.lead is not None and self.landlord not in (self.lead, self.turn)
        landlord_next = self._after(self.turn) == self.landlord
        threat = landlord_next and self.target and len(self.hands[self.landlord]) == len(self.target.cards)
        if wins:
            self.step("play", wins[0].cards)
        elif not options or teammate and not threat and len(options[0].cards) < len(hand):
            self.step("pass")
        else:
            self.step("play", options[0].cards)

    def _best(self):
        from play.landlord_net import chances  # not at module level: numpy slows agentd's start
        me, hand = self.turn, self.hands[self.turn]
        plays = [m.cards for m in moves(hand) if m.beats(self.target)] + ([()] if self.target else [])
        choice = next((k for k, cards in enumerate(plays) if len(cards) == len(hand)), 0)
        if len(plays) > 1 and len(plays[choice]) < len(hand):
            tricks = [row for row in self.history if row["action"] in ("play", "pass")]
            role = "landlord" if me == self.landlord else "down" if me == self._after(self.landlord) else "up"
            # The network sees the kitty shrink by rank as the landlord plays, whichever card of the rank it was.
            kitty = Counter(map(rank, self.kitty)) - Counter(rank(c) for row in tricks if row["seat"] == self.landlord
                                                             for c in row["cards"])
            choice = chances(role, [list(map(rank, cards)) for cards in plays], list(map(rank, hand)),
                          [rank(c) for seat, cards in enumerate(self.hands) if seat != me for c in cards],
                          [[rank(c) for row in tricks if row["seat"] == seat for c in row["cards"]]
                           for seat in (me, (me + 1) % 3, (me + 2) % 3)],
                          list(kitty.elements()), [list(map(rank, row["cards"])) for row in tricks]).argmax()
        self.step("play", plays[choice]) if plays[choice] else self.step("pass")

    def snapshot(self):
        mine = self.phase == "trick" and self.turn == 0
        return {"mode": "landlord", "level": self.level, "phase": self.phase, "deal": self.deal, "turn": self.turn,
                "landlord": self.landlord, "bidder": self.bidder, "winner": self.winner,
                "kitty": self.kitty[:] if self.landlord is not None else [],
                "hand": self.hands[0][:], "counts": list(map(len, self.hands)),
                "lead": self.lead, "target": list(self.target.cards) if self.target else [],
                "history": self.history[-3:], "playable": mine and any(m.beats(self.target) for m in moves(self.hands[0])),
                "hints": [list(m.cards) for m in hints(self.hands[0], self.target)] if mine else []}
