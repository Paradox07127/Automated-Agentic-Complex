"""The model API URL rule: a key travels over https, or over http to this machine only."""
from urllib.parse import urlsplit

LOOPBACK_HOSTS = frozenset(("127.0.0.1", "localhost", "::1"))


def is_loopback(url):
    return urlsplit(url).hostname in LOOPBACK_HOSTS


def api_url_problem(url):
    """None for a usable model API URL; "malformed" for one that is not http(s), has no host, user information, a
    query or a fragment; "insecure" for http to a host other than this machine."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password \
            or parts.query or parts.fragment:
        return "malformed"
    if parts.scheme == "http" and parts.hostname not in LOOPBACK_HOSTS:
        return "insecure"
    return None
