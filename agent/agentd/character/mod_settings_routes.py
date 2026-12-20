"""GET /characters/<id>/mod-settings: each appearance's settings from the installed pack's interaction/mod-settings.json."""
from character import pack_rows
from character_library import PackageError, read_json
from route_registry import CHARACTER_MOD_SETTINGS_PATH

SCHEMA = "endfield-mod-settings/v1"
FIELDS = ("id", "name", "category", "values", "default", "icon")


def read(package):
    """(the installed presentation document, {schema, appearances} of its mod settings); the document is None for a
    text-only package.
    Raises PackageError when an installed file cannot be read."""
    table = dict(schema=SCHEMA, appearances={})
    if package.native_entry is None:  # a text-only package has no presentation document
        return None, table
    pack = read_json(package.resolve(package.native_entry["presentation"]))
    try: listed = pack_rows.listed(pack, "interaction", "mod-settings.json")
    except ValueError as error: raise PackageError(str(error)) from None
    if listed:
        data = read_json(package.named("interaction", "mod-settings.json"))
        data = data if isinstance(data, dict) else {}
        appearances = data.get("appearances", {})
        # An appearance or a setting that is no object is skipped; an appearance without settings has none.
        table.update(schema=data.get("schema", SCHEMA), appearances={
            appearance: {"settings": [{k: s[k] for k in FIELDS if k in s} for s in settings if isinstance(s, dict)]}
            for appearance, entry in (appearances.items() if isinstance(appearances, dict) else ())
            if isinstance(entry, dict) and isinstance(settings := entry.get("settings", []), list)})
    return pack, table


def route(h, method, path):
    match = CHARACTER_MOD_SETTINGS_PATH.fullmatch(path)
    if match is None:
        return False
    try:
        package = h.server.characters.package(match[1])
    except ValueError:
        h.json(404, {"error": "unknown_character"})
        return True
    try:
        table = read(package)[1]
    except PackageError as error:  # an installed file cannot be read
        h.json(409, {"error": str(error)})
        return True
    h.json(200, dict(character=package.id, package_key=package.key_text, **table))
    return True
