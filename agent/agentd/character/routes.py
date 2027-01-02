import base64
import binascii
from dataclasses import asdict
from functools import wraps

from brain.persona import localized
from character import pack_changes, pack_rows
from character.binding import EDITABLE, temper
from character.mood import Temper
from character_library import PackageError, read_json
from motion.chooser import Pack
from motion.edits import edits_taken, motion_graph
from motion.editor import shown, with_drawn
from motion_tool import content_module

MOD_SCHEMA = "endfield-mod-settings/v1"
MOD_FIELDS = ("id", "name", "of", "place", "category", "values", "default", "icon")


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
    reply["persona"]["defaults"] = {**{key: card[key] for key in EDITABLE if key in card}, "temper": asdict(Temper(**card.get("temper", {})))}
    fact_id, title, *_ = h.server.memory and h.server.memory.name() or (None, card.get("user_title", ""))
    reply["persona"]["user_title"] = {"text": title, "fact_id": fact_id}
    h.json(200, reply)


def change_binding(h, cid):
    if not _overrides(h.body()):
        return h.json(400, {"error": "invalid_payload"})
    if h.server.bindings.repository.available(cid):
        with h.server._switch_lock:  # a switch reads her temper too, and the later of two changes stands
            h.server.bindings.set(cid, **h.body())
            h.server.mood.take_temper(cid, temper(h.server, cid))
        h.server.spatial.wake()
    binding(h, cid)


def mod_settings_of(package):
    """(presentation document, None for a text-only package; {schema, appearances}, each with its garments, if any, as {switch id: its value with the garment on}); PackageError when unreadable."""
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
    garments = package.named("interaction", "garments.json")
    if garments.is_file():
        for appearance, entry in read_json(garments)["appearances"].items():
            table["appearances"].setdefault(appearance, {"settings": []})["garments"] = {
                s["id"]: s["worn"] for s in (garment.get("switch") for garment in entry["garments"]) if s}
    return pack, table


def looks_settings_of(server, package):
    """mod_settings_of the package, with the settings of each model she wears as a look, whose package has one look, under the model's id."""
    pack, table = mod_settings_of(package)
    for model in server.characters.worn(package.id):
        try: worn = mod_settings_of(model)[1]["appearances"]
        except PackageError: continue  # a damaged model has no switches; hers stay
        table["appearances"].update((model.id, entry) for entry in worn.values())
    return pack, table


@_packaged
def mod_settings(server, package):
    return dict(character=package.id, package_key=package.key_text, **looks_settings_of(server, package)[1])


@_packaged
def profile(server, package):
    if package.game_ref is None:
        return dict(fields=[], records=[])
    game = package.game_data()
    records = game.get("records", [])
    return dict(fields=[{k: x.get(k) for k in ("key", "label", "value")} for x in game["fields"]],
                records=[r["text"] for r in records if isinstance(r, dict) and isinstance(r.get("text"), str)]
                if isinstance(records, list) else [])


_figures = {}  # {package key: its answer} of the last package asked for


@_packaged
def figures(server, package):
    """The flat figure of each of her actions, and of each chain of her graph no action holds, by the clip it starts with."""
    package = server.characters.body(package.id)
    if package.native_entry is None:
        return dict(figures={})
    key = package.key
    answer = _figures.get(key)
    if answer is None:
        actions = [row for section in ("animation", "interaction") for row in read_json(package.root / section / "actions.json")["actions"]]
        if pack_changes.has_motions(package):
            held = {clip for row in actions for clip in row.get("clips") or ()}
            chains = with_drawn(read_json(package.root / "animation" / "motion-graph.json"), Pack(package.root).pools())["chains"]
            actions += [{"id": clip, "clips": [part["clip"] for part in chain]} for clip, chain in chains.items() if clip not in held]
        drawn = content_module("motion_figure").figures(package.root, actions)
        answer = dict(figures=drawn)
        _figures.clear()
        _figures[key] = answer
    return answer


@_packaged
def graph(server, package):
    # Her edits are kept under her own id, whatever model she wears.
    character = package.id
    links = server.motion_edits.kept(character)["links"]  # the page saves them again
    package = server.characters.body(character)
    if not pack_changes.has_motions(package):
        return None
    drawn = motion_graph(package, links)
    return {**shown(drawn, Pack(package.root, links, drawn), server.characters.motion_titles(package.id),
                    {row["clip"] for row in server.characters.tabled_motions(package.id).values()}),
            "character": character, "package_key": package.key_text, "chain_links": links}


def chain_fits(h, cid, body):
    """Which edits of her chains the page may offer."""
    try:
        package = h.server.characters.body(cid)
    except ValueError:
        return h.json(404, {"error": "unknown_character"})
    if not pack_changes.has_motions(package):
        return h.json(404, {"error": "motion_graph_missing"})
    if body["package_key"] != package.key_text:
        return h.json(409, {"error": "stale"})
    h.json(200, {"taken": edits_taken(package, h.server.motion_edits.links(cid), body["edits"])})


@_packaged
def update(server, package):
    """{"update": the card of her last update, None when there is none to show}"""
    kept = server.characters.library().kept_update(package)
    return {"update": kept and pack_changes.told(server, package, *kept)}


def close_update(h, cid):
    """?version=<the card's>: another is of an update the user has not seen told."""
    try:
        package = h.server.characters.package(cid)
    except ValueError:
        return h.json(404, {"error": "unknown_character"})
    if h.arg("version") == package.version:
        h.server.characters.library().update_file(cid, package.path).unlink(missing_ok=True)
    h.json(200, {"ok": True})


def _sticker_row(one):
    return {"name": one["name"], "means": one["means"], "source": one["source"], "fan": bool(one.get("fan"))}


@_packaged
def stickers(server, package):
    return {"stickers": [_sticker_row(one) for one in server.stickers.for_character(package, fan=True)]}


def add_sticker(h, cid, body):
    try:
        raw = base64.b64decode(body["image_base64"], validate=True)
    except (binascii.Error, ValueError):
        return h.json(400, {"error": "invalid_image"})
    try:
        row = h.server.stickers.add(cid, body["means"], raw)
    except LookupError as error:
        return h.json(404, {"error": str(error)})
    except ValueError as error:
        return h.json(400, {"error": str(error)})
    h.server.feed.publish("character_stickers", {"character_id": cid})
    h.json(201, {"sticker": _sticker_row(row)})


def rename_sticker(h, cid, sticker_id):
    try:
        body = h.body()
    except ValueError:
        return h.json(400, {"error": "invalid_payload"})
    try:
        row = h.server.stickers.rename(cid, sticker_id, body.get("means"))
    except LookupError as error:
        return h.json(404, {"error": str(error)})
    except ValueError as error:
        return h.json(400, {"error": str(error)})
    h.json(200, {"sticker": _sticker_row(row)})


def remove_sticker(h, cid, sticker_id):
    try:
        h.server.stickers.remove(cid, sticker_id)
    except LookupError as error:
        return h.json(404, {"error": str(error)})
    h.server.feed.publish("character_stickers", {"character_id": cid})
    h.json(200, {"deleted": True})
