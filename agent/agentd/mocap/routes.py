"""HTTP routes for the mocap add-on: GET/PUT /mocap/settings, GET /mocap/health, POST /mocap/capture,
GET /mocap/live/stream (a WebSocket, see MocapService.live_stream), and GET /mocap/clips/<id>/(meta|keys|face)."""
from infra.websocket import accept
from mocap.service import MAX_LIVE_MESSAGE, ServiceError, check_capture_body
from route_registry import MOCAP_CLIP_PATH


def _capture(h, svc):
    body = h.body()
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
    elif path == "/mocap/live/stream":
        _live_stream(h, svc)
    elif method == "GET":
        h.json(200, svc.settings.public())
    else:
        body = h.body_or_none()
        status, reply = svc.settings.update(body)
        h.json(status, reply)
    return True
