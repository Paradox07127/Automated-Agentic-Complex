"""What the motion editor shows of a package beside its motion graph."""
import re

from motion.chooser import LOOP_S

# The parts of the editor; what belongs to several is in the first of them.
GROUPS = ("base", "session.thinking", "session.tool", "session.subagent", "session.approval", "session.input", "session.done",
          "session.error", "click", "idle", "speech", "seat", "rest", "unwired")
EVENTS = {"session": "session.thinking", **dict.fromkeys(("click", "pat", "pinch", "drag", "character", "user", "look"), "click"),
          "present": "speech", "rest": "rest"}
ACTIVITIES = {"relax": "rest", "sleep": "rest", "yawn": "rest", "think": "session.thinking", "wait": "speech", "react": "speech",
              "welcome_back": "click", "welcome_small": "click", "seat": "seat"}
# When she draws from a list, as the user sees it: as they turn to her, as she speaks, as they work, else as nothing goes on.
SCENES = {"click": "you", "speech": "talk", **{group: "work" for group in GROUPS if group.startswith("session.")}}
UNREAD = frozenset(["click.chest", "click.waist"])  # events of packages that no click comes as
UNASKED = frozenset(["welcome_back", "welcome_small", "seat"])  # activities of packages that nothing has her do
# What a package's tags call a thing she holds, wears or sits on.
PROPS = frozenset(["道具", "武器", "座椅", "持枪", "持剑", "弓", "平板", "耳机", "书写", "阅读", "吃的", "吃东西"])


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


def _names(graph, pack, titles):
    """{clip: (its name, the part "start", "loop" or "end" of the motion of that name it is, else None)}. A name is the user's, else
    that of the action whose only motion it is, else its description's, its action's or that of the motion whose chain plays it.
    Chains the package gives one name are numbered."""
    given, action, own = {}, {}, {c: row["name"] for c, row in pack.library.items() if row.get("name")}
    # The game's own screens carry copies of her clips, SourceUI_<clip>; a package describes one of the two.
    copies = {c: c.removeprefix("SourceUI_") if c.startswith("SourceUI_") else "SourceUI_" + c for c in (clip["name"] for clip in graph["clips"])}
    own.update({clip: own[copy] for clip, copy in copies.items() if clip not in own and copy in own})
    for row in pack.actions:
        clips = row.get("clips") or ()
        for clip in (*clips, *(row.get("required_clips") or ())):
            if row["id"] in titles:
                given.setdefault(clip, titles[row["id"]])
            elif row["name"] != row["id"] and (clip not in own or [*clips] == [clip]):
                action.setdefault(clip, row["name"])
    names, parts, after = {**own, **action, **given}, {}, {}
    ways = {via: (source, dest) for (source, dest), via in pack.moves.items() if via not in own and via not in given}
    names.update({via: f"{names[a]} → {names[b]}" for via, (a, b) in ways.items() if a in names and b in names})
    loops = {clip["name"] for clip in graph["clips"] if clip.get("loop")}
    for segs in graph["chains"].values():
        clips = [seg["clip"] for seg in segs]
        head = next((i for i, clip in enumerate(clips) if clip in names and clip not in parts), None)
        for i, clip in enumerate(clips) if head is not None else ():
            if clip not in names:
                after[clip] = clips[head]
                names[clip], parts[clip] = names[clips[head]], "loop" if clip in loops else "start" if i < head else "end"
    starts = [names[clip] for clip in graph["chains"] if clip in names]
    for clip, name in names.items():
        phase = pack.library.get(clip, {}).get("phase")
        if phase in ("start", "loop", "end") and (clip not in graph["chains"] or starts.count(name) > 1):
            parts.setdefault(clip, phase)
    alike = {}
    for clip in graph["chains"]:
        if clip in names and clip not in given:
            alike.setdefault((names[clip], parts.get(clip)), []).append(clip)
    numbers = {clip: n for clips in alike.values() if len(clips) > 1 for n, clip in enumerate(clips, 1)}
    numbers.update({clip: numbers[head] for clip, head in after.items() if head in numbers and clip not in numbers})
    names.update({clip: f"{names[clip]} · {n}" for clip, n in numbers.items()})
    return {clip["name"]: (names.get(clip["name"]) or re.sub(r"^(SourceUI_)?A_(actor|monster|clip)_[a-z0-9]+_", "", clip["name"]),
                           parts.get(clip["name"])) for clip in graph["clips"]}


