"""The shell's rule (protocol/ui-bridge/services.mts): a key goes over http only to this machine or the local network."""
import ipaddress
import re
from urllib.parse import urlsplit

LOOPBACK_HOSTS = frozenset(("127.0.0.1", "localhost", "::1"))
LOCAL_NETWORKS = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "127.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
                                                  "100.64.0.0/10", "::1/128", "fc00::/7", "fe80::/10")))
LOCAL_SUFFIXES = (".local", ".lan", ".internal", ".home.arpa", ".ts.net")
# A resolver reads such a name as an IPv4 address.
NUMBER = re.compile(r"[0-9]+|0x[0-9a-f]*")


def same_origin(a, b):
    """Whether a and b, "" or None for no address, name the same scheme, host and port. A malformed one names none."""
    try:
        parts = [urlsplit(url or "") for url in (a, b)]
        return len({(p.scheme, p.hostname or p.path, {"http": 80, "https": 443}.get(p.scheme) if p.port is None else p.port) for p in parts}) == 1
    except ValueError:
        return False


def is_loopback(url):
    return urlsplit(url).hostname in LOOPBACK_HOSTS


def on_local_network(url):
    """Whether url names this machine or one a public DNS name or address does not reach."""
    host = (urlsplit(url).hostname or "").removesuffix(".")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return host.endswith(LOCAL_SUFFIXES) or bool(host) and "." not in host and not NUMBER.fullmatch(host)
    return any(address in network for network in LOCAL_NETWORKS)


def api_url_problem(url):
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return "malformed"
    if parts.scheme not in ("http", "https") or not parts.hostname or "@" in parts.netloc \
            or parts.query or parts.fragment or port == 0 or re.search(r"\s", url):
        return "malformed"
    if parts.scheme == "http" and not on_local_network(url):
        return "insecure"
    return None
