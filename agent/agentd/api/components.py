from components.index import DOWNLOAD_FIELDS
from mocap.installed import COMPONENT as MOCAP
from motion.installed import COMPONENT as MOTION


def body(server):
    index, store = server.component_index, server.component_store
    available = [{**{key: value for key, value in entry.items() if key not in DOWNLOAD_FIELDS},
                  "installable": index.installable(entry), "needs_app": index.needs_app(entry)} for entry in index.entries()]
    return {"store": {"installed": store.installed()}, "index": index.status(), "available": available,
            "jobs": store.jobs()}


def route(h, method, path):
    server = h.server
    index, store = server.component_index, server.component_store
    if path == "/components/refresh":
        index.refresh()
    elif path == "/components/install":
        payload = h.body()
        entry = index.entry(payload["id"], payload["version"])
        if entry is None:
            return h.json(404, {"error": "unknown_component"})
        if not index.installable(entry):
            return h.json(409, {"error": "not_installable"})
        if not store.install(entry):
            return h.json(409, {"error": "busy"})
        return h.json(202, body(server))
    elif path == "/components/cancel":
        if not store.cancel(h.body()["id"]):
            return h.json(404, {"error": "not_running"})
    elif path == "/components/remove":
        component, release = h.body()["id"], None
        service = {MOCAP: server.mocap, MOTION: server.motion}.get(component)
        if service is not None and service.installed is not None:
            release = service.installed.let_go  # it holds the files open
        elif component == "voice.gsv" and server.voice_kind == "gsv_cpp":
            release = server.voice.close
        if not store.remove(component, release):
            return h.json(404, {"error": "not_installed"})
    h.json(200, body(server))
