"""How likely each play is to win, from FPDou's networks: one each for the landlord and the farmers after and before them."""
from collections import Counter
from functools import cache
from pathlib import Path

import numpy as np

HISTORY = 60
BATCH = 8  # plays valued at once: as many as the processor's cache holds the working memory of


@cache
def _net(role):
    """The weights of a convolution are kept by cell of its square, then by channel."""
    with np.load(Path(__file__).with_name("fpdou") / "weights.npz") as file:
        layers = [tuple(file[f"{role}/{layer}/{part}"].astype(np.float32) for part in "wb") for layer in range(13)]
    return [(w.reshape(-1, 9, w.shape[1]).swapaxes(0, 1).reshape(w.shape), b) if 1 <= at <= 10 else (w, b)
            for at, (w, b) in enumerate(layers)]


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


def _win_chance(net, shared, plays):
    """shared: the first layer's output without channel 0, which holds the play."""
    weights, bias = net[0]
    x = np.pad(plays, ((0, 0), (2, 2), (2, 2)))[..., None] * weights[0] + shared
    n, rows, columns, channels = x.shape
    padded = np.zeros((n, rows + 2, columns + 2, channels), np.float32)
    squares = np.empty((n, rows, columns, 9, channels), np.float32)

    def convolve(x, layer):
        padded[:, 1:-1, 1:-1] = x
        for k in range(9):
            i, j = divmod(k, 3)
            squares[..., k, :] = padded[:, i:i + rows, j:j + columns]
        weights, bias = layer
        return (squares.reshape(-1, len(weights)) @ weights + bias).reshape(x.shape)

    for block in range(1, 11, 2):
        inner = np.maximum(convolve(x, net[block]), 0)
        x = np.maximum(x + convolve(inner, net[block + 1]), 0)
    weights, bias = net[11]
    x = (x @ weights + bias).transpose(0, 3, 1, 2).reshape(n, -1)
    weights, bias = net[12]
    x = x @ weights + bias
    # Eight outcomes: lost with three bombs or more down to none, then won with none up to three or more.
    x = np.exp(x - x.max(axis=1, keepdims=True))
    return x[:, 4:].sum(axis=1) / x.sum(axis=1)


def chances(role, plays, hand, unseen, played, kitty, history):
    """How likely each of plays is to win. Cards are given by rank: played for this seat, the one before it and the one
    before that; kitty without what the landlord has played; history oldest first, with an empty entry for a pass."""
    x = np.zeros((4, 15, 8 + HISTORY + 1), np.float32)  # channel 0 is the play's
    x[..., 1] = _grid(hand)
    x[..., 2] = x[..., 3] = _grid(unseen)
    for i, ranks in enumerate(played):
        x[..., 4 + i] = _grid(ranks)
    x[..., 7] = _grid(kitty)
    for i, ranks in enumerate(history[:-HISTORY - 1:-1]):
        x[..., 8 + i] = _play(ranks)
    net = _net(role)
    weights, bias = net[0]
    shared = np.pad(x, ((2, 2), (2, 2), (0, 0))) @ weights + bias
    grids = np.stack([_play(ranks) for ranks in plays])
    return np.concatenate([_win_chance(net, shared, grids[i:i + BATCH]) for i in range(0, len(grids), BATCH)])
