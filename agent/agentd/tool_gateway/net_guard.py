"""Guard outbound fetches with per-hop URL checks, peer checks before TLS or HTTP writes, and a bounded body."""
import contextlib
import ipaddress
import socket
import urllib.parse
from collections import namedtuple

import httpcore
import httpx

MAX_URL_LEN = 2048
MAX_REDIRECTS = 5
ALLOWED_SCHEMES = {"http", "https"}
ALLOWED_PORTS = {80, 443}
REDIRECT_CODES = {301, 302, 303, 307, 308}

FetchResult = namedtuple("FetchResult", "url status content_type body")


class NetGuardError(ValueError):
    """code: invalid_url, url_blocked, resolve_failed, too_many_redirects, response_too_large, timeout, fetch_failed,
    redirected (location: the absolute URL on another host that a same_host_only request did not follow)."""

    def __init__(self, code, message=None, *, location=None):
        self.code = code
        self.message = message or code
        self.location = location
        super().__init__(self.message)


def blocked_ip(ip_obj):
    """True for an address no fetch may reach."""
    if getattr(ip_obj, "ipv4_mapped", None) is not None:
        return True
    return (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or not ip_obj.is_global  # shared address space 100.64.0.0/10 is none of the above
    )


def _ip(value):
    try:
        return ipaddress.ip_address(str(value).split("%", 1)[0])
    except ValueError:
        return None


def _resolve(host, port):
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise NetGuardError("resolve_failed") from exc
    return [_ip(sockaddr[0]) for _, _, _, _, sockaddr in infos]


def check_url(raw_url):
    """Return the stripped URL when it is http(s) on port 80/443 and its host resolves only to allowed addresses."""
    if not isinstance(raw_url, str):
        raise NetGuardError("invalid_url")
    url = raw_url.strip()
    if not url or len(url) > MAX_URL_LEN:
        raise NetGuardError("invalid_url")
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError as exc:
        raise NetGuardError("invalid_url") from exc
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").rstrip(".")
    if scheme not in ALLOWED_SCHEMES or not host or "@" in parts.netloc:
        raise NetGuardError("invalid_url")
    port = port or (443 if scheme == "https" else 80)
    if port not in ALLOWED_PORTS:
        raise NetGuardError("url_blocked")
    literal = _ip(host)
    if literal is not None:
        addrs = [literal]
    elif host == "localhost" or host.endswith(".localhost") or "." not in host:
        raise NetGuardError("url_blocked")
    else:
        addrs = _resolve(host, port)
    if not addrs:
        raise NetGuardError("resolve_failed")
    if any(addr is None or blocked_ip(addr) for addr in addrs):
        raise NetGuardError("url_blocked")
    return url


def _check_stream_peer(stream):
    peer = stream.get_extra_info("server_addr") if stream is not None else None
    addr = _ip(peer[0]) if peer else None
    if addr is None or blocked_ip(addr):
        raise NetGuardError("url_blocked")


def _check_peer(response):
    _check_stream_peer(response.extensions.get("network_stream"))


class _GuardedBackend(httpcore.SyncBackend):
    def connect_tcp(self, *args, **kwargs):
        stream = super().connect_tcp(*args, **kwargs)
        try:
            _check_stream_peer(stream)
        except BaseException:
            stream.close()
            raise
        return stream


class _GuardedTransport(httpx.HTTPTransport):
    def __init__(self):
        # HTTPX exposes the network backend only through its httpcore pool.
        self._pool = httpcore.ConnectionPool(
            network_backend=_GuardedBackend(), ssl_context=httpx.create_ssl_context(trust_env=False),
            keepalive_expiry=httpx.Limits().keepalive_expiry,
        )


def _host(url):
    try:
        return (urllib.parse.urlsplit(url).hostname or "").rstrip(".")
    except ValueError:
        return None  # check_url refuses the URL when it is fetched


@contextlib.contextmanager
def open_stream(url, *, timeout=15.0, headers=None, same_host_only=False):
    """Yield the final httpx response after at most MAX_REDIRECTS checked redirects, its peer checked and its body unread.
    same_host_only: a redirect to another host raises NetGuardError('redirected') instead of being followed."""
    current = check_url(url)
    try:
        # identity: read_body's cap counts bytes as they arrive, which a compressed body would multiply.
        with httpx.Client(transport=_GuardedTransport(), trust_env=False, follow_redirects=False, timeout=timeout,
                          headers={"Accept-Encoding": "identity", **(headers or {})}) as client:
            for hop in range(MAX_REDIRECTS + 1):
                with client.stream("GET", current) as response:
                    _check_peer(response)
                    location = response.headers.get("location")
                    if response.status_code in REDIRECT_CODES and location:
                        if hop == MAX_REDIRECTS:
                            raise NetGuardError("too_many_redirects")
                        target = urllib.parse.urljoin(str(response.url), location)
                        if same_host_only and _host(target) != _host(current):
                            raise NetGuardError("redirected", location=target)
                        current = check_url(target)
                        continue
                    yield response
                    return
    except httpx.TimeoutException as exc:
        raise NetGuardError("timeout") from exc
    except httpx.InvalidURL as exc:
        raise NetGuardError("invalid_url") from exc
    except (httpx.HTTPError, httpx.StreamError) as exc:
        raise NetGuardError("fetch_failed") from exc


def read_body(response, max_bytes):
    """The whole body, or NetGuardError('response_too_large') as soon as it passes max_bytes."""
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


def fetch(url, *, max_bytes, timeout=15.0, headers=None, same_host_only=False):
    """GET url through open_stream; FetchResult(final url, status, content type, body of at most max_bytes)."""
    with open_stream(url, timeout=timeout, headers=headers, same_host_only=same_host_only) as response:
        ctype = (response.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        return FetchResult(str(response.url), response.status_code, ctype, read_body(response, max_bytes))
