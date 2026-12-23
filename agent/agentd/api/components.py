"""GET /components and POST /components/refresh, /components/install, /components/cancel and /components/remove: the
component catalog, the store's installed components and its install jobs. A change takes effect for the shell at
agentd's next launch; agentd starts no component itself but service.mocap, which it uses from the install on
(mocap.installed)."""
from mocap.installed import COMPONENT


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
        h.json(200, body(server))
        return True
    if path == "/components/refresh":
        server.component_index.refresh()
        h.json(200, body(server))
        return True
    payload = h.body()
    if path == "/components/install":
        entry = server.component_index.entry(payload["id"], payload["version"])
        if entry is None:
            h.json(404, {"error": "unknown_component"})
        elif not server.component_index.installable(entry):
            h.json(409, {"error": "not_installable"})
        elif not server.component_store.install(entry):
            h.json(409, {"error": "busy"})
        else:
            h.json(202, body(server))
        return True
    if path == "/components/cancel":
        if not server.component_store.cancel(payload["id"]):
            h.json(404, {"error": "not_running"})
        else:
            h.json(200, body(server))
        return True
    release = None
    if payload["id"] == COMPONENT and server.mocap is not None and server.mocap.installed is not None:
        release = server.mocap.installed.stop  # it holds the files open; once removed, nothing starts it again
    if not server.component_store.remove(payload["id"], release):
        h.json(404, {"error": "not_installed"})
    else:
        h.json(200, body(server))
    return True
