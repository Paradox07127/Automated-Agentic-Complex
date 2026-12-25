from character.binding import motion_service_available
from infra import plugins
from infra.secrets import ModelError
from infra.plugins_generated import PLUGINS
from models import capabilities
from voice.voice_provider import SERVICES

ACCOUNT_COSTS = ("model", "model_high", "own_account")
BACKGROUND = ("daily_brief", "personal_agent")  # their work runs on the background engine
UNAVAILABLE = ("off", "unavailable")


def account(server, route="chat"):
    if server.character_agent is None:
        return {"ready": False, "error": "character_runtime_unavailable"}
    found = server.character_agent.engine.capability(route)
    return {"ready": found["state"] == "configured", "error": found["reason"]}


def _live_account(server):
    try:
        ready = server.live_key is not None and bool(server.live_key.read())
    except (ModelError, OSError, UnicodeError):
        return {"ready": False, "error": "secret_store_unavailable"}
    if not ready and server.character_agent is not None:
        from live.chat import usable
        ready = usable(server.character_agent.engine)
    return {"ready": ready, "error": None if ready else "missing_api_key"}


def _voice(server, service):
    if server.voice_kind is None:
        return capabilities.item("off", server.voice.state().reason)
    return capabilities.voice(server) if SERVICES.get(server.voice_kind) == service else capabilities.item("unused")


def _engine_down(server):
    return (server.voice_kind is not None and server.voice_kind not in SERVICES
            and capabilities.voice(server)["state"] in ("unavailable", "degraded"))


def _motion(server):
    if not plugins.on("motion_generation"):
        return capabilities.item("off")
    return capabilities.item("configured") if motion_service_available(server) else capabilities.item("unavailable", "no_service")


def _mocap(server):
    if not plugins.on("motion_capture"):
        return capabilities.item("off")
    if not server.mocap.available():
        return capabilities.item("unavailable", "no_service")
    return capabilities.item("unknown")  # MocapService.health() would start and reach the service


def service(server, name):
    if name == "motion":
        return _motion(server)
    if name == "mocap":
        return _mocap(server)
    return _voice(server, name)


def plugin(server, entry):
    on, unmet = plugins.switched(entry["id"]), plugins.unmet(entry["requires"])
    if entry["id"] == "screen_live":
        kernel = _live_account(server) if on else None
    elif entry["id"] == "computer_use":
        live = on and plugins.on("screen_live")
        kernel = account(server) if not live or plugins.on("light_ai") else None
        if live and (not kernel or not kernel["ready"]):
            kernel = {**_live_account(server), "source": "screen_live"}
        else:
            kernel = {**kernel, "source": "kernel"}
    else:
        kernel = account(server, "background" if entry["id"] in BACKGROUND else "chat") if entry["cost"] in ACCOUNT_COSTS else None
    services = {name: service(server, name) for name in entry["required_services"]}
    if not on:
        state = "off"
    elif unmet:
        state = "missing_prerequisite"
    elif kernel is not None and not kernel["ready"]:
        state = "missing_account"
    elif any(found["state"] in UNAVAILABLE for found in services.values()) or entry["id"] == "voice" and _engine_down(server):
        state = "missing_service"
    else:
        state = "usable"
    return {"on": on, "runs": plugins.on(entry["id"]), "unmet": unmet, "state": state, "account": kernel, "services": services}


def collect(server):
    return {entry["id"]: plugin(server, entry) for entry in PLUGINS}
