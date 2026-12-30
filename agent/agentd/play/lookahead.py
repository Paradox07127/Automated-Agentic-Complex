"""The hard computer of twenty-one: plays each choice on in copies of the game, by character_policy's rules, and leaves
what the rules do for a choice that does better. A copy knows only what the seat sees: the order of the piles and the
other seats' shelves are drawn anew."""
import copy
import math
import pickle
import random
from statistics import fmean, pstdev

from play import character_policy
from play.shop import HIT, STAND, Visit

DRAW_GAMES = 64
SHOP_GAMES = 32
PLAY_ROUNDS = 30  # a copy that lasts longer counts as a draw: with both piles empty nobody loses any more
GOLD_HP = 0.05  # HP that one gold is worth at a round's end


def _copies(game, name, n):
    state = {**vars(game), "_rng": None, "_events": [], "_plan": [], "level": "easy", "_asked": None}
    blob = pickle.dumps(state, pickle.HIGHEST_PROTOCOL)
    seeds = [game._rng.getrandbits(32) for _ in range(n)]

    def make(k):
        new, rng = copy.copy(game), random.Random(seeds[k])
        vars(new).update(pickle.loads(blob), _rng=rng)
        for other, seat in new._seats.items():
            if seat.pending is not None and seat.pending["kind"] == "suit":  # what its blessing does needs one
                new._resolve(other, character_policy.answer(new._view(other), seat.pending))
            seat.pending = None
            if new.phase == "play":
                rng.shuffle(seat.deck)
            elif other != name and not seat.visit.ready:
                seat.visit = Visit(rng, new.round == 1, seat.relics)
        return new
    return make


def _best(rule, choices, value, games):
    """rule, what the rules do, unless another choice leads it by more than the error of that lead, by the mean of
    value(choice, k) over the games k. After each quarter those behind by as much leave, and the worse half of the rest."""
    base, values, leads = [], {at: [] for at, choice in enumerate(choices) if choice != rule}, {}
    if not values:
        return rule
    for k in range(games):
        base.append(value(rule, k))
        for at in values:
            values[at].append(value(choices[at], k))
        if (k + 1) % (games // 4) == 0:
            gains = {at: [a - b for a, b in zip(got, base)] for at, got in values.items()}
            leads = {at: (fmean(gain), pstdev(gain) / math.sqrt(k + 1)) for at, gain in gains.items()}
            left = sorted((at for at, (lead, error) in leads.items() if lead + error > 0), key=lambda at: -leads[at][0])
            values = {at: values[at] for at in left[:(len(left) + 1) // 2]}
            if not values:
                return rule
    at = next(iter(values))
    return choices[at] if leads[at][0] > leads[at][1] else rule


def draw_or_stand(game, name):
    make = _copies(game, name, DRAW_GAMES)

    def lead(choice, k):
        new = make(k)
        new._play_turn({name: choice})
        while new.phase == "play":
            new._play_turn({})
        worth = {other: seat.hp + GOLD_HP * seat.gold for other, seat in new._seats.items()}
        mine = worth.pop(name)
        return mine - sum(worth.values()) / len(worth)
    return _best(character_policy.draw_or_stand(game._view(name)), (HIT, STAND), lead, DRAW_GAMES)


def shop_step(game, name):
    make, last = _copies(game, name, SHOP_GAMES), game.round + PLAY_ROUNDS

    def won(step, k):
        new = make(k)
        seed = new._rng.getrandbits(32)
        new._rng.seed(_shopping(new, name, seed))  # a finish may deal the next round at once
        new._purchase(name, step)
        return _won(new, name, seed, last)
    return _best(character_policy.shop_plan(game._view(name))[0], game.shop_choices(name), won, SHOP_GAMES)


def _shopping(game, name, seed):
    """The seed of name's shopping in this round."""
    return seed + 8 * game.round + 1 + game.names[::-1].index(name)


def _won(game, name, seed, last):
    """last: the round that is not played any more. Each round and each seat's shopping draws from a seed of its own: one
    seat's choices leave the others their luck, and fewer games tell two choices apart."""
    while game.phase != "game_over" and game._seats[name].hp > 0 and game.round < last:
        if game.summary:
            game._rng.seed(seed + 8 * game.round)
            game.end_summary()
        elif game.phase == "play":
            game._play_turn({})
        else:
            # the user last: their finish runs her plan, which a copy lacks
            for other in reversed(game.names):
                game._rng.seed(_shopping(game, other, seed))
                game._shop_out(other)
    return game.winner == name or 0.5 * (game.winner is None and (game.phase == "game_over" or game.round == last))
