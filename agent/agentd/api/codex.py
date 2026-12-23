from brain.codex_sync import get_codex_sync


def route(h, method, path):
    codex = get_codex_sync(h.server)
    if method == "GET":
        return h.json(200, codex.status())
    body = h.body_or_none() if h._unread_body else {}
    if not isinstance(body, dict) or set(body) - {"force"} or type(body.get("force", False)) is not bool:
        return h.json(400, {"error": "invalid_payload"})
    h.json(200, codex.sync(force=body.get("force", False)))
