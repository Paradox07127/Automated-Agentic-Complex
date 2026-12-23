"""GET /characters/<id>/motion-graph and /motion-groups."""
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
    document = _graph(h, package)
    if document is not None:
        h.json(200, dict(document, package_key=package.key_text, chains_edited=bool(package.chain_edits())))
    return True


def _graph(h, package):
    """package's motion graph document; None once a 404 or 409 is written."""
    graph = package.root / "animation" / "motion-graph.json" if package.native_entry is not None else None
    if graph is None or not graph.is_file():
        h.json(404, {"error": "motion_graph_missing"})
        return None
    try:
        return read_json(graph)
    except PackageError as error:
        h.json(409, {"error": str(error)})
        return None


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
    if not (package.root / "actor" / "manifest.json").is_file():
        h.json(404, {"error": "motion_graph_missing"})
        return True
    document = _graph(h, package)
    if document is not None:
        h.json(200, propose(Pack(package.root), document))
    return True
