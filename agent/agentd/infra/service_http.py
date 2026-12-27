from functools import cache
import http.client
import urllib.error
from urllib.parse import urlsplit
import urllib.request

from infra.urls import is_loopback


class ServiceError(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def _origin(url):
    parts = urlsplit(url)
    port = parts.port if parts.port is not None else (443 if parts.scheme == "https" else 80)
    return parts.scheme, parts.hostname, port


class _Redirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if _origin(req.full_url) != _origin(newurl):
            redirected.remove_header("Authorization")
        return redirected


@cache
def _local_opener():
    # Building an opener reads the Windows certificate store even for local HTTP. Share only the
    # handlers, never a request, its headers or its response. Local services bypass system proxies.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _Redirect)


def call(url, token, timeout, data=None, *, limit, too_large, content_type="application/json"):
    """(body, headers by lower-case name) of a GET, or of a POST of data; a body over limit bytes raises too_large."""
    headers = {"Content-Type": content_type} | ({"Authorization": f"Bearer {token}"} if token else {})
    request = urllib.request.Request(url, data=data, method="GET" if data is None else "POST", headers=headers)
    try:
        opener = _local_opener() if is_loopback(url) else urllib.request.build_opener(_Redirect)
        with opener.open(request, timeout=timeout) as response:
            raw = response.read(limit + 1)
            if len(raw) > limit:
                raise ServiceError(too_large)
            return raw, {key.lower(): value for key, value in response.headers.items()}
    except urllib.error.HTTPError as error:
        raise ServiceError(f"http_{error.code}") from error
    except TimeoutError as error:
        raise ServiceError("timeout") from error
    except urllib.error.URLError as error:
        raise ServiceError("timeout" if isinstance(error.reason, TimeoutError) else "unreachable") from error
    except (OSError, http.client.HTTPException) as error:  # it went away while it answered
        raise ServiceError("unreachable") from error
