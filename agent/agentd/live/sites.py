"""Only public destinations from a search result can become a reviewable homepage suggestion."""
import json
import logging
import re
import secrets
import threading
from urllib.parse import urlsplit

from brain.egress import redact
from infra.secrets import ModelError
from live.desktop import Refused
from live.intent import proposed_homepage
from tool_gateway.web import WebError, search

LOG = logging.getLogger(__name__)
SEARCHING = ("search", "search_and_fetch")  # the web_access settings that allow a web search


def clean_title(value):
    if not isinstance(value, str):
        return ""
    title = redact(re.sub(r"[\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+", " ", value).strip())[0][:110]
    # Cut before a placeholder the limit would split.
    start = title.rfind("[已遮蔽:")
    return title[:start] if start >= 0 and "]" not in title[start:] else title


def result_row(row, blacklist):
    """(the parts of its URL, its clean title) for a search result row on https with a title the blacklist does not hide;
    None otherwise."""
    try:
        parts = urlsplit(row["url"])
        host = parts.hostname
    except ValueError:
        return None
    title = clean_title(row.get("title"))
    if parts.scheme != "https" or not host or not title or blacklist and any(
            blacklist.hides({"url_host": host, "title": shown}) for shown in (title, row["title"])):
        return None
    return parts, title


def candidates(rows, blacklist):
    result = {}
    for row in rows[:8]:
        if not isinstance(row, dict) or not isinstance(row.get("url"), str):
            continue
        found = result_row(row, blacklist)
        if not found:
            continue
        parts, title = found
        host = parts.hostname
        if host != parts.netloc.lower() or not proposed_homepage(host) or \
                blacklist and blacklist.hides({"url_host": host, "title": row["title"]}):
            continue
        result.setdefault(host, title)
    return result


def search_backend(controller):
    """The configured web search backend; None without a controller, with search off or with none configured."""
    if controller is None or controller.settings.snapshot().get("web_access") not in SEARCHING:
        return None
    try:
        return controller.web_search.backend()
    except (ModelError, ValueError, OSError) as error:
        LOG.warning("configured web search cannot be used: %s", type(error).__name__)
        raise Refused("search_unavailable") from None


def lookup(controller, query, blacklist):
    """Do not silently switch search providers on errors, or fetch an unapproved page."""
    if controller is None:
        return None
    if controller.settings.snapshot().get("web_access") not in SEARCHING:
        raise Refused("search_disabled")
    backend = search_backend(controller)
    if backend is None:
        return None
    try:
        return candidates(search(backend, query, count=6), blacklist)
    except (WebError, OSError, ValueError, ModelError):
        raise Refused("search_unavailable") from None


def choice(query, results):
    return json.dumps({"name": query, "search_results": results}, ensure_ascii=False)


class Landing:
    """Read-only after OS dispatch. Never treat an existing tab, a title change or a redirect as a match."""
    def __init__(self, url, previous, *, inspect=False):
        self.url = url
        self.host = urlsplit(url).hostname
        self.previous = previous[0] if previous else None
        self.inspect = inspect
        self.ticket = secrets.token_hex(12)
        self.issued = None
        self.rows = []
        self.loaded = False
        self.done = threading.Event()
        self.dispatched = False  # set once the OS took the launch; a document seen before it is one already open
        self.seen = set()

    def observe(self, identity, title, loaded, root, reply, links, allow_page):
        if not self.dispatched:
            self.seen.add(identity[:3])
            return {}
        if self.done.is_set() or identity[-1] != self.host or self.previous and identity[:3] == self.previous[:3] or \
                identity[:3] in self.seen:
            return {}
        if not loaded or not clean_title(title):
            return {}
        if not self.inspect:
            self.loaded = bool(root and urlsplit(self.url).path in ("", "/") and not urlsplit(self.url).query
                               and not urlsplit(self.url).fragment)
            self.done.set()
        elif not allow_page():
            self.done.set()
        elif not self.issued:
            self.issued = identity
            return {"inspect": self.ticket, "search": self.url}
        elif self.issued == identity and reply == self.ticket:
            self.rows = links if isinstance(links, list) else []
            self.done.set()
        return {}
