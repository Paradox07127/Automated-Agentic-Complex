"""How likely each play is to win, from FPDou's networks: one each for the landlord and the farmers after and before them."""
from collections import Counter
from functools import cache
from pathlib import Path

import numpy as np

HISTORY = 60
BATCH = 64  # plays valued at once, which bounds the working memory at about 25 MB


@cache
def _net(role):
    with np.load(Path(__file__).with_name("fpdou") / "weights.npz") as file:
        return [tuple(file[f"{role}/{layer}/{part}"].astype(np.float32) for part in "wb") for layer in range(13)]


def _grid(ranks):
    """A column for each rank, filled from the top with as many ones as there are cards of it."""
    grid = np.zeros((4, 15), np.float32)
    for rank, n in Counter(ranks).items():
        grid[:n, rank] = 1
    return grid


def _play(ranks):
    grid = _grid(ranks)
    if not ranks:
        grid[1:, 13:] = 1  # a pass
    return grid


def _convolve(x, layer):
    n, rows, columns, _ = x.shape
    padded = np.pad(x, ((0, 0), (1, 1), (1, 1), (0, 0)))
    cells = np.stack([padded[:, i:i + rows, j:j + columns] for i in range(3) for j in range(3)], -1)
    weights, bias = layer
    return (cells.reshape(-1, len(weights)) @ weights + bias).reshape(n, rows, columns, -1)


def _win_chance(net, x):
    weights, bias = net[0]
    x = np.pad(x, ((0, 0), (2, 2), (2, 2), (0, 0))) @ weights + bias
    for block in range(1, 11, 2):
        inner = np.maximum(_convolve(x, net[block]), 0)
        x = np.maximum(x + _convolve(inner, net[block + 1]), 0)
    weights, bias = net[11]
    x = (x @ weights + bias).transpose(0, 3, 1, 2).reshape(len(x), -1)
    weights, bias = net[12]
    x = x @ weights + bias
    # Eight outcomes: lost with three bombs or more down to none, then won with none up to three or more.
    x = np.exp(x - x.max(axis=1, keepdims=True))
    return x[:, 4:].sum(axis=1) / x.sum(axis=1)


def best(role, plays, hand, unseen, played, kitty, history):
    """The index of the best of plays. Cards are given by rank: played for this seat, the one before it and the one
    before that; kitty without what the landlord has played; history oldest first, with an empty entry for a pass."""
    x = np.zeros((len(plays), 4, 15, 8 + HISTORY + 1), np.float32)
    for i, ranks in enumerate(plays):
        x[i, ..., 0] = _play(ranks)
    x[..., 1] = _grid(hand)
    x[..., 2] = x[..., 3] = _grid(unseen)
    for i, ranks in enumerate(played):
        x[..., 4 + i] = _grid(ranks)
    x[..., 7] = _grid(kitty)
    for i, ranks in enumerate(history[:-HISTORY - 1:-1]):
        x[..., 8 + i] = _play(ranks)
    net = _net(role)
    return int(np.concatenate([_win_chance(net, x[i:i + BATCH]) for i in range(0, len(x), BATCH)]).argmax())
