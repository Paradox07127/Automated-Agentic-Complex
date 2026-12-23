

def route(h, method, path):
    inbox = h.server.inbox
    if method == "GET":
        h.json(200, inbox.view())
    elif path == "/desktop/inbox/unread":
        item = h.body()
        empty = next((key for key in ("id", "text") if not item[key]), None)
        if empty is not None:
            h.json(400, {"error": "invalid_payload", "path": empty})
        else:
            h.json(200, inbox.add_unread(item))
    elif path == "/desktop/inbox/notice":
        body = h.body()
        h.json(200, inbox.notice(body["id"], body["text"]))
    elif path == "/desktop/inbox/unread/open":
        h.json(200, {"item": inbox.open_unread()})
    else:
        body = h.body()
        if "all" in body:
            inbox.read_all()
            h.json(200, {"session_id": None})
        else:
            h.json(200, {"session_id": inbox.read(body["id"])})
