"""Explicit desktop collaboration. Ordinary chat and ambient observations never enter this router."""
import base64
from functools import wraps

from infra.inputs import clean_secret, valid_header_secret
from infra.secrets import ModelError
from live.chat import ACCOUNTS, CLAUDE, KEY
from live.provider import CLOUD, LUNA, ProviderError, TERRA
from observation.capture import image_size

NAMES = {TERRA: "GPT-6.1 Terra", LUNA: "GPT-6 Luna"}


def _keys(server):
    credential = server.live_key
    payer, model = server.live_serving(wait=True) or (None, None)
    return {"has_key": bool(credential.own()), "shared": bool(credential.shared()), "payer": payer, "model": model}


def _secrets(action):
    """An action that may read or save a key: 503 when the key store does not answer."""
    @wraps(action)
    def answer(h, **body):
        try:
            result = action(h, **body)
        except (ModelError, OSError, UnicodeError):
            result = 503, {"error": "secret_store_unavailable"}
        h.json(*result)
    return answer


@_secrets
def key(h):
    return 200, _keys(h.server)


@_secrets
def models(h):
    """What the user can pick: the models of each account, none and why while it cannot serve, then those that run on an OpenAI key, saved or not."""
    engine, found = h.server.character_agent.engine, []
    for account, backend in ACCOUNTS.items():
        config, before = engine.plan_config(backend, wait=True), CLAUDE if account == "claude" else ""
        if config is None:
            found.append({"account": account, "models": [], "error": engine.no_plan(backend)})
            continue
        try:
            rows, error = [{"id": before + row["id"], "name": ("Claude " if before else "") + row["name"],
                            "efforts": row.get("efforts", [])} for row in engine.plan_models(config)], None
        except ValueError:
            rows, error = [], "models_unavailable"
        found.append({"account": account, "models": rows, "error": error})
    found.append({"account": "key", "models": [{"id": KEY + name, "name": NAMES[name], "efforts": ["none"]} for name in CLOUD], "error": None})
    return 200, {"accounts": found}


@_secrets
def change_key(h, body):
    saved = clean_secret(body["api_key"]) if "api_key" in body else ""
    if "api_key" in body and (not 1 <= len(saved) <= 8192 or not valid_header_secret(saved)):
        return 400, {"error": "invalid_api_key"}
    h.server.live_key.save(saved)
    # Revoke the session and any outstanding handshake only after successful persistence.
    h.server.live.stop("key_changed")
    return 200, _keys(h.server)


@_secrets
def test(h, body):
    return h.server.live.test_connection()


@_secrets
def start(h, body):
    server = h.server
    if server.hidden():
        return 409, {"error": "paused"}
    if server.boarded is None:
        answer = server.live.start(**body)
        with server._switch_lock:  # a program may have boarded before the session was there to refuse it
            if server.boarded is None:
                return answer
            server.live.stop("piloted")
    return 409, {"error": "piloted"}


def state(h):
    h.json(200, h.server.live.state())


def stop(h, body):
    h.json(200, {"stopped": h.server.live.stop("user")})


def invalidate(h, body):
    h.json(200, {"ok": h.server.live.invalidate(**body)})


def input_phase(h, body):
    try:
        result = h.server.live.input(body)
    except ProviderError as error:
        result = 409, {"error": error.code}
    h.json(*result)


def frame(h, body):
    found = _frame(body)
    h.json(*(400, {"error": "invalid_payload"}) if found is None else h.server.live.frame(**found))


def _frame(body):
    """The keyword arguments of LiveSessions.frame; None for what the request schema cannot refuse."""
    if len(body["views"]) != len(body["screens"]) or \
            (body["pid"] > 0, body["window_id"] > 0) != (body["focus"] is not None,) * 2:
        return None
    try:
        jpeg = base64.b64decode(body["jpeg_base64"], validate=True)
    except ValueError:
        return None
    if image_size(jpeg) != ("image/jpeg", body["width"], body["height"]):
        return None
    return {key: body.get(key) for key in (
        "session_id", "capture_id", "pid", "seq", "width", "height", "window_id", "captured_at", "changed",
        "screens", "focus", "views", "changed_rows", "pointer")} | {
        "jpeg": body["jpeg_base64"], "chosen": "chosen" in body}
