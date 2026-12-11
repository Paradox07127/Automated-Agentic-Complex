"""MLX model loading helper: ``eval_tree`` realizes a loaded model's arrays so the
source arrays can be freed."""

from __future__ import annotations

import mlx.core as mx


def eval_tree(*roots) -> None:
    """mx.eval a whole object graph of arrays / containers / modules.

    Accepts mx.array, (nested) list/tuple/dict, and objects exposing
    ``parameters()`` (mlx.nn.Module) or arbitrary instance attributes that
    hold arrays (the ad-hoc parameter-holder style used across gsovits_mlx,
    e.g. Text2SemanticDecoder). Realizes everything reachable so later
    ``del`` can actually free it.
    """
    seen: set[int] = set()
    arrays: list[mx.array] = []

    def walk(obj) -> None:
        if obj is None or isinstance(obj, (str, bytes, int, float, bool)):
            return
        if isinstance(obj, mx.array):
            arrays.append(obj)
            return
        if hasattr(obj, "parameters") and callable(getattr(obj, "parameters")):
            for p in obj.parameters():
                walk(p)
            return
        oid = id(obj)
        if oid in seen:
            return
        seen.add(oid)
        if isinstance(obj, dict):
            for v in obj.values():
                walk(v)
        elif isinstance(obj, (list, tuple, set, frozenset)):
            for v in obj:
                walk(v)
        elif hasattr(obj, "__dict__"):
            for v in vars(obj).values():
                walk(v)

    for r in roots:
        walk(r)
    if arrays:
        mx.eval(arrays)
