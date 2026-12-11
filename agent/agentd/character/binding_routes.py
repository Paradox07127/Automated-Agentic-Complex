"""GET and PUT /characters/<id>/binding."""
from brain.persona import LOCALIZED, validate_i18n
from motion.settings import BACKENDS
from route_registry import CHARACTER_BINDING_PATH


def _overrides(body):
    """True for a PUT body of motion {"driver"} and persona {"overrides" of localized card fields}, each one null to
    clear it."""
    if not isinstance(body, dict) or not body or not set(body) <= {"motion", "persona"}:
        return False
    motion, persona = body.get("motion"), body.get("persona")
    if motion is not None and not (isinstance(motion, dict) and set(motion) == {"driver"}
                                   and motion["driver"] in BACKENDS):
        return False
    if persona is None:
        return True
    if not (isinstance(persona, dict) and set(persona) == {"overrides"} and isinstance(persona["overrides"], dict)):
        return False
    try:
        validate_i18n({"i18n": {"en": persona["overrides"]}})
    except ValueError:
        return False
    return True


def route(h, method, path):
    match = CHARACTER_BINDING_PATH.fullmatch(path)
    if match is None:
        return False
    cid, bindings = match[1], getattr(h.server, "bindings", None)
    if bindings is None:  # agentd answers HTTP before main() builds the bindings
        h.json(503, {"error": "no_bindings"})
        return True
    body = h.body_or_none() if method == "PUT" else None
    if method == "PUT" and not _overrides(body):
        h.json(400, {"error": "invalid_payload"})
        return True
    try:
        bindings.effective(cid)
    except ValueError:
        h.json(404, {"error": "unknown_character"})
        return True
    if method == "PUT":
        bindings.set_overrides(cid, **body)
    h.json(200, bindings.effective(cid))
    return True
