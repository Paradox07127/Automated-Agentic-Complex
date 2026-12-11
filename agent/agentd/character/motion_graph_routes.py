"""GET /characters/<id>/motion-graph: the installed pack's animation/motion-graph.json plus the package's key_text.
GET /characters/<id>/motion-groups: an installed character's proposed pool members (motion.groups.propose)."""
from character_library import PackageError, read_json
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
    # A text-only package has no presentation document.
    graph = package.root / "animation" / "motion-graph.json" if package.native_entry is not None else None
    if graph is None or not graph.is_file():
        h.json(404, {"error": "motion_graph_missing"})
        return True
    try:
        document = read_json(graph)
    except PackageError as error:  # an installed file cannot be read
        h.json(409, {"error": str(error)})
        return True
    h.json(200, dict(document, package_key=package.key_text))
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
    root = package.root
    # A text-only package has no presentation document.
    graph = root / "animation" / "motion-graph.json" if package.native_entry is not None else None
    if graph is None or not graph.is_file() or not (root / "actor" / "manifest.json").is_file():
        h.json(404, {"error": "motion_graph_missing"})
        return True
    try:
        document = read_json(graph)
    except PackageError as error:  # an installed file cannot be read
        h.json(409, {"error": str(error)})
        return True
    h.json(200, propose(Pack(root), document))
    return True
