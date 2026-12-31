import base64

from observation.capture import image_size

GRAY = 128, 72  # pixels of the small gray picture


def state(h):
    h.json(200, h.server.watch.state())


def start(h, body):
    why = h.server.watch.start(body["window"])
    h.json(*(200, h.server.watch.state()) if why is None else (409, {"error": why}))


def stop(h, body):
    h.server.watch.stop("user")
    state(h)


def seen(h, body):
    h.server.watch.seen(body["id"], body["state"])
    state(h)


def _bytes(text):
    try:
        return base64.b64decode(text, validate=True)
    except ValueError:
        return b""


def frame(h, body):
    import numpy  # not at module level: it slows agentd's start
    gray, (width, height) = _bytes(body["gray"]), GRAY
    if len(gray) != width * height:
        return h.json(400, {"error": "invalid_payload"})
    h.json(200, h.server.watch.viewer.frame(body["id"], body["seq"], numpy.frombuffer(gray, numpy.uint8).reshape(height, width)))


def words(h, body):
    h.server.watch.viewer.words(body["id"], body["lines"])
    h.json(200, {})


def picture(h, body):
    if image_size(_bytes(body["jpeg"])) is None:
        return h.json(400, {"error": "invalid_payload"})
    h.server.watch.viewer.picture(body["id"], body["jpeg"], body["now"])
    h.json(200, {})
