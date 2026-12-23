from brain.release_mail import get_release_mail


def route(h, method, path):
    mail = get_release_mail(h.server)
    if method == "GET":
        h.json(200, mail.view())
    elif path == "/release-mail/sync":
        h.json(200, mail.sync(force=h.body().get("force", False)))
    else:
        try:
            read = mail.mark_read(h.body()["ids"])
        except (OSError, ValueError):
            h.json(409, {"error": "settings_unreadable"})
        else:
            h.json(200, {"read": read})
