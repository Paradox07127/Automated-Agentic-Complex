"""What the motion editor shows of a package beside its motion graph."""

# The parts of the editor; what belongs to several is in the first of them.
GROUPS = ("base", "session.thinking", "session.tool", "session.subagent", "session.approval", "session.input", "session.done",
          "session.error", "click", "idle", "speech", "seat", "rest", "unwired")
EVENTS = {"session": "session.thinking", "click": "click", "drag": "click", "character": "click", "rest": "rest"}
ACTIVITIES = {"relax": "rest", "sleep": "rest", "yawn": "rest", "think": "session.thinking", "wait": "speech", "react": "speech",
              "welcome_back": "click", "seat": "seat"}


def _group(kind, key):
    key = key.partition("@")[0]
    if kind == "event":
        return key if key in GROUPS else EVENTS.get(key.partition(".")[0], "idle")
    return {"tier": "idle", "mood": "idle", "activity": ACTIVITIES.get(key, "idle")}.get(kind, "speech")


def _context_group(context):
    kind, _, key = context.partition(".")
    return _group(kind, key) if kind in ("activity", "intent", "speech", "talk") else _group("event", context)


def _groups(parts, chains):
    """{clip: the first group of parts it is in}; what a chain leads on to belongs where the chain starts."""
    first = lambda: {clip: name for name, clips in sorted(parts, key=lambda part: -GROUPS.index(part[0])) for clip in clips}  # noqa: E731
    starts = first()
    parts = parts + [(starts[start], [seg["clip"] for seg in segs]) for start, segs in chains.items() if start in starts]
    return first()


def shown(graph, pack, titles):
    """graph with the pools she draws from, her base loops, and each clip's part of the editor, name and whether a switch can stop it.
    titles: {action id: the name the user gave it}."""
    pools = [{**pool, "group": _group(pool["kind"], pool["key"])} for pool in pack.pools()]
    played = [(pool["group"], pool["clips"]) for pool in pools]
    played += [("base", pack.fixed_clips), ("click", [pack.point_clip]), ("rest", [v for e in pack.entries.values() for v in e.idle_variants])]
    played += [("seat", [u.get("enter"), u["loop"], u.get("exit"), *(v["clip"] for v in u.get("variants", ()))]) for u in pack.uses]
    # A clip her package names for a pool that draws others in its place is shown beside that pool.
    named = [(_group("event", key), [c for c, _ in event.pool]) for key, event in pack.events.items()]
    named += [("idle", [c for c, _ in tier.pool]) for tier in pack.tiers]
    named += [(_group("activity", name), [c for clips in moods.values() for c in clips]) for name, moods in pack.activities.items()]
    named += [(_context_group(context), clips) for context, clips in pack.contexts.items()]
    named += [("speech", [c for c, e in pack.entries.items() if e.intents])]
    group = {**_groups(named, graph["chains"]), **_groups(played, graph["chains"])}
    names = {}
    for row in pack.actions:
        for clip in (*(row.get("clips") or ()), *(row.get("required_clips") or ())):
            names.setdefault(clip, titles.get(row["id"], row["name"]))
    bases = pack.families.bases
    return {**graph, "clips": [{**clip, "group": group.get(clip["name"], "unwired"), "title": names.get(clip["name"]),
                                "fixed": clip["name"] in pack.fixed_clips} for clip in graph["clips"]],
            "pools": [{**pool, "clips": [{"clip": c, "weight": w} for c, w in pool["clips"].items()]} for pool in pools],
            "bases": [{"clip": clip, "family": name, "hub": name == pack.families.hub} for name, clip in bases.items()],
            # Bridge clip → the base it ends on.
            "bridges": {clip: bases[ends.partition(">")[2]] for ends, clip in pack.families.bridges.items()}}
