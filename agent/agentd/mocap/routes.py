"""The video motion capture routes; server.mocap is the MocapService."""
from infra.websocket import accept
from mocap.service import MAX_LIVE_MESSAGE, MAX_SECONDS, MIN_SECONDS, ServiceError
from mocap.settings import DEFAULT
from route_registry import MOCAP_CLIP_PATH


def _capture(h, svc):
    body = h.body()
    video_path, seconds = body["video_path"].strip(), body.get("max_seconds", 15.0)
    if not video_path:
        return h.json(400, {"error": "invalid_mocap_request"})
    if not MIN_SECONDS <= seconds <= MAX_SECONDS:
        return h.json(400, {"error": "invalid_max_seconds"})
    try:
        clip = svc.capture_video(video_path, seconds, **{key: body[key] for key in DEFAULT if key in body})
    except ServiceError as error:
        if error.reason == "no_service":
            status = 409
        elif error.reason in ("video_not_found", "unsupported_video_format", "invalid_video_size"):
            status = 400
        else:
            status = 502
        return h.json(status, {"error": error.reason})
    h.json(200, {"clip": clip})


def _live_stream(h, svc):
    from websockets.exceptions import InvalidHandshake
    h._replied = True
    try:
        ws = accept(h, MAX_LIVE_MESSAGE)
    except InvalidHandshake:
        return
    with ws:
        reason = svc.live_stream(ws)
    if reason not in (None, "no_service"):
        name = h._route_name()
        h.server.errors.record(reason, f"{name} ended", req=name)


def route(h, method, path):
    svc = h.server.mocap
    clip = MOCAP_CLIP_PATH.fullmatch(path)
    if path not in ("/mocap/settings", "/mocap/health", "/mocap/capture", "/mocap/live/stream") and clip is None:
        return False
    if svc is None:
        h.json(503, {"error": "no_mocap"})
        return True
    if clip is not None:
        found, part = svc.store.get(clip[1]), ("meta", "keys", "face").index(clip[2])
        if found is None or found[part] is None:
            h.json(404, {"error": "unknown_mocap_clip"})
        else:
            h.send_bytes(found[part], "application/octet-stream" if clip[2] == "keys" else "application/json")
    elif path == "/mocap/health":
        h.json(200, svc.health())
    elif path == "/mocap/capture":
        _capture(h, svc)
    elif path == "/mocap/live/stream":
        _live_stream(h, svc)
    elif method == "GET":
        h.json(200, svc.settings.public())
    else:
        h.json(*svc.settings.update(h.body()))
    return True
