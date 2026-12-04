"""GET /components and POST /components/refresh, /components/install and /components/remove: the component catalog,
the store's installed components and its install jobs. A change takes effect for the shell at agentd's next launch;
agentd starts no component itself."""


def body(server):
    """GET /components body."""
    index, store = server.component_index, server.component_store
    versions = store.versions()
    available = [{**entry, "installable": index.installable(entry), "installed_version": versions.get(entry["id"])}
                 for entry in index.entries()]
    return {"store": {"installed": store.installed()}, "index": index.status(), "available": available,
            "jobs": store.jobs()}


def route(h, method, path):
    server = h.server
    if method == "GET":
        h._json(200, body(server))
        return True
    if path == "/components/refresh":
        server.component_index.refresh()
        h._json(200, body(server))
        return True
    payload = h.body_or_none()
    if path == "/components/install":
        if not isinstance(payload, dict) or set(payload) != {"id", "version"} \
                or not all(isinstance(payload[key], str) for key in payload):
            h._json(400, {"error": "invalid_payload"})
            return True
        entry = server.component_index.entry(payload["id"], payload["version"])
        if entry is None:
            h._json(404, {"error": "unknown_component"})
        elif not server.component_index.installable(entry):
            h._json(409, {"error": "not_installable"})
        elif not server.component_store.install(entry):
            h._json(409, {"error": "busy"})
        else:
            h._json(202, body(server))
        return True
    if not isinstance(payload, dict) or set(payload) != {"id"} or not isinstance(payload["id"], str):
        h._json(400, {"error": "invalid_payload"})
    elif not server.component_store.remove(payload["id"]):
        h._json(404, {"error": "not_installed"})
    else:
        h._json(200, body(server))
    return True
