from infra.service_http import ServiceError
from infra.websocket import accept
from mocap.service import MAX_LIVE_MESSAGE


def settings(h):
    h.json(200, h.server.mocap.settings.public())


def change_settings(h):
    h.json(*h.server.mocap.settings.update(h.body()))


def health(h):
    h.json(200, h.server.mocap.health())


def capture(h, body):
    video_path, seconds = body["video_path"].strip(), body.get("max_seconds", 15.0)
    try:
        motion = h.server.mocap.capture_video(video_path, seconds)
    except ServiceError as error:
        if error.reason in ("no_service", "character_changed"):
            status = 409
        elif error.reason in ("video_not_found", "unsupported_video_format", "invalid_video_size", "no_person"):
            status = 400
        else:
            status = 502
        return h.json(status, {"error": error.reason})
    h.json(200, {"motion": motion})


def live_stream(h):
    from websockets.exceptions import InvalidHandshake
    h._replied = True
    try:
        ws = accept(h, MAX_LIVE_MESSAGE)
    except InvalidHandshake:
        return
    with ws:
        reason = h.server.mocap.live_stream(ws)
    if reason not in (None, "no_service"):
        name = h._route_name()
        h.server.errors.record(reason, f"{name} ended", req=name)
