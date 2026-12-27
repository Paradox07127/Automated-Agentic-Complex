from components.index import DOWNLOAD_FIELDS
from mocap.installed import COMPONENT as MOCAP
from motion.installed import COMPONENT as MOTION, WEIGHTS


def show(h, code=200):
    index, store = h.server.component_index, h.server.component_store
    available = [{**{key: value for key, value in entry.items() if key not in DOWNLOAD_FIELDS},
                  "installable": index.installable(entry), "needs_app": index.needs_app(entry)} for entry in index.entries() if entry["platform"] == index.platform]
    h.json(code, {"store": {"installed": store.installed()}, "index": index.status(), "available": available,
                  "jobs": store.jobs()})


def _release(server, component):
    """What stops the service that runs from the files of component, None for another component."""
    service = {MOCAP: server.mocap, **dict.fromkeys((MOTION, *WEIGHTS.values()), server.motion)}.get(component)
    return service.installed.let_go if service is not None and service.installed is not None else None


def refresh(h, body):
    h.server.component_index.refresh()
    show(h)


def install(h, body):
    index = h.server.component_index
    entry = index.entry(body["id"], body["version"])
    if entry is None:
        return h.json(404, {"error": "unknown_component"})
    if not index.installable(entry):
        return h.json(409, {"error": "not_installable"})
    if not h.server.component_store.install(entry, _release(h.server, entry["id"])):
        return h.json(409, {"error": "busy"})
    show(h, 202)


def cancel(h, body):
    if not h.server.component_store.cancel(body["id"]):
        return h.json(404, {"error": "not_running"})
    show(h)


def remove(h, body):
    server, component = h.server, body["id"]
    release = _release(server, component)
    if component == "voice.gsv" and server.voice_kind == "gsv_cpp":
        release = server.voice.close
    if not server.component_store.remove(component, release):
        return h.json(404, {"error": "not_installed"})
    show(h)
