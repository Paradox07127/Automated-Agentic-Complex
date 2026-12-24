"""Explicit desktop collaboration. Ordinary chat and ambient observations never enter this router."""
import base64
from functools import wraps

from infra.secrets import ModelError
from live.commands import input_text
from live.tables import valid_lines
from live.provider import ProviderError
from observation.capture import image_size

def _keys(credential):
    return {"has_key": bool(credential.own()), "shared": bool(credential.shared())}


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
    return 200, _keys(h.server.live_key)


@_secrets
def change_key(h, body):
    saved = body["api_key"].strip() if "api_key" in body else ""
    if "api_key" in body and (not 8 <= len(saved) <= 8192 or not saved.isascii() or not saved.isprintable() or " " in saved):
        return 400, {"error": "invalid_api_key"}
    h.server.live_key.save(saved)
    # Revoke the session and any outstanding handshake only after successful persistence.
    h.server.live.stop("key_changed")
    return 200, _keys(h.server.live_key)


@_secrets
def test(h, body):
    return h.server.live.test_connection()


@_secrets
def start(h, body):
    return (409, {"error": "paused"}) if h.server.hidden() else h.server.live.start(**body)


def state(h):
    h.json(200, h.server.live.state())


def stop(h, body):
    h.json(200, {"stopped": h.server.live.stop("user")})


def invalidate(h, body):
    h.json(200, {"ok": h.server.live.invalidate(**body)})


def input_phase(h, body):
    result = 400, {"error": "invalid_payload"}
    if _input(body):
        try:
            result = h.server.live.input(body)
        except ProviderError as error:
            result = 409, {"error": error.code}
    h.json(*result)


def frame(h, body):
    found = _frame(body)
    h.json(*(400, {"error": "invalid_payload"}) if found is None else h.server.live.frame(**found))


# phase -> (the mode it comes in, None for any; the keys it needs; the keys it may have) beside session_id, mode, phase
_PHASES = {
    "panel": (None, "", ""), "presence": ("ask", "", ""),
    "evidence": ("auto", "token seq lines", ""),
    "aside": ("act", "token", ""),
    **dict.fromkeys(("decline", "dismiss"), (None, "token", "")),
    "confirm": (None, "token", "text"), "interrupt": (None, "token", ""),
    "draft_begin": ("auto", "draft_id", "target unbound"),
    **dict.fromkeys(("draft_ready", "draft_discard"), ("auto", "draft_id", "")),
    "text": (None, "text", "request_id draft_id target"), "end": (None, "", "request_id"),
}


def _input(body):
    phase, has = body["phase"], set(body) - {"session_id", "mode", "phase"}
    if phase not in _PHASES:
        return False
    mode, needs, may = _PHASES[phase]
    needs = set(needs.split())
    if mode not in (None, body["mode"]) or not needs <= has <= needs | set(may.split()) or {"target", "unbound"} <= has:
        return False
    if phase == "evidence":
        return valid_lines(body["lines"])
    if phase == "confirm":
        return "text" not in has or input_text(body["text"])
    if phase == "text":
        text = body["text"]
        return isinstance(text, str) and bool(text.strip()) and len(text) <= 2000 and \
            ("draft_id" not in has or body["mode"] == "auto" and "request_id" in has)
    return True


def _frame(body):
    """The keyword arguments of LiveSessions.frame; None for what the request schema cannot refuse."""
    seq = body["seq"]
    if "gap" in body and "regions" in body or len(body["views"]) != len(body["screens"]) or \
            (body["pid"] > 0, body["window_id"] > 0) != (body["focus"] is not None,) * 2:
        return None
    regions = None
    try:
        if "regions" in body:
            entry = body["regions"]
            if entry["base_seq"] >= seq:
                return None
            regions = entry["base_seq"], base64.b64decode(entry["changed"], validate=True)
        jpeg = base64.b64decode(body["jpeg_base64"], validate=True)
    except ValueError:
        return None
    if image_size(jpeg) != ("image/jpeg", body["width"], body["height"]):
        return None
    return {key: body.get(key) for key in (
        "session_id", "capture_id", "pid", "seq", "width", "height", "window_id", "captured_at",
        "screens", "focus", "views")} | {
        "jpeg": body["jpeg_base64"], "regions": regions, "gap": "gap" in body, "chosen": "chosen" in body}
