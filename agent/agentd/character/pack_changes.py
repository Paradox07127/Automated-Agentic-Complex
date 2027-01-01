"""What a new version of a character's package changed, kept for the card on her page until the user closes it:
<library>/user/<character>/imports/update-<package file>.json, {"from": the version the user saw last, "rows"}, each row [section, group,
name, its value before, its value now], None for what a version lacks. told() sets it beside what the user changed."""
from collections import Counter
from dataclasses import asdict

from brain.language import SUPPORTED
from brain.persona import BASE_LANGUAGE, localized
from character.binding import EDITABLE
from character.mood import Temper
from character_library import CHAIN_LINKS, read_json
from motion.chooser import Pack
from motion.editor import shown
from voice.providers.gsv_cpp import reference_id
from voice.references import PROVIDER, References

NONE = (None, None)
# What the user can have chosen by it: once gone, it is told of.
CHOSEN = {("clip", ""), ("scene", ""), ("outfit", ""), ("voice", "clip")}


def contents(package):
    """{(section, group, name): value} of what the card can tell of package."""
    card, rows = package.card(), {}
    for language in SUPPORTED:
        one = localized(card, language)
        rows.update({("persona", language, field): one[field] for field in EDITABLE if field in one})
    scale = asdict(Temper(**card.get("temper", {})))
    parts = {part: scale.pop(part) for part in ("reactions", "likes")}
    rows.update({("temper", part, field): value for part, fields in {"scale": scale, **parts}.items() for field, value in fields.items()})
    clips = package.voice_references.get((package.components.get("voice") or {}).get("language"), ())
    if clips:
        rows["voice", "use", ""] = reference_id(next((clip for clip in clips if PROVIDER in clip.get("default_for", ())), clips[0]))
        rows["voice", "first", ""] = reference_id(clips[0])  # what gsv_cpp speaks in without a choice
    for clip in clips:
        rows["voice", "clip", reference_id(clip)] = clip["text"]
        for emotion in clip.get("emotions", ()):
            rows.setdefault(("voice", "use", emotion), reference_id(clip))
    if package.native_entry is not None:
        rows.update({("outfit", "", look["id"]): look.get("name") or look["id"]
                     for look in read_json(package.resolve(package.native_entry["presentation"]))["appearances"]})
    return rows | _motions(package) if has_motions(package) else rows


def has_motions(package):
    return package.native_entry is not None and (package.root / "animation" / "motion-graph.json").is_file()


def _motion_page(package, links=None, titles={}):
    """(her Pack, what the motion editor shows of it), the graph as her package has it: the user's links change no name here."""
    graph = read_json(package.root / "animation/motion-graph.json")
    pack = Pack(package.root, links, graph)
    return pack, shown(graph, pack, titles, ())


def _motions(package):
    pack, page = _motion_page(package)
    rows = {("clip", "", clip): clip for clip in pack.rules} | {("clip", "", clip["name"]): clip["title"] for clip in page["clips"]}
    rows.update({("action", "", row["id"]): row["clips"][0] for row in pack.actions if row.get("clips") and row["id"] not in pack.missing})
    for pool in (pool for pool in page["pools"] if pack.pool_posture(pool["key"]) is not None):
        rows["scene", "", pool["key"]] = {k: pool[k] for k in ("key", "kind", "posture", "group")}
        rows.update({("pool", pool["key"], row["clip"]): row["weight"] for row in pool["clips"]})
    rows.update({("link", clip, field): getattr(entry, field) for clip, entry in pack.entries.items() for field in CHAIN_LINKS
                 if getattr(entry, field) is not None})
    return rows


def changes(before, now):
    """{row: (its value before, now)} of what differs between two contents()."""
    return {row: (before.get(row), now.get(row)) for row in before | now if before.get(row) != now.get(row)}


def joined(first, then):
    """The changes of two updates, one after the other, as one. Of CHOSEN, what the first brought and the second took away stays, as gone."""
    both = {row: (first.get(row, then.get(row))[0], then.get(row, first.get(row))[1]) for row in first | then}
    both.update({row: then[row] for row, ends in both.items() if ends == NONE and row[:2] in CHOSEN})
    return {row: (before, now) for row, (before, now) in both.items() if before != now}


