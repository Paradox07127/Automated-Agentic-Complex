"""The hard computer of twenty-one: plays each choice on in copies of the game, by character_policy's rules, and takes the
best. A copy knows only what the seat sees: the order of the piles and the other seats' shelves are drawn anew."""
import copy
import pickle
import random

from play import relics
from play.shop import HIT, STAND, Visit

DRAW_GAMES = 24
SHOP_GAMES = 32
GOLD_HP = 0.05  # HP that one gold is worth at a round's end


def _copies(game, name, n):
    state = {**vars(game), "_rng": None, "_events": [], "_plan": [], "level": "easy", "_asked": None}
    blob = pickle.dumps(state, pickle.HIGHEST_PROTOCOL)
    seeds = [game._rng.getrandbits(32) for _ in range(n)]

    def make(k):
        new, rng = copy.copy(game), random.Random(seeds[k])
        vars(new).update(pickle.loads(blob), _rng=rng)
        for other, seat in new._seats.items():
            seat.pending = None
            if new.phase == "play":
                rng.shuffle(seat.deck)
            elif other != name and not seat.visit.ready:
                seat.visit = Visit(rng, new.round == 1, seat.relics, relics.POOL)
        return new
    return make


def _best(choices, value, games):
    """The choice of the highest total value(choice, k) over the games k; the worse half leaves after each quarter."""
    total = dict.fromkeys(range(len(choices)), 0)
    for k in range(games):
        for at in total:
            total[at] += value(choices[at], k)
        if len(total) > 2 and (k + 1) % (games // 4) == 0:
            total = dict(sorted(total.items(), key=lambda item: -item[1])[:max(2, len(total) // 2)])
    return choices[max(total, key=total.get)]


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
    return _best((HIT, STAND), lead, DRAW_GAMES)


def shop_step(game, name):
    make = _copies(game, name, SHOP_GAMES)

    def won(step, k):
        new = make(k)
        new._purchase(name, step)
        return _won(new, name)
    return _best(game.shop_choices(name), won, SHOP_GAMES)


def _won(game, name):
    while game.phase != "game_over" and game._seats[name].hp > 0:
        if game.summary:
            game.end_summary()
        elif game.phase == "play":
            game._play_turn({})
        else:
            for other in reversed(game.names):  # the user last: their finish runs her plan, which a copy lacks
                game._shop_out(other)
    return game.winner == name or 0.5 * (game.phase == "game_over" and game.winner is None)
