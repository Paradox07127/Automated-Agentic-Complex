"""Explicit desktop collaboration. Ordinary chat and ambient observations never enter this router."""
import base64
import binascii
import math

from infra.secrets import ModelError
from live.commands import input_text
from live.tables import valid_lines
from live.geometry import contains, overlaps, tile_count
from live.provider import ProviderError
from live.session import DESKTOP_SIDE, FRAME_SIDE, PLUGIN
from live.turn import STILL
from observation.capture import image_size

BOUNDS = ("x", "y", "width", "height")


def _key(server, method, body):
    credential = server.live_key
    if credential is None:
        return 503, {"error": "secret_store_unavailable"}
    if method == "GET":
        return 200, {"has_key": bool(credential.read())}
    if isinstance(body, dict) and set(body) == {"api_key"} and isinstance(body["api_key"], str):
        key = body["api_key"].strip()
        if not 8 <= len(key) <= 8192 or not key.isascii() or not key.isprintable() or " " in key:
            return 400, {"error": "invalid_api_key"}
    elif isinstance(body, dict) and set(body) == {"clear_key"} and body["clear_key"] is True:
        key = ""
    else:
        return 400, {"error": "invalid_payload"}
    credential.save(key)
    # Revoke the session and any outstanding handshake only after successful persistence.
    server.live.stop("key_changed")
    return 200, {"has_key": bool(key)}


def route(h, method, path):
    live = h.server.live
    if path not in ("/live/key", "/live/test", "/live/start", "/live/stop", "/live/frame", "/live/state", "/live/input", "/live/invalidate"):
        return False
    if not live.enabled():
        live.stop("plugin_off")
        h.json(409, {"error": "plugin_off", "plugin": PLUGIN})
    elif path in ("/live/key", "/live/test", "/live/start"):
        try:
            if path == "/live/key":
                result = _key(h.server, method, h.body_or_none() if method == "POST" else None)
            elif path == "/live/test":
                result = live.test_connection()
            else:
                result = _start(h.server, h.body_or_none())
        except (ModelError, OSError, UnicodeError):
            result = 503, {"error": "secret_store_unavailable"}
        h.json(*result)
    elif path == "/live/invalidate":
        body = h.body_or_none()
        if not _envelope(body) or set(body) - {"seq", "session_id", "capture_id", "error", "moving"} \
                or "moving" in body and (body["moving"] is not True or "error" in body) \
                or body.get("error") not in (None, "permission_denied", "capture_failed", "blocked"):
            h.json(400, {"error": "invalid_payload"})
        else:
            h.json(200, {"ok": live.invalidate(**body)})
    elif path == "/live/state":
        h.json(200, live.state())
    elif path == "/live/input":
        data = _input(h.body_or_none())
        if not data:
            h.json(400, {"error": "invalid_payload"})
        else:
            try:
                h.json(*live.input(data, h.server.egress))
            except ProviderError as error:
                h.json(409, {"error": error.code})
    elif path == "/live/stop":
        h.json(200, {"stopped": live.stop("user")})
    else:
        frame = _frame(h.body_or_none())
        if frame is None:
            h.json(400, {"error": "invalid_payload"})
        else:
            h.json(*live.frame(**frame))
    return True


def _start(server, body):
    if not isinstance(body, dict) or set(body) != {"scope", "fps", "video"} or not isinstance(body["video"], bool) \
            or body["scope"] not in ("display", "desktop", "window") \
            or not _whole(body["fps"]) or body["fps"] not in (30, 60):
        return 400, {"error": "invalid_payload"}
    if server.screen_paused():
        return 409, {"error": "paused"}
    return server.live.start(**body)


