"""Plug-in state snapshot: each plug-in's switch and whether it can be used now, read from agentd's existing state
without probing a service or starting work."""
from character.binding import motion_service_available
from infra import plugins
from infra.localtime import wall
from infra.secrets import ModelError
from infra.plugins_generated import PLUGINS
from models import capabilities
from voice.voice_provider import SERVICES

ACCOUNT_COSTS = ("model", "model_high", "own_account")
UNAVAILABLE = ("off", "unavailable")
CAPS = ("daily_budget_usd", "daily_token_cap")


def _item(state, reason=None):
    return {"state": state, "reason": reason}


def account(server):
    """The kernel's readiness as character_agent last reported it."""
    if server.character_agent is None:
        return {"ready": False, "error": "character_runtime_unavailable"}
    found = server.character_agent.capability()
    return {"ready": found["state"] == "configured", "error": found["reason"]}


def _live_account(server):
    try:
        ready = server.live_key is not None and bool(server.live_key.read())
    except (ModelError, OSError, UnicodeError):
        return {"ready": False, "error": "secret_store_unavailable"}
    return {"ready": ready, "error": None if ready else "missing_api_key"}


def _voice(server, service):
    if server.voice_kind is None:  # no provider built: the plug-in is off, there is no character or the build failed
        return _item("off", server.voice.state().reason)
    return capabilities.voice(server) if SERVICES.get(server.voice_kind) == service else _item("unused")


def _engine_down(server):
    """Whether the engine built into the app, which is none of the voice services, cannot speak."""
    return (server.voice_kind is not None and server.voice_kind not in SERVICES
            and capabilities.voice(server)["state"] in ("unavailable", "degraded"))


def _motion(server):
    if server.motion is None or not plugins.on("motion_generation"):
        return _item("off")
    return _item("configured") if motion_service_available(server) else _item("unavailable", "no_service")


def _mocap(server):
    if server.mocap is None:
        return _item("off")
    if server.mocap.service_url is None:
        return _item("unavailable", "no_service")
    return _item("unknown")  # MocapService.health() would start and reach the service


def service(server, name):
    if name == "motion":
        return _motion(server)
    if name == "mocap":
        return _mocap(server)
    return _voice(server, name)


def plugin(server, entry):
    running = plugins.switched(entry["id"])
    unmet = [item for item in entry["requires"] if not any(plugins.on(part) for part in item.split("|"))]
    if entry["id"] == "screen_live":
        kernel = _live_account(server) if running else None
    elif entry["id"] == "computer_use":
        # Either enabled caller can provide the model. Live control never borrows a chat subscription.
        live = running and plugins.on("screen_live")
        kernel = account(server) if not live or plugins.on("light_ai") or plugins.on("harness_bridge") else None
        if live and (not kernel or not kernel["ready"]):
            kernel = {**_live_account(server), "source": "screen_live"}
        else:
            kernel = {**kernel, "source": "kernel"}
    else:
        kernel = account(server) if entry["cost"] in ACCOUNT_COSTS else None
    services = {name: service(server, name) for name in entry["required_services"]}
    if not running:
        state = "off"
    elif unmet:
        state = "missing_prerequisite"
    elif kernel is not None and not kernel["ready"]:
        state = "missing_account"
    elif any(found["state"] in UNAVAILABLE for found in services.values()) or entry["id"] == "voice" and _engine_down(server):
        state = "missing_service"
    else:
        state = "usable"
    return {"running": running, "state": state, "requires_unmet": unmet, "account": kernel, "services": services}


def collect(server):
    """The built-ins' part of GET /plugins: {"plugins": {id: {"running", "state", "requires_unmet", "account",
    "services"}}, "usage": today's usage with the kernel settings' daily caps, "at"}."""
    limits = server.usage.limits()
    usage = {**server.usage.today(), **{key: limits[key] for key in CAPS}}
    return {"plugins": {entry["id"]: plugin(server, entry) for entry in PLUGINS}, "usage": usage, "at": wall()}
