"""GET /release-mail, POST /release-mail/sync and POST /release-mail/read over brain.release_mail."""
from brain.release_mail import get_release_mail


def route(h, method, path):
    mail = get_release_mail(h.server)
    if method == "GET":
        h.json(200, mail.view())
    elif path == "/release-mail/sync":
        h.json(200, mail.sync(force=h.body().get("force", False)))
    else:
        h.json(200, {"read": mail.mark_read(h.body()["ids"])})
    return True
