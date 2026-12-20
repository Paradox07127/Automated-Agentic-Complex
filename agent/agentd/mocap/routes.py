"""HTTP routes for the mocap add-on: GET/PUT /mocap/settings, GET /mocap/health, POST /mocap/capture,
POST /mocap/live/frame, POST /mocap/live/stop, and GET /mocap/clips/<id>/(meta|keys|face)."""
import base64
import binascii

from mocap.service import MAX_LIVE_IMAGE_BYTES, ServiceError, check_capture_body, check_options
from route_registry import MOCAP_CLIP_PATH


def _capture(h, svc):
    body = h.body_or_none()
    err = check_capture_body(body)
    if err is not None:
        h.json(400, {"error": err})
        return
    try:
        clip = svc.capture_video(
            body["video_path"].strip(),
            engine=body.get("engine"),
            include_hands=body.get("include_hands"),
            include_face=body.get("include_face"),
            anime_style=body.get("anime_style"),
            max_seconds=body.get("max_seconds", 15.0),
        )
    except ServiceError as error:
        if error.reason == "no_service":
            status = 409
        elif error.reason in ("video_not_found", "unsupported_video_format", "invalid_video_size"):
            status = 400
        else:
            status = 502
        h.json(status, {"error": error.reason})
        return
    h.json(200, {"clip": clip})


def _live_frame(h, svc):
    body = h.body_or_none()
    if not isinstance(body, dict) or not isinstance(body.get("jpeg_b64"), str) or not body["jpeg_b64"].strip() \
            or not isinstance(body.get("stream_id", "default"), str):
        h.json(400, {"error": "invalid_mocap_request"})
        return
    err = check_options(body)
    if err is not None:
        h.json(400, {"error": err})
        return
    try:
        jpeg_bytes = base64.b64decode(body["jpeg_b64"], validate=True)
    except (binascii.Error, ValueError):
        h.json(400, {"error": "invalid_mocap_request"})
        return
    if not jpeg_bytes or len(jpeg_bytes) > MAX_LIVE_IMAGE_BYTES:
        h.json(400, {"error": "invalid_video_size"})
        return
    try:
        dt = float(body.get("dt", 1.0 / 24.0))
    except (TypeError, ValueError):
        h.json(400, {"error": "invalid_mocap_request"})
        return
    try:
        res = svc.live_frame(
            jpeg_bytes,
            stream_id=body.get("stream_id", "default")[:64],
            engine=body.get("engine"),
            include_hands=body.get("include_hands"),
            include_face=body.get("include_face"),
            anime_style=body.get("anime_style"),
            dt=dt,
        )
    except ServiceError as error:
        status = 409 if error.reason in ("no_service", "stream_ended") else 502
        h.json(status, {"error": error.reason})
        return
    h.json(200, res)


def _live_stop(h, svc):
    body = h.body_or_none()
    stream_id = body["stream_id"][:64] if isinstance(body, dict) and isinstance(body.get("stream_id"), str) else "default"
    h.json(200, svc.stop_live(stream_id=stream_id))


def route(h, method, path):
    svc = h.server.mocap
    clip = MOCAP_CLIP_PATH.fullmatch(path)
    if path not in ("/mocap/settings", "/mocap/health", "/mocap/capture", "/mocap/live/frame", "/mocap/live/stop") and clip is None:
        return False
    if svc is None:
        h.json(503, {"error": "no_mocap"})
        return True
    if clip is not None:
        found = svc.store.get(clip[1])
        part = clip[2]
        if found is None or (part == "face" and found[2] is None):
            h.json(404, {"error": "unknown_mocap_clip"})
        elif part == "meta":
            h.send_bytes(found[0], "application/json")
        elif part == "keys":
            h.send_bytes(found[1], "application/octet-stream")
        else:
            h.send_bytes(found[2], "application/json")
    elif path == "/mocap/health":
        h.json(200, svc.health())
    elif path == "/mocap/capture":
        _capture(h, svc)
    elif path == "/mocap/live/frame":
        _live_frame(h, svc)
    elif path == "/mocap/live/stop":
        _live_stop(h, svc)
    elif method == "GET":
        h.json(200, svc.settings.public())
    else:
        body = h.body_or_none()
        status, reply = svc.settings.update(body)
        h.json(status, reply)
    return True