def _scene(pool):
    return None if pool["kind"] == "activity" and pool["key"] in UNASKED else SCENES.get(_group(pool["kind"], pool["key"]), "idle")


def _said(graph, pack):
    """{clip: {"note": a sentence of what she does in it, "tags", "prop": whether she has a thing in it}}, of her package."""
    of = {clip: row for row in reversed(pack.actions) for clip in row.get("clips") or ()}
    found = {}
    for name in (clip["name"] for clip in graph["clips"]):
        rows = [pack.library.get(name, {}), of.get(name, {})]
        tags = next((r["tags"] for r in rows if r.get("tags")), [])
        found[name] = {"note": next((r["description"] for r in rows if r.get("description")), ""), "tags": tags,
                       "prop": not PROPS.isdisjoint(tags)}
    return found


def with_drawn(graph, pools):
    """graph with a chain for each motion one of pools draws: the package has none for one that another leads to and nothing follows."""
    drawn = {clip for pool in pools for clip in pool["clips"]} - graph["chains"].keys()
    alone = {clip["name"]: [{"clip": clip["name"], **{k: clip[k] for k in ("length_s", "loop") if k in clip},
                             **({"hold_range_s": [clip.get("hold_s", LOOP_S)] * 2} if clip.get("loop") else {})}]
             for clip in graph["clips"] if clip["name"] in drawn}
    return {**graph, "chains": {**graph["chains"], **alone}}


def shown(graph, pack, titles, made):
    """graph with the pools she draws from, her base loops, and each clip's part of the editor, name, what her package says of it and
    whether a switch can stop it.
    titles: {action id: the name the user gave it}; made: the clips generated for the user, every other one of hers being her package's."""
    # She is picked up and put down with the clips of her package's roles, where it has them, whatever these two lists hold.
    unread = UNREAD | ({"drag.lift", "drag.land"} if pack.lift is not None else set())
    pools = [{**pool, "group": _group(pool["kind"], pool["key"]), "scene": _scene(pool)} for pool in pack.pools() if pool["key"] not in unread]
    graph = with_drawn(graph, pools)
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
    names, said = _names(graph, pack, titles), _said(graph, pack)
    # A pool the user may change names the table of the clips it does not take, {clip: why not}, the key of the first pool it holds for.
    all_clips = dict.fromkeys([*(clip["name"] for clip in graph["clips"]), *graph["chains"]])
    refusals = {}
    for pool in pools:
        if pool["kind"] != "activity":
            refused = pack.pool_refusals(pool["key"], all_clips)
            pool["refusals"] = next((key for key, table in refusals.items() if table == refused), pool["key"])
            refusals.setdefault(pool["refusals"], refused)
    bases = pack.families.bases
    return {**graph, "clips": [{**clip, "group": group.get(clip["name"], "unwired"), **dict(zip(("title", "part"), names[clip["name"]])), **said[clip["name"]],
                                "origin": "game" if clip.get("origin") == "generated" and clip["name"] not in made else clip.get("origin"),
                                "fixed": clip["name"] in pack.fixed_clips} for clip in graph["clips"]],
            "pools": [{**pool, "clips": [{"clip": c, "weight": w} for c, w in pool["clips"].items()]} for pool in pools],
            "refusals": refusals,
            "bases": [{"clip": clip, "family": name, "hub": name == pack.families.hub} for name, clip in bases.items()],
            # Bridge clip → the base it ends on.
            "bridges": {clip: bases[ends.partition(">")[2]] for ends, clip in pack.families.bridges.items()}}
