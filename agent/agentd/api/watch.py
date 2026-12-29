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
