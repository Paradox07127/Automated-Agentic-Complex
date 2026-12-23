"""Explicit desktop collaboration. Ordinary chat and ambient observations never enter this router."""
import base64

from infra.secrets import ModelError
from live.commands import input_text
from live.tables import valid_lines
from live.provider import ProviderError
from live.session import FRAME_SIDE
from observation.capture import image_size

def _key(server, method, body):
    credential = server.live_key
    if method == "GET":
        return 200, {"has_key": bool(credential.read())}
    key = body["api_key"].strip() if "api_key" in body else ""
    if "api_key" in body and (not 8 <= len(key) <= 8192 or not key.isascii() or not key.isprintable() or " " in key):
        return 400, {"error": "invalid_api_key"}
    credential.save(key)
    # Revoke the session and any outstanding handshake only after successful persistence.
    server.live.stop("key_changed")
    return 200, {"has_key": bool(key)}


def route(h, method, path):
    live = h.server.live
    if path in ("/live/key", "/live/test", "/live/start"):
        try:
            if path == "/live/key":
                result = _key(h.server, method, h.body() if method == "POST" else None)
            elif path == "/live/test":
                result = live.test_connection()
            elif h.server.screen_paused():
                result = 409, {"error": "paused"}
            else:
                result = live.start(**h.body())
        except (ModelError, OSError, UnicodeError):
            result = 503, {"error": "secret_store_unavailable"}
    elif path == "/live/state":
        result = 200, live.state()
    elif path == "/live/stop":
        result = 200, {"stopped": live.stop("user")}
    else:
        body = h.body()
        result = 400, {"error": "invalid_payload"}
        if path == "/live/invalidate":
            if not ("moving" in body and "error" in body):
                result = 200, {"ok": live.invalidate(**body)}
        elif path == "/live/input":
            if _input(body):
                try:
                    result = live.input(body, h.server.egress)
                except ProviderError as error:
                    result = 409, {"error": error.code}
        elif frame := _frame(body):
            result = live.frame(**frame)
    h.json(*result)
    return True


# phase -> (the mode it comes in, None for any; the keys it needs; the keys it may have) beside session_id, mode, phase
_PHASES = {
    "panel": (None, "", ""), "presence": ("ask", "", ""),
    "bars": ("auto", "token seq bars", ""), "evidence": ("auto", "token seq lines", ""),
    **dict.fromkeys(("armed", "unwatched", "nudge"), ("act", "token", "")),
    **dict.fromkeys(("decline", "practice", "dismiss"), (None, "token", "")),
    "confirm": (None, "token", "text"), "interrupt": (None, "token", "input"),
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
    if phase == "bars":
        return len(body["bars"]) in (0, 2)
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
    desktop, seq = "screens" in body, body["seq"]
    if any((key in body) != desktop for key in ("focus", "views")) or \
            "gap" in body and ("regions" in body or "moved_from" in body) or \
            "moved_from" in body and (desktop or body["moved_from"] >= seq):
        return None
    if desktop:
        if len(body["views"]) != len(body["screens"]) or \
                (body["pid"] > 0, body["window_id"] > 0) != (body["focus"] is not None,) * 2:
            return None
    elif body["pid"] <= 0 or body["window_id"] <= 0 or max(body["width"], body["height"]) > FRAME_SIDE:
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
        "session_id", "capture_id", "pid", "seq", "width", "height", "window_id", "captured_at", "change_ratio",
        "moved_from", "screens", "focus", "views")} | {
        "jpeg": body["jpeg_base64"], "bounds": body["window"], "regions": regions, "gap": "gap" in body}
