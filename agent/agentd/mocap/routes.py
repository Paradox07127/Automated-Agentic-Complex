"""HTTP routes for the mocap add-on: GET/PUT /mocap/settings, GET /mocap/health, POST /mocap/capture,
and GET /mocap/clips/<id>/(meta|keys|face)."""
from mocap.service import ServiceError, check_capture_body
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


def route(h, method, path):
    svc = getattr(h.server, "mocap", None)
    clip = MOCAP_CLIP_PATH.fullmatch(path)
    if path not in ("/mocap/settings", "/mocap/health", "/mocap/capture") and clip is None:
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
