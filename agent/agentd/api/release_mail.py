from brain.release_mail import get_release_mail


def show(h):
    h.json(200, get_release_mail(h.server).view())


def sync(h, body):
    h.json(200, get_release_mail(h.server).sync(**body))


def read(h, body):
    try:
        found = get_release_mail(h.server).mark_read(body["ids"])
    except (OSError, ValueError):
        return h.json(409, {"error": "settings_unreadable"})
    h.json(200, {"read": found})
