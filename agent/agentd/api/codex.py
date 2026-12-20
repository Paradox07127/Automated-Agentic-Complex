"""GET /codex/updates and POST /codex/sync: offline-first product codex cache status and on-demand online sync."""
from brain.codex_sync import get_codex_sync


def route(h, method, path):
    codex = get_codex_sync(h.server)
    if method == "GET" and path == "/codex/updates":
        h.json(200, codex.updates_payload())
        return True
    if method == "POST" and path == "/codex/sync":
        if h._unread_body:
            try:
                body = h.body()
            except ValueError as err:
                h.json(400, {"error": str(err)})
                return True
            if not isinstance(body, dict) or set(body) - {"force"} or ("force" in body and type(body["force"]) is not bool):
                h.json(400, {"error": "invalid_payload"})
                return True
            force = body.get("force", False)
        else:
            force = False
        result = codex.sync(force=force)
        h.json(200, result)
        return True
    return False
