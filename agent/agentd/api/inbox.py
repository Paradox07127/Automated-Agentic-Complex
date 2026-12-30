import logging
import sqlite3

LOG = logging.getLogger(__name__)


def show(h):
    h.json(200, h.server.inbox.view())


def add_unread(h, body):
    server = h.server
    if body["kind"] != "line":
        return h.json(200, server.inbox.add_unread(body))
    claimed = body.get("conversation_id")
    topics = server.history and server.history.conversations
    if claimed and topics is None:
        return h.json(503, {"error": "unavailable"})
    try:
        with server._write_lock:
            if claimed and not topics.exists(claimed):
                # A late report of a line in a deleted topic must not bring it back.
                value = server.inbox.view()
            else:
                key = body["id"], body["text"]
                owner = topics.unread_owners([key]).get(key) if claimed else None
                value = server.inbox.add_unread(body, owner)
    except sqlite3.Error as error:
        LOG.warning("could not read the topic of the unread line: %s", type(error).__name__)
        return h.json(503, {"error": "unavailable"})
    h.json(200, value)


def notice(h, body):
    h.json(200, h.server.inbox.notice(body["id"], body["text"]))


def open_unread(h, body):
    server = h.server
    try:
        with server._write_lock:
            item = server.inbox.open_unread(server.history and server.history.conversations)
    except sqlite3.Error as error:
        LOG.warning("could not read the topic of the unread line: %s", type(error).__name__)
        return h.json(503, {"error": "unavailable"})
    h.json(200, {"item": item})


def read(h, body):
    server = h.server
    if server.letters is not None:
        server.letters.read(body.get("id"))
    h.json(200, {"session_id": server.inbox.read_all() if "all" in body else server.inbox.read(body["id"])})
