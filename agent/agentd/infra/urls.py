"""The shell's rule (protocol/ui-bridge/services.mts): a key goes over http only to this machine or the local network."""
import re
from urllib.parse import urlsplit

LOOPBACK_HOSTS = frozenset(("127.0.0.1", "localhost", "::1"))
IPV4 = re.compile(r"([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})")


def same_origin(a, b):
    """Whether a and b, "" or None for no address, name the same scheme, host and port."""
    parts = [urlsplit(url or "") for url in (a, b)]
    return len({(p.scheme, p.hostname, p.port or {"http": 80, "https": 443}.get(p.scheme)) for p in parts}) == 1


def is_loopback(url):
    return urlsplit(url).hostname in LOOPBACK_HOSTS


def local_network(host):
    if host in LOOPBACK_HOSTS or host.removesuffix(".").endswith(".local"):
        return True
    m = IPV4.fullmatch(host.removesuffix("."))
    if not m or any(int(n) > 255 for n in m.groups()):
        return False
    a, b = int(m[1]), int(m[2])
    return a in (10, 127) or a == 172 and 16 <= b <= 31 or a == 192 and b == 168 or a == 100 and 64 <= b <= 127


def api_url_problem(url):
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return "malformed"
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password \
            or parts.query or parts.fragment or port == 0 or re.search(r"\s", url):
        return "malformed"
    if parts.scheme == "http" and not local_network(parts.hostname):
        return "insecure"
    return None
