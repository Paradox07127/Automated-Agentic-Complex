

def route(h, method, path):
    inbox = h.server.inbox
    if method == "GET":
        h.json(200, inbox.view())
    elif path == "/desktop/inbox/unread":
        h.json(200, inbox.add_unread(h.body()))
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
