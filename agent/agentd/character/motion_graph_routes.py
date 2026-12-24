from motion.chooser import EVENT_RULES, Pack
from motion.edits import motion_graph
from route_registry import CHARACTER_MOTION_GRAPH_PATH, CHARACTER_MOTION_GROUPS_PATH


def route(h, method, path):
    groups, graph = CHARACTER_MOTION_GROUPS_PATH.fullmatch(path), CHARACTER_MOTION_GRAPH_PATH.fullmatch(path)
    match = groups or graph
    if match is None:
        return False
    try:
        package = h.server.characters.package(match[1])
    except ValueError:
        h.json(404, {"error": "unknown_character"})
        return True
    if package.native_entry is None or not (package.root / "animation" / "motion-graph.json").is_file():
        h.json(404, {"error": "motion_graph_missing"})
        return True
    links = h.server.motion_edits.links(package.id)
    try:
        document = _groups(package, links) if groups else \
            {**motion_graph(package, links), "package_key": package.key_text, "chain_links": links}
    except ValueError as error:
        h.json(409, {"error": str(error)})
    else:
        h.json(200, document)
    return True


def _groups(package, links):
    """Each pool her motions are drawn from, with its posture and the clips her package put in it."""
    pack = Pack(package.root, links)
    keys = [*EVENT_RULES, *("idle.t%d" % (i + 1) for i in range(len(pack.tiers)))]
    return {"character": package.id, "pools": {key: {"posture": pack.pool_posture(key), "pack": [
        {"clip": clip, "weight": weight} for clip, weight in pack.base_pool(key)]} for key in keys}}
