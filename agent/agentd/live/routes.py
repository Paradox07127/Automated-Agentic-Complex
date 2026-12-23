"""Explicit desktop collaboration. Ordinary chat and ambient observations never enter this router."""
import base64
import math

from infra.secrets import ModelError
from live.commands import input_text
from live.tables import valid_lines
from live.geometry import contains, overlaps, tile_count
from live.provider import ProviderError
from live.session import DESKTOP_SIDE, FRAME_SIDE
from live.turn import STILL
from observation.capture import image_size

def _key(server, method, body):
    credential = server.live_key
    if method == "GET":
        return 200, {"has_key": bool(credential.read())}
    key = body["api_key"].strip() if "api_key" in body else ""  # else {"clear_key": true}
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
            if _envelope(body) and not ("moving" in body and "error" in body):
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
    "text": (None, "text", "request_id draft_id target"), "pcm": (None, "pcm", "request_id"),
    **dict.fromkeys(("begin", "commit", "discard", "end"), (None, "", "request_id")),
}


def _input(body):
    """Whether body holds what the request schema cannot ask of its phase."""
    phase, has = body["phase"], set(body) - {"session_id", "mode", "phase"}
    if phase not in _PHASES:
        return False
    mode, needs, may = _PHASES[phase]
    needs = set(needs.split())
    if not body["session_id"] or mode not in (None, body["mode"]) or not needs <= has <= needs | set(may.split()) or \
            not all(1 <= len(body[key]) <= 64 for key in ("draft_id", "request_id") if key in has) or \
            body.get("seq", 0) < 0 or "input" in has and body["input"] not in STILL or \
            "target" in has and ("unbound" in has or "draft_id" not in has or not _target(body["target"])):
        return False
    if phase == "bars":
        return len(body["bars"]) in (0, 2) and all(map(_rect, body["bars"]))
    if phase == "evidence":
        return valid_lines(body["lines"])
    if phase == "confirm":
        return "text" not in has or input_text(body["text"])
    if phase == "text":
        text = body["text"]
        return isinstance(text, str) and bool(text.strip()) and len(text) <= 2000 and \
            ("draft_id" not in has or body["mode"] == "auto" and "request_id" in has)
    if phase == "pcm":
        try:
            return 0 < len(body["pcm"]) <= 32000 and len(base64.b64decode(body["pcm"], validate=True)) % 2 == 0
        except ValueError:
            return False
    return True


def _target(target):
    return target["pid"] > 0 and target["window_id"] > 0 and _rect(target["bounds"]) and \
        1 <= len(target.get("focus_id", "-")) <= 128 and \
        ("caret_offset" not in target or "focus_id" in target and target["caret_offset"] >= 0)


def _rect(bounds):
    return all(map(math.isfinite, bounds.values())) and bounds["width"] > 0 and bounds["height"] > 0


def _envelope(body):
    return body["session_id"] and 0 < len(body["capture_id"]) <= 64 and body["seq"] >= 0


def _frame(body):
    """The keyword arguments of LiveSessions.frame; None for what the request schema cannot refuse."""
    desktop, seq = "screens" in body, body["seq"]
    if not _envelope(body) or any((key in body) != desktop for key in ("focus", "views", "left")) or \
            "gap" in body and ("regions" in body or "moved_from" in body) or \
            "moved_from" in body and (desktop or not 0 <= body["moved_from"] < seq) or \
            not 0 <= body.get("capture_ms", 0) <= 60000:
        return None
    side = DESKTOP_SIDE if desktop else FRAME_SIDE
    pid, wid, bounds = body["pid"], body["window_id"], body["window"]
    if not (_rect(bounds) and 0 < body["width"] <= side and 0 < body["height"] <= side
            and math.isfinite(body["captured_at"]) and 0 <= body["change_ratio"] <= 1):
        return None
    if desktop:
        screens, focus = body["screens"], body["focus"]
        if not screens or not all(map(_rect, screens)):
            return None
        views = body["views"]
        image = dict(x=0, y=0, width=body["width"], height=body["height"])
        if len(views) != len(screens):
            return None
        for i, view in enumerate(views):
            if not _rect(view) or not all(isinstance(v, int) for v in view.values()) or not contains(image, **view) \
                    or any(overlaps(view, other) for other in views[:i]):
                return None
        if not ((pid == wid == 0 and focus is None) or (pid > 0 and wid > 0 and focus and _rect(focus))):
            return None
        left = body["left"]
        if left is not None:
            if not focus or not _target(left):
                return None
            source = left["bounds"]
            if left["window_id"] == wid or source["x"] + source["width"] > focus["x"] \
                    or not any(contains(screen, **source) for screen in screens) \
                    or source["y"] >= focus["y"] + focus["height"] or focus["y"] >= source["y"] + source["height"]:
                return None
        for axis, length in (("x", "width"), ("y", "height")):
            if min(d[axis] for d in screens) != bounds[axis] or \
                    max(d[axis] + d[length] for d in screens) != bounds[axis] + bounds[length]:
                return None
    elif pid <= 0 or wid <= 0:
        return None
    regions = None
    try:
        if "regions" in body:
            entry = body["regions"]
            count = tile_count(body["width"], body["height"])
            if not 0 <= entry["base_seq"] < seq or len(entry["changed"]) > 4 * ((count + 2) // 3):
                return None
            flags = base64.b64decode(entry["changed"], validate=True)
            if len(flags) != count or not set(flags) <= {0, 1}:
                return None
            regions = entry["base_seq"], flags
        jpeg = base64.b64decode(body["jpeg_base64"], validate=True)
    except ValueError:
        return None
    if image_size(jpeg) != ("image/jpeg", body["width"], body["height"]):
        return None
    return {key: body.get(key) for key in (
        "session_id", "capture_id", "pid", "seq", "width", "height", "window_id", "captured_at", "change_ratio",
        "moved_from", "capture_ms", "screens", "focus", "views", "left")} | {
        "jpeg": body["jpeg_base64"], "bounds": bounds, "regions": regions, "gap": "gap" in body}