def told(server, package, origin, rows):
    """The card of rows, the changes() since the version origin: {"from", "version", "package_key", "motions": how many are new, "scenes": how many
    triggers draw more, "persona": whether the user reads other words of hers, "both": what the user changed and the version changed too,
    "gone": what the user changed and the version lacks, and every outfit it lacks, "added": the motions new in a trigger the user arranged}."""
    both, gone, added = [], [], []
    language = server.reply_language_now() or BASE_LANGUAGE
    own = server.bindings.effective(package.id)["persona"]["overrides"]
    lacks = lambda *row: rows.get(row, ("", ""))[1] is None  # noqa: E731
    _tell_motions(server, package, rows, lacks, both, gone, added)
    for field in EDITABLE:
        theirs = rows.get(("persona", language, field), NONE)[1]
        if field in own and theirs is not None and theirs != own[field]:
            both.append(dict(kind="persona", field=field, mine=_lines(own[field]), theirs=_lines(theirs)))
    temper = own.get("temper", {})
    mine = {"scale": {k: v for k, v in temper.items() if k not in ("reactions", "likes")}, **{k: temper.get(k, {}) for k in ("reactions", "likes")}}
    both += [dict(kind="temper", part=part, field=field, mine=value, theirs=rows["temper", part, field][1])
             for part, fields in mine.items() for field, value in fields.items()
             if ("temper", part, field) in rows and rows["temper", part, field][1] != value]
    service, default, chosen = server.bindings.voice_provider, "use", {}
    if service.startswith("breeze"):
        tuning = server.voice_tuning.breeze(package.id)
        clips = References(server.bindings.repository, server.voice_tuning).list(package.id, (package.components.get("voice") or {}).get("language"))
        usual = next((clip["id"] for clip in clips if clip["current"]), None)
        # None for an emotion: the user has it spoken in the usual recording.
        chosen = {"": tuning["reference_id"], **{use: clip or usual for use, clip in (tuning["emotion_references"] or {}).items()}}
    elif service == "gsv_cpp":
        default, chosen = "first", {"": server.voice_tuning.get(package.id)["reference_id"]}
    for use, clip in chosen.items():
        theirs = rows.get(("voice", default, use), NONE)[1]
        if clip is not None and lacks("voice", "clip", clip):
            gone.append(dict(kind="voice", use=use))
        elif clip is not None and theirs not in (None, clip):
            both.append(dict(kind="voice", service=service, use=use, mine=clip, theirs=theirs))
    gone += [dict(kind="outfit", id=look, name=name) for (section, _, look), (name, now) in rows.items() if section == "outfit" and now is None]
    brought = {row: now for row, (before, now) in rows.items() if before is None}
    more = Counter(key for section, key, _ in brought if section == "pool")
    more.subtract(key for (section, key, _), (_, now) in rows.items() if section == "pool" and now is None)
    return {"from": origin, "version": package.version, "package_key": server.characters.body(package.id).key_text, "both": both, "gone": gone, "added": added,
            "motions": len({now for (section, _, _), (_, now) in rows.items() if section == "action" and ("clip", "", now) in brought}),
            "scenes": sum(n > 0 for n in more.values()),
            "persona": any(field not in (own if section == "persona" else mine[group]) for section, group, field in rows
                           if section == "temper" or section == "persona" and group == language)}


def _tell_motions(server, package, rows, lacks, both, gone, added):
    edits = server.motion_edits.kept(package.id)
    pack, page = _motion_page(package, edits["links"], server.characters.motion_titles(package.id)) if has_motions(package) else (None, {"clips": [], "pools": []})
    names = {clip["name"]: clip["title"] for clip in page["clips"]}
    scenes = {pool["key"]: {k: pool[k] for k in ("key", "kind", "posture", "group")} for pool in page["pools"]}
    motion = lambda clip: dict(clip=clip, name=names.get(clip, clip),  # noqa: E731
                               play=[c for c in pack.held_chain(clip) if c not in pack.fixed_clips] or [clip])
    lost = {}  # the clip of a motion she no longer has -> whether the user had it off
    def lose(clip, off): lost[clip] = lost.get(clip, True) and off
    for key, changed in edits["lists"].items():
        if lacks("scene", "", key): gone.append(dict(kind="scene", scene=rows["scene", "", key][0]))
        for clip, mine in changed.items():
            before, theirs = rows.get(("pool", key, clip), (mine, mine))
            if lacks("clip", "", clip):
                lose(clip, not mine)
            # One the user took out since the update brought it is none the user had changed before.
            elif key in scenes and mine != (theirs or 0) and (mine or before is not None):
                both.append(dict(kind="motion", scene=scenes[key], mine=mine, theirs=theirs, **motion(clip)))
        added += [dict(kind="motion", scene=scenes[key], **motion(clip)) for (section, at, clip), (before, _) in rows.items()
                  if (section, at, before) == ("pool", key, None) and clip not in changed and key in scenes]
    for clip, fields in edits["links"].items():
        for at in (clip, *(to for field, to in fields.items() if field != "hold_seconds")):
            if lacks("clip", "", at): lose(at, False)
        theirs = [field for field, mine in fields.items() if ("link", clip, field) in rows and rows["link", clip, field][1] != mine]
        if theirs and clip in names:
            both.append(dict(kind="link", fields=theirs, **motion(clip)))
    for clip in edits["blend"]:
        if lacks("clip", "", clip): lose(clip, False)
    switched = {}  # the same by their switches, which count over the triggers that draw them
    for start, on in edits["switches"].items():
        clips = edits["clips"].get(start, [start])
        if all(lacks("clip", "", clip) for clip in clips):
            for clip in (clips[0], *(c for c in clips[1:] if c in lost)): switched[clip] = switched.get(clip, True) and not on
    named = {}
    for clip, off in {**lost, **switched}.items():
        name = rows["clip", "", clip][0]
        named[name] = named.get(name, True) and off
    gone += [dict(kind="motion", name=name, off=off) for name, off in named.items()]


def _lines(value):
    """A field of her persona as the lines the card shows."""
    if isinstance(value, str):
        return [value]
    return [line if isinstance(line, str) else " · ".join(filter(None, (line["phrase"], line.get("when")))) for line in value]
