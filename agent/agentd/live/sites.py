import logging
import re
from urllib.parse import urlsplit

from infra.secrets import ModelError
from live.desktop import Refused
from live.intent import proposed_homepage
from tool_gateway.web import WebError, search

LOG = logging.getLogger(__name__)
SEARCHING = ("search", "search_and_fetch")


def clean_title(value, egress):
    if not isinstance(value, str):
        return ""
    title = egress.observed(re.sub(r"[\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+", " ", value).strip())[:110]
    start = title.rfind("[已遮蔽:")
    return title[:start] if start >= 0 and "]" not in title[start:] else title


def result_row(row, blacklist, egress):
    """(URL parts, clean title); None for a row without https or a title, or hidden by the blacklist."""
    try:
        parts = urlsplit(row["url"])
        host = parts.hostname
    except ValueError:
        return None
    title = clean_title(row.get("title"), egress)
    if parts.scheme != "https" or not host or not title or blacklist and any(
            blacklist.hides({"url_host": host, "title": shown}) for shown in (title, row["title"])):
        return None
    return parts, title


def candidates(rows, blacklist, egress):
    result = {}
    for row in rows[:8]:
        if not isinstance(row, dict) or not isinstance(row.get("url"), str):
            continue
        found = result_row(row, blacklist, egress)
        if not found:
            continue
        parts, title = found
        host = parts.hostname
        if host == parts.netloc.lower() and proposed_homepage(host):
            result.setdefault(host, title)
    return result


def search_backend(controller):
    """None when no search service was chosen."""
    if controller is None:
        return None
    if controller.settings.snapshot().get("web_access") not in SEARCHING:
        raise Refused("search_disabled")
    try:
        provider = controller.web_search.public()["provider"]
        backend = controller.web_search.backend()
    except (ModelError, ValueError, OSError) as error:
        LOG.warning("configured web search cannot be used: %s", type(error).__name__)
        raise Refused("search_unavailable") from None
    if backend is None and provider:
        raise Refused("search_unavailable")
    return backend


def results(controller, query, blacklist, egress):
    """[{title, host, excerpt}] of a web search, as masked as a chat's; None when no search service was chosen."""
    backend = search_backend(controller)
    if backend is None:
        return None
    try:
        found = search(backend, egress.observed(query), count=5)
    except (WebError, OSError, ValueError, ModelError):
        raise Refused("search_failed") from None
    rows = [(result_row(row, blacklist, egress), row["snippet"].strip()) for row in found]
    return [{"title": row[1], "host": row[0].hostname, "excerpt": egress.observed(excerpt)} for row, excerpt in rows if row and excerpt]


def lookup(controller, query, blacklist, egress):
    backend = search_backend(controller)
    if backend is None:
        return None
    try:
        return candidates(search(backend, query, count=6), blacklist, egress)
    except (WebError, OSError, ValueError, ModelError):
        raise Refused("search_failed") from None
