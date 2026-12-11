"""GET /characters/<id>/profile: the official profile items and personnel records of a package's game-data/profile.json."""
from character_library import PackageError
from route_registry import CHARACTER_PROFILE_PATH


def read(package):
    """{fields, records} of the package's game data; both empty for a package without it.
    Raises PackageError when the installed file cannot be read."""
    if package.game_ref is None:
        return dict(fields=[], records=[])
    game = package.game_data()
    # A record without its text is left out.
    records = game.get("records", [])
    return dict(fields=[{k: x.get(k) for k in ("key", "label", "value")} for x in game["fields"]],
                records=[r["text"] for r in records if isinstance(r, dict) and isinstance(r.get("text"), str)]
                if isinstance(records, list) else [])


def route(h, method, path):
    match = CHARACTER_PROFILE_PATH.fullmatch(path)
    if match is None:
        return False
    try:
        package = h.server.characters.package(match[1])
    except ValueError:
        h.json(404, {"error": "unknown_character"})
        return True
    try:
        profile = read(package)
    except PackageError as error:  # an installed file cannot be read
        h.json(409, {"error": str(error)})
        return True
    h.json(200, profile)
    return True
