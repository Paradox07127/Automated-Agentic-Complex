from functools import wraps

from brain.persona import localized
from character import pack_rows
from character_library import PackageError, read_json
from motion.chooser import EVENT_RULES, Pack
from motion.edits import motion_graph

EDITABLE = ("identity", "personality", "relationship", "tone_rules", "catchphrases")
MOD_SCHEMA = "endfield-mod-settings/v1"
MOD_FIELDS = ("id", "name", "category", "values", "default", "icon")


def _packaged(action):
    """An action on one character's package: answers 200 with what it returns, 409 for a package with damage."""
    @wraps(action)
    def answer(h, cid):
        try:
            package = h.server.characters.package(cid)
        except ValueError:
            return h.json(404, {"error": "unknown_character"})
        try:
            found = action(h.server, package)
        except ValueError as error:
            return h.json(409, {"error": str(error)})
        h.json(*(404, {"error": "motion_graph_missing"}) if found is None else (200, found))
    return answer


def _overrides(body):
    persona = body.get("persona")
    return bool(body) and all(value != "" for value in (persona["overrides"] if persona else {}).values())


def binding(h, cid):
    bindings = h.server.bindings
    try:
        reply = bindings.effective(cid)
    except ValueError:
        return h.json(404, {"error": "unknown_character"})
    card = localized(h.server.characters.load_card(cid), h.server.reply_language_now())
    reply["persona"]["defaults"] = {key: card[key] for key in EDITABLE if key in card}
    fact_id, title = h.server.memory and h.server.memory.name() or (None, card.get("user_title", ""))
    reply["persona"]["user_title"] = {"text": title, "fact_id": fact_id}
    h.json(200, reply)


def change_binding(h, cid):
    if not _overrides(h.body()):
        return h.json(400, {"error": "invalid_payload"})
    if h.server.bindings.repository.available(cid):
        h.server.bindings.set(cid, **h.body())
    binding(h, cid)


def mod_settings_of(package):
    """(presentation document, None for a text-only package; {schema, appearances}); PackageError when unreadable."""
    table = dict(schema=MOD_SCHEMA, appearances={})
    if package.native_entry is None:
        return None, table
    pack = read_json(package.resolve(package.native_entry["presentation"]))
    try: listed = pack_rows.listed(pack, "interaction", "mod-settings.json")
    except ValueError as error: raise PackageError(str(error)) from None
    if listed:
        data = read_json(package.named("interaction", "mod-settings.json"))
        data = data if isinstance(data, dict) else {}
        appearances = data.get("appearances", {})
        table.update(schema=data.get("schema", MOD_SCHEMA), appearances={
            appearance: {"settings": [{k: s[k] for k in MOD_FIELDS if k in s} for s in settings if isinstance(s, dict)]}
            for appearance, entry in (appearances.items() if isinstance(appearances, dict) else ())
            if isinstance(entry, dict) and isinstance(settings := entry.get("settings", []), list)})
    return pack, table


@_packaged
def mod_settings(server, package):
    return dict(character=package.id, package_key=package.key_text, **mod_settings_of(package)[1])


@_packaged
def profile(server, package):
    if package.game_ref is None:
        return dict(fields=[], records=[])
    game = package.game_data()
    records = game.get("records", [])
    return dict(fields=[{k: x.get(k) for k in ("key", "label", "value")} for x in game["fields"]],
                records=[r["text"] for r in records if isinstance(r, dict) and isinstance(r.get("text"), str)]
                if isinstance(records, list) else [])


def _drawn(package):
    return package.native_entry is not None and (package.root / "animation" / "motion-graph.json").is_file()


@_packaged
def graph(server, package):
    if not _drawn(package):
        return None
    links = server.motion_edits.links(package.id)
    return {**motion_graph(package, links), "package_key": package.key_text, "chain_links": links}


@_packaged
def motion_groups(server, package):
    """Each pool her motions are drawn from, with its posture and the clips her package put in it."""
    if not _drawn(package):
        return None
    pack = Pack(package.root, server.motion_edits.links(package.id))
    keys = [*EVENT_RULES, *("idle.t%d" % (i + 1) for i in range(len(pack.tiers)))]
    return {"character": package.id, "pools": {key: {"posture": pack.pool_posture(key), "pack": [
        {"clip": clip, "weight": weight} for clip, weight in pack.base_pool(key)]} for key in keys}}
