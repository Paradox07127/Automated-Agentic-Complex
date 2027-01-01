import ipaddress
import os
import socket
import urllib.parse
import urllib.request
from collections import namedtuple

import httpcore
import httpx

from brain.release_mail import DOCS_URL

MAX_URL_LEN = 2048
MAX_REDIRECTS = 5
ALLOWED_SCHEMES = {"http", "https"}
ALLOWED_PORTS = {80, 443}
REDIRECT_CODES = {301, 302, 303, 307, 308}
FAKE_IPS = ipaddress.ip_network("198.18.0.0/15")  # a TUN proxy's DNS answers these for names it will reach

FetchResult = namedtuple("FetchResult", "url status content_type body charset", defaults=(None,))  # charset: as the server says it


class NetGuardError(ValueError):
    def __init__(self, code, *, location=None):
        self.code, self.location = code, location
        super().__init__(code)


def blocked_ip(ip_obj):
    # not is_global misses multicast and IPv6's reserved ranges.
    return (getattr(ip_obj, "ipv4_mapped", None) is not None or ip_obj.is_multicast or ip_obj.is_reserved
            or not ip_obj.is_global)


def _refused_answer(addr):
    return addr is None or addr not in FAKE_IPS and blocked_ip(addr)


def _ip(value):
    try:
        return ipaddress.ip_address(str(value).split("%", 1)[0])
    except ValueError:
        return None


def _resolve(host, port):
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError) as exc:  # UnicodeError: a part of the name is empty or too long
        raise NetGuardError("resolve_failed") from exc
    return [_ip(sockaddr[0]) for _, _, _, _, sockaddr in infos]


def host(url):
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError as exc:
        raise NetGuardError("invalid_url") from exc
    name = (parts.hostname or "").rstrip(".")
    if parts.scheme.lower() not in ALLOWED_SCHEMES or not name or "@" in parts.netloc:
        raise NetGuardError("invalid_url")
    return name


def local_name(name):
    """Whether name is a blocked address or a name only this computer or its network knows."""
    literal = _ip(name)
    return blocked_ip(literal) if literal is not None else name.endswith(".localhost") or "." not in name


def proxy_for(url):
    """The proxy the environment names for url; None for none, and for SOCKS, which httpx has no support for here."""
    parts = urllib.parse.urlsplit(url)
    proxies = urllib.request.getproxies()
    proxy = proxies.get(parts.scheme.lower()) or proxies.get("all")
    if not proxy or proxy.lower().startswith("socks") or urllib.request.proxy_bypass(parts.hostname):
        return None
    return proxy if "://" in proxy else "http://" + proxy


def check_url(raw_url):
    url = raw_url.strip()
    if not url or len(url) > MAX_URL_LEN:
        raise NetGuardError("invalid_url")
    name = host(url)
    parts = urllib.parse.urlsplit(url)
    try:
        port = parts.port or (443 if parts.scheme.lower() == "https" else 80)
    except ValueError as exc:
        raise NetGuardError("invalid_url") from exc
    if port not in ALLOWED_PORTS:
        raise NetGuardError("url_blocked")
    if local_name(name):
        raise NetGuardError("url_blocked")
    if _ip(name) is None:
        try:
            addrs = _resolve(name, port)
        except NetGuardError:
            if proxy_for(url) is None:
                raise
            addrs = []  # the proxy resolves it
        if any(map(_refused_answer, addrs)):
            raise NetGuardError("url_blocked")
    return url


def _check_peer(stream):
    peer = stream.get_extra_info("server_addr")
    if _refused_answer(_ip(peer[0]) if peer else None):
        raise NetGuardError("url_blocked")


class _GuardedBackend(httpcore.SyncBackend):
    def connect_tcp(self, *args, **kwargs):
        stream = super().connect_tcp(*args, **kwargs)
        try:
            _check_peer(stream)
        except BaseException:
            stream.close()
            raise
        return stream


class _GuardedTransport(httpx.HTTPTransport):
    def __init__(self):
        self._pool = httpcore.ConnectionPool(
            network_backend=_GuardedBackend(), ssl_context=httpx.create_ssl_context(trust_env=False),
            keepalive_expiry=httpx.Limits().keepalive_expiry,
        )


def read_body(response, max_bytes):
    declared = response.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > max_bytes:
        raise NetGuardError("response_too_large")
    chunks, size = [], 0
    for chunk in response.iter_bytes():
        size += len(chunk)
        if size > max_bytes:
            raise NetGuardError("response_too_large")
        chunks.append(chunk)
    return b"".join(chunks)


def fetch(url, *, max_bytes, max_pdf_bytes=None, timeout=15.0):
    """max_pdf_bytes: the limit for a PDF; None: max_bytes."""
    current = check_url(url)
    # Wikipedia and others refuse a client that does not name itself; the shell gives the version.
    headers = {"User-Agent": f"AgenticComplex/{os.environ.get('AAC_APP_VERSION', '0.0.0')} (+{DOCS_URL})",
               # identity: read_body's cap counts bytes as they arrive, which a compressed body would multiply.
               "Accept-Encoding": "identity"}
    try:
        for hop in range(MAX_REDIRECTS + 1):
            proxy = proxy_for(current)
            route = {"transport": _GuardedTransport()} if proxy is None else {"proxy": proxy}
            with httpx.Client(**route, trust_env=False, follow_redirects=False, timeout=timeout,
                              headers=headers) as client, client.stream("GET", current) as response:
                location = response.headers.get("location")
                if response.status_code in REDIRECT_CODES and location:
                    if hop == MAX_REDIRECTS:
                        raise NetGuardError("too_many_redirects")
                    try:
                        target = urllib.parse.urljoin(str(response.url), location)
                    except ValueError as exc:
                        raise NetGuardError("invalid_url") from exc
                    if host(target) != host(current):
                        raise NetGuardError("redirected", location=target)
                    current = check_url(target)
                    continue
                ctype = (response.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
                limit = max_pdf_bytes if max_pdf_bytes and ctype == "application/pdf" else max_bytes
                return FetchResult(str(response.url), response.status_code, ctype, read_body(response, limit), response.charset_encoding)
    except httpx.TimeoutException as exc:
        raise NetGuardError("timeout") from exc
    except httpx.InvalidURL as exc:
        raise NetGuardError("invalid_url") from exc
    except (httpx.HTTPError, httpx.StreamError) as exc:
        raise NetGuardError("fetch_failed") from exc
