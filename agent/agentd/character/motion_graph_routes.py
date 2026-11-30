"""GET /characters/<id>/motion-graph: the installed pack's animation/motion-graph.json plus the pack's character.json sha256.
GET /characters/<id>/motion-groups: an installed character's proposed pool members (motion.groups.propose)."""
from pathlib import PurePosixPath

from character_library import read_json
from motion.chooser import Pack
from motion.groups import propose
from route_registry import CHARACTER_MOTION_GRAPH_PATH, CHARACTER_MOTION_GROUPS_PATH


def route(h, method, path):
    match = CHARACTER_MOTION_GROUPS_PATH.fullmatch(path)
    if match is not None:
        return _groups(h, match[1])
    match = CHARACTER_MOTION_GRAPH_PATH.fullmatch(path)
    if match is None:
        return False
    try:
        package = h.server.characters.package(match[1])
    except ValueError:
        h.json(404, {"error": "unknown_character"})
        return True
    ref = None
    if package.native_entry is not None:  # a text-only package has no presentation document
        pack = PurePosixPath(package.native_ref["file"]).parent / package.native_entry["presentation"]["file"]
        ref = package.inventory.get(str(pack.parent / "animation" / "motion-graph.json"))
    if ref is None:
        h.json(404, {"error": "motion_graph_missing"})
    else:
        h.json(200, dict(read_json(package.resolve(ref)), package_sha256=package.sha256))
    return True


def _groups(h, cid):
    with h.server._switch_lock:  # a commit swaps the character and her chooser under it
        chooser = h.server.spatial.chooser if cid == h.server.character else None
    if chooser is not None:
        pack = chooser.pack
        graph = pack.root / "animation" / "motion-graph.json"
        if not graph.is_file():
            h.json(404, {"error": "motion_graph_missing"})
        else:
            h.json(200, propose(pack, read_json(graph)))
        return True
    try:
        package = h.server.characters.package(cid)
    except ValueError:
        h.json(404, {"error": "motion_graph_missing" if cid == h.server.character else "unknown_character"})
        return True
    ref = pack_dir = None
    if package.native_entry is not None:  # a text-only package has no presentation document
        pres_rel = PurePosixPath(package.native_ref["file"]).parent / package.native_entry["presentation"]["file"]
        ref = package.inventory.get(str(pres_rel.parent / "animation" / "motion-graph.json"))
        if ref is not None:
            pack_dir = package.resolve(dict(package.native_entry["presentation"], file=str(pres_rel))).parent
    if ref is None or pack_dir is None or not (pack_dir / "actor" / "manifest.json").is_file():
        h.json(404, {"error": "motion_graph_missing"})
    else:
        h.json(200, propose(Pack(pack_dir), read_json(package.resolve(ref))))
    return True
