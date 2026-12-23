"""The shell's rule (config.ts serviceRecord): a key goes over http only to this machine or the local network."""
import re
from urllib.parse import urlsplit

LOOPBACK_HOSTS = frozenset(("127.0.0.1", "localhost", "::1"))
IPV4 = re.compile(r"([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})")


def is_loopback(url):
    return urlsplit(url).hostname in LOOPBACK_HOSTS


def local_network(host):
    """As config.ts localNetworkURL."""
    if host in LOOPBACK_HOSTS or host.removesuffix(".").endswith(".local"):
        return True
    m = IPV4.fullmatch(host.removesuffix("."))
    if not m or any(int(n) > 255 for n in m.groups()):
        return False
    a, b = int(m[1]), int(m[2])
    return a in (10, 127) or a == 172 and 16 <= b <= 31 or a == 192 and b == 168 or a == 100 and 64 <= b <= 127


def api_url_problem(url):
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password \
            or parts.query or parts.fragment:
        return "malformed"
    if parts.scheme == "http" and not local_network(parts.hostname):
        return "insecure"
    return None
