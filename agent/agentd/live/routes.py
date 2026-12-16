"""POST /live/start, /live/stop and /live/frame, GET /live/state: the live session server.live runs, refused with
409 plugin_off while the screen_live plug-in is off."""
import base64
import binascii
import math

from live.session import FRAME_SIDE, PLUGIN
from observation.capture import image_size

BOUNDS = ("x", "y", "width", "height")


def route(h, method, path):
    live = h.server.live
    if path not in ("/live/start", "/live/stop", "/live/frame", "/live/state", "/live/invalidate"):
        return False
    if not live.enabled():
        live.stop()
        h.json(409, {"error": "plugin_off", "plugin": PLUGIN})
    elif path == "/live/invalidate":
        body = h.body_or_none()
        if not _envelope(body) or set(body) - {"seq", "session_id", "error"} \
                or body.get("error") not in (None, "permission_denied", "capture_failed"):
            h.json(400, {"error": "invalid_payload"})
        else:
            h.json(200, {"ok": live.invalidate(**body)})
    elif path == "/live/state":
        h.json(200, live.state())
    elif path == "/live/start":
        if h.server.screen_paused():
            h.json(409, {"error": "paused"})
        else:
            h.json(*live.start())
    elif path == "/live/stop":
        h.json(200, {"stopped": live.stop()})
    else:
        frame = _frame(h.body_or_none())
        if frame is None:
            h.json(400, {"error": "invalid_payload"})
        else:
            h.json(*live.frame(**frame))
    return True


def _envelope(body):
    return isinstance(body, dict) and isinstance(body.get("session_id"), str) and bool(body["session_id"]) \
        and _whole(body.get("seq")) and body["seq"] >= 0


def _frame(body):
    """The keyword arguments of LiveSessions.frame from a /live/frame body: seq, jpeg_base64 (a JPEG of width by
    height pixels, its long side FRAME_SIDE at most), window_id, window (its bounds in points), captured_at (wall-clock
    seconds), change_ratio (0 to 1); None when any is missing or wrong."""
    if not _envelope(body):
        return None
    pid = body.get("pid")
    if not _whole(pid) or pid <= 0:
        return None
    if set(body) != {"session_id", "pid", "seq", "jpeg_base64", "width", "height", "window_id", "window",
                                                   "captured_at", "change_ratio"}:
        return None
    bounds = body["window"]
    if not (_whole(body["window_id"]) and body["window_id"] > 0
            and _whole(body["width"]) and _whole(body["height"]) and 0 < body["width"] <= FRAME_SIDE
            and 0 < body["height"] <= FRAME_SIDE and isinstance(bounds, dict) and set(bounds) == set(BOUNDS)
            and all(_number(bounds[k]) for k in BOUNDS) and bounds["width"] > 0 and bounds["height"] > 0
            and _number(body["captured_at"]) and _number(body["change_ratio"]) and 0 <= body["change_ratio"] <= 1
            and isinstance(body["jpeg_base64"], str)):
        return None
    try:
        jpeg = base64.b64decode(body["jpeg_base64"], validate=True)
    except binascii.Error:
        return None
    if image_size(jpeg) != ("image/jpeg", body["width"], body["height"]):
        return None
    return {"session_id": body["session_id"], "pid": pid, "seq": body["seq"], "jpeg": jpeg, "width": body["width"], "height": body["height"],
            "window_id": body["window_id"], "bounds": bounds, "captured_at": body["captured_at"],
            "change_ratio": body["change_ratio"]}


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