def _input(body):
    if not isinstance(body, dict) or not isinstance(body.get("session_id"), str) or not body["session_id"]:
        return None
    if body.get("mode") not in ("auto", "ask", "guide", "act"):
        return None
    keys = {"session_id", "mode", "phase"}
    if body.get("phase") == "bars":
        bars = body.get("bars")
        if set(body) == keys | {"token", "seq", "bars"} and body["mode"] == "auto" and _whole(body["seq"]) and body["seq"] >= 0 and \
                isinstance(body["token"], str) and isinstance(bars, list) and len(bars) in (0, 2) and all(map(_rect, bars)):
            return body
        return None
    if body.get("phase") == "evidence":
        return body if set(body) == keys | {"token", "seq", "lines"} and body["mode"] == "auto" and _whole(body["seq"]) and body["seq"] >= 0 \
            and isinstance(body["token"], str) and valid_lines(body["lines"]) else None
    if body.get("phase") == "panel":
        return body if set(body) == keys else None
    if body.get("phase") == "presence":
        return body if set(body) == keys and body["mode"] == "ask" else None
    if body.get("phase") == "confirm" and "text" in body:
        return body if set(body) == keys | {"token", "text"} and isinstance(body["token"], str) and input_text(body["text"]) else None
    if body.get("phase") in ("armed", "unwatched", "nudge"):
        return body if body["mode"] == "act" and set(body) == keys | {"token"} and isinstance(body["token"], str) else None
    if body.get("phase") == "interrupt" and "input" in body:
        return body if set(body) == keys | {"token", "input"} and isinstance(body["token"], str) and \
            body["input"] in STILL else None
    if body.get("phase") in ("confirm", "decline", "interrupt", "practice", "dismiss"):
        return body if set(body) == keys | {"token"} and isinstance(body["token"], str) else None
    if "draft_id" in body:
        draft = body["draft_id"]
        if body["mode"] != "auto" or not isinstance(draft, str) or not 1 <= len(draft) <= 64:
            return None
        keys.add("draft_id")
        if body.get("phase") == "draft_begin" and body.get("unbound") is True:
            keys.add("unbound")
        elif body.get("phase") in ("draft_begin", "text") and "target" in body:
            target = body["target"]
            if not isinstance(target, dict):
                return None
            fields = {"pid", "window_id", "bounds"}
            if "focus_id" in target:
                if not isinstance(target["focus_id"], str) or not 0 < len(target["focus_id"]) <= 128:
                    return None
                fields.add("focus_id")
                if "caret_offset" in target:
                    if not _whole(target["caret_offset"]) or target["caret_offset"] < 0:
                        return None
                    fields.add("caret_offset")
            if set(target) != fields or not _rect(target["bounds"]) or \
                    not all(_whole(target[k]) and target[k] > 0 for k in ("pid", "window_id")):
                return None
            keys.add("target")
        if body.get("phase") in ("draft_begin", "draft_ready", "draft_discard"):
            return body if set(body) == keys else None
        if body.get("phase") != "text" or "request_id" not in body:
            return None
    if "request_id" in body:
        if not isinstance(body["request_id"], str) or not 1 <= len(body["request_id"]) <= 64:
            return None
        keys.add("request_id")
    if body.get("phase") == "text" and set(body) == keys | {"text"}:
        text = body.get("text")
        return body if isinstance(text, str) and text.strip() and len(text) <= 2000 else None
    if body.get("phase") in ("begin", "commit", "discard", "end") and set(body) == keys:
        return body
    if body.get("phase") == "pcm" and set(body) == keys | {"pcm"}:
        try:
            data = body["pcm"]
            if isinstance(data, str) and 0 < len(data) <= 32000:
                pcm = base64.b64decode(data, validate=True)
                if pcm and len(pcm) % 2 == 0:
                    return body
        except ValueError:
            pass
    return None


def _rect(bounds):
    return isinstance(bounds, dict) and set(bounds) == set(BOUNDS) and all(_number(bounds[k]) for k in BOUNDS) \
        and bounds["width"] > 0 and bounds["height"] > 0


def _envelope(body):
    return isinstance(body, dict) and isinstance(body.get("session_id"), str) and bool(body["session_id"]) \
        and isinstance(body.get("capture_id"), str) and 0 < len(body["capture_id"]) <= 64 \
        and _whole(body.get("seq")) and body["seq"] >= 0


