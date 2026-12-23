"""Which pools each clip of a character's motion graph could join, by the rules of groups.json. A proposal changes
nothing she plays until the user accepts it as a pool override."""
import json
from pathlib import Path

from motion.chooser import EVENT_RULES

STANDING = "stand", "stand"
RULES = json.loads(Path(__file__).with_name("groups.json").read_text(encoding="utf-8"))


def _word_seq(clip):
    return [w.rstrip("0123456789") for w in clip.lower().split("_")]


def _matches(clip, tokens):
    words = _word_seq(clip)
    for t in tokens:
        parts = t.strip("_").split("_")
        start = 1 if t.startswith("_") else 0
        stop = len(words) - len(parts) + (0 if t.endswith("_") else 1)
        if any(words[i:i + len(parts)] == parts for i in range(start, stop)):
            return True
    return False


def _target(postures, targets, posture):
    """The pool key for targets (keys; `idle.*` is every idle tier in order); None when the chooser knows none."""
    known = []
    for t in targets:
        known += [k for k in postures if k == t or t == "idle.*" and k.startswith("idle.t")]
    return next((k for k in known if postures[k] == posture), known[0] if known else None)


def _meant(postures, clip, posture):
    """(key, why) for each meaning rule a word of the clip matches, each key in the clip's posture."""
    words, out = set(_word_seq(clip)), []
    for r in RULES["meanings"]:
        if words & set(r["words"]):
            for k in r["pools"]:
                k = k if "@" in k or posture == "stand" else k + "@" + posture
                if postures.get(k) == posture:
                    out.append((k, "meaning:" + r["id"]))
    return out


def _structure(p, clip):
    """`chain`: a loop after its start; `loop`: it ends in the posture it starts in, which an idle tier has;
    `one_shot`: a short standing one that comes to rest standing; else None."""
    if clip not in p.rules:
        return None
    if any(p.loop(c) for c in p.chain(clip)[1:]):
        return "chain"
    if p.loop(clip):
        posture = p.posture(clip)
        return "loop" if posture == p.start_posture(clip) and any(t.posture == posture for t in p.tiers) else None
    if p.lengths[clip] < RULES["one_shot_max_s"] and p.stances.get(clip, STANDING) == STANDING \
            and p.posture(p.rest_clip(clip)) == "stand":
        return "one_shot"


def propose(p, graph):
    keys = list(EVENT_RULES) + ["idle.t%d" % (i + 1) for i in range(len(p.tiers))]
    postures = {k: p.pool_posture(k) for k in keys}
    pools, pooled, own = {}, set(), {}
    for k, posture in postures.items():
        rows = p.base_pool(k)
        pools[k] = {"posture": posture, "pack": [{"clip": c, "weight": w} for c, w in rows], "proposal": [],
                    "rejected": []}
        for c, _ in rows:
            pooled |= p.played_clips(c)
            own.setdefault(c, set()).add(k)
    starts = set(graph["chains"])
    excluded, unclassified = [], []
    counts = {"pooled": 0, "proposed": 0, "rejected": 0}
    for row in graph["clips"]:
        c = row["name"]
        # Handoffs have a fixed source and destination. Drawing one as an
        # independent gesture would land on an unrelated action.
        if c in p.landings:
            excluded.append({"clip": c, "reason": "wired"})
            continue
        start = p.start_posture(c)
        rule = next((r["reason"] for r in RULES["exclude"] if _matches(c, r["tokens"])), None)
        if c in pooled:
            targets = [] if rule or c not in starts else [
                (k, why) for k, why in _meant(postures, c, start) if k not in own.get(c, ())]
        else:
            reason = "wired" if row["group"] != "unwired" else rule or (None if c in starts else "in_chain")
            if reason:
                excluded.append({"clip": c, "reason": reason})
                continue
            targets = []
            for r in RULES["rules"]:
                if _matches(c, r["tokens"]):
                    key = _target(postures, r["pools"], start)
                    if key:
                        targets.append((key, "token:" + r["id"]))
                        break
            targets += _meant(postures, c, start)
            if not targets:
                kind = _structure(p, c)
                key = kind and _target(postures, RULES["structure"][kind], start)
                if key:
                    targets.append((key, "structure:" + kind))
            if not targets:
                unclassified.append(c)
                continue
        proposed = False
        for key, why in dict(reversed(targets)).items():  # a key's first reason counts
            rejection = p.pool_rejection(c, postures[key])
            if rejection:
                pools[key]["rejected"].append({"clip": c, "reason": rejection})
            else:
                pools[key]["proposal"].append({"clip": c, "weight": 1, "why": why})
                proposed = True
        counts["pooled" if c in pooled else "proposed" if proposed else "rejected"] += 1
    return {"character": p.id, "pools": pools, "excluded": excluded, "unclassified": unclassified, "counts": {
        "clips": len(graph["clips"]), **counts, "excluded": len(excluded), "unclassified": len(unclassified),
        "proposals": sum(len(pool["proposal"]) for pool in pools.values())}}
