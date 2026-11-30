"""HTTP routes for the mocap add-on: GET/PUT /mocap/settings, GET /mocap/health, POST /mocap/capture,
POST /mocap/live/frame, POST /mocap/live/stop, and GET /mocap/clips/<id>/(meta|keys|face)."""
import base64
import binascii

from mocap.service import MAX_LIVE_IMAGE_BYTES, ServiceError, check_capture_body
from route_registry import MOCAP_CLIP_PATH


def _bytes(h, data, content_type):
    h.send_response(200)
    h.send_header("Content-Type", content_type)
    h.send_header("Cache-Control", "no-store")
    h.send_header("Content-Length", str(len(data)))
    h.end_headers()
    h.wfile.write(data)


def _capture(h, svc):
    try:
        body = h.body()
    except ValueError:
        body = None
    err = check_capture_body(body)
    if err is not None:
        h.json(400, {"error": err})
        return
    try:
        clip = svc.capture_video(
            body["video_path"].strip() if isinstance(body.get("video_path"), str) else None,
            video_url=body["video_url"].strip() if isinstance(body.get("video_url"), str) else None,
            engine=body.get("engine"),
            include_hands=body.get("include_hands"),
            include_face=body.get("include_face"),
            anime_style=body.get("anime_style"),
            max_seconds=body.get("max_seconds", 15.0),
        )
    except ServiceError as error:
        if error.reason == "no_service":
            status = 409
        elif error.reason in ("video_not_found", "unsupported_video_format", "invalid_video_size", "invalid_url", "url_blocked"):
            status = 400
        elif error.reason in ("yt_dlp_required", "ffmpeg_missing"):
            status = 422
        else:
            status = 502
        h.json(status, {"error": error.reason})
        return
    h.json(200, {"clip": clip})


def _live_frame(h, svc):
    try:
        body = h.body()
    except ValueError:
        body = None
    if not isinstance(body, dict) or not isinstance(body.get("jpeg_b64"), str) or not body["jpeg_b64"].strip():
        h.json(400, {"error": "invalid_mocap_request"})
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
            stream_id=str(body.get("stream_id", "default"))[:64],
            engine=body.get("engine"),
            include_hands=body.get("include_hands"),
            include_face=body.get("include_face"),
            anime_style=body.get("anime_style"),
            dt=dt,
        )
    except ServiceError as error:
        status = 409 if error.reason == "no_service" else 502
        h.json(status, {"error": error.reason})
        return
    h.json(200, res)


def _live_stop(h, svc):
    try:
        body = h.body()
    except ValueError:
        body = {}
    stream_id = str((body or {}).get("stream_id", "default"))[:64] if isinstance(body, dict) else "default"
    h.json(200, svc.stop_live(stream_id=stream_id))


def route(h, method, path):
    svc = getattr(h.server, "mocap", None)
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
            _bytes(h, found[0], "application/json")
        elif part == "keys":
            _bytes(h, found[1], "application/octet-stream")
        else:
            _bytes(h, found[2], "application/json")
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
        try:
            body = h.body()
        except ValueError:
            body = None
        status, reply = svc.settings.update(body)
        h.json(status, reply)
    return True