def _frame(body):
    """The keyword arguments of LiveSessions.frame from a /live/frame body: seq, jpeg_base64 (a JPEG of width by
    height pixels, its long side FRAME_SIDE at most), window_id, window (its bounds in points), captured_at (wall-clock
    seconds), change_ratio (0 to 1); None when any is missing or wrong."""
    if not _envelope(body):
        return None
    desktop = "screens" in body
    side = DESKTOP_SIDE if desktop else FRAME_SIDE
    keys = {"session_id", "capture_id", "pid", "seq", "jpeg_base64", "width", "height", "window_id", "window",
            "captured_at", "change_ratio"}
    if "moved_from" in body:
        if desktop or not _whole(body["moved_from"]) or not 0 <= body["moved_from"] < body["seq"] or "gap" in body:
            return None
        keys.add("moved_from")
    if "regions" in body:
        keys.add("regions")
    elif "gap" in body and body["gap"] is True:
        keys.add("gap")
    if "capture_ms" in body:
        if not _number(body["capture_ms"]) or not 0 <= body["capture_ms"] <= 60000:
            return None
        keys.add("capture_ms")
    if set(body) != keys | ({"screens", "focus", "views", "left"} if desktop else set()):
        return None
    pid, wid, bounds = body["pid"], body["window_id"], body["window"]
    if not (_whole(pid) and _whole(wid) and _rect(bounds) and _whole(body["width"]) and _whole(body["height"])
            and 0 < body["width"] <= side and 0 < body["height"] <= side
            and _number(body["captured_at"]) and _number(body["change_ratio"]) and 0 <= body["change_ratio"] <= 1
            and isinstance(body["jpeg_base64"], str)):
        return None
    if desktop:
        screens, focus = body["screens"], body["focus"]
        if not isinstance(screens, list) or not screens or not all(_rect(d) for d in screens):
            return None
        views = body["views"]
        image = dict(x=0, y=0, width=body["width"], height=body["height"])
        if not isinstance(views, list) or len(views) != len(screens):
            return None
        for i, view in enumerate(views):
            if not _rect(view) or not all(_whole(v) for v in view.values()) or not contains(image, **view) \
                    or any(overlaps(view, other) for other in views[:i]):
                return None
        if not ((pid == wid == 0 and focus is None) or (pid > 0 and wid > 0 and _rect(focus))):
            return None
        left = body["left"]
        if left is not None:
            if not focus or not isinstance(left, dict) or set(left) != {"pid", "window_id", "bounds"} \
                    or not _rect(left["bounds"]) or not all(_whole(left[k]) and left[k] > 0 for k in ("pid", "window_id")):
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
            if not isinstance(entry, dict) or set(entry) != {"base_seq", "changed"} or not _whole(entry["base_seq"]) or \
                    not 0 <= entry["base_seq"] < body["seq"] or not isinstance(entry["changed"], str):
                return None
            count = tile_count(body["width"], body["height"])
            if len(entry["changed"]) > 4 * ((count + 2) // 3):
                return None
            flags = base64.b64decode(entry["changed"], validate=True)
            if len(flags) != count or not set(flags) <= {0, 1}:
                return None
            regions = entry["base_seq"], flags
        jpeg = base64.b64decode(body["jpeg_base64"], validate=True)
    except (binascii.Error, ValueError):
        return None
    if image_size(jpeg) != ("image/jpeg", body["width"], body["height"]):
        return None
    return {"session_id": body["session_id"], "capture_id": body["capture_id"], "pid": pid, "seq": body["seq"], "jpeg": body["jpeg_base64"], "width": body["width"], "height": body["height"],
            "window_id": body["window_id"], "bounds": bounds, "captured_at": body["captured_at"],
            "regions": regions, "gap": body.get("gap", False), "moved_from": body.get("moved_from"),
            **({"capture_ms": body["capture_ms"]} if "capture_ms" in body else {}),
            "change_ratio": body["change_ratio"], "screens": body.get("screens"),
            "focus": body.get("focus"), "views": body.get("views"), "left": body.get("left")}


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
