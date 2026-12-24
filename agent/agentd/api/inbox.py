

def show(h):
    h.json(200, h.server.inbox.view())


def add_unread(h, body):
    h.json(200, h.server.inbox.add_unread(body))


def notice(h, body):
    h.json(200, h.server.inbox.notice(body["id"], body["text"]))


def open_unread(h, body):
    h.json(200, {"item": h.server.inbox.open_unread()})


def read(h, body):
    h.json(200, {"session_id": h.server.inbox.read_all() if "all" in body else h.server.inbox.read(body["id"])})
