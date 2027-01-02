"""Lossless copy-paste sanitization for secrets, URLs, model IDs, and domains."""
import re
from urllib.parse import urlsplit, urlunsplit

from infra.urls import on_local_network

# Format/zero-width chars copied from web pages, docs, and chats; never control chars (\x00, \r, \n, \t).
_INVISIBLE = re.compile("[\ufeff\u200b\u200c\u200d\u2060\u00ad\u200e\u200f]")

_QUOTES = (
    ('"', '"'),
    ("'", "'"),
    ("`", "`"),
    ("“", "”"),
    ("‘", "’"),
    ("「", "」"),
)
_ANGLE = ("<", ">")

_BEARER = re.compile(r"(?i)(?:authorization\s*[:=]\s*)?bearer\s+(.+)")
_SHELL_EXPORT = re.compile(r"(?i)(?:export|set)\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)")
_KEY_LABEL = re.compile(r"(?i)(?:x-)?(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|token)\s*[:=]\s*(.+)")
# Uppercase name containing an underscore avoids matching base64 values ending with `=`.
_ENV_ASSIGN = re.compile(r"[A-Z][A-Z0-9]*_[A-Z0-9_]*\s*=\s*(.+)")

_BARE_HOST_URL = re.compile(
    r"^(?:(?:localhost|\[[^\]]+\]|(?:\d{1,3}\.){3}\d{1,3}|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(?::\d{1,5})?"
    r"|[a-zA-Z0-9-]+:\d{1,5})(?:/.*)?$",
    re.IGNORECASE,
)


def _strip_invisible(text: str) -> str:
    return _INVISIBLE.sub("", text)


def _unwrap_quotes(text: str, *, allow_trailing_punct: bool = False, angle: bool = False) -> str:
    pairs = (*_QUOTES, _ANGLE) if angle else _QUOTES
    for left, right in pairs:
        if len(text) >= 2 and text.startswith(left) and text.endswith(right):
            return text[len(left):-len(right)]
        if allow_trailing_punct and len(text) >= 3 and text.startswith(left) and text[-1] in (",", ";") \
                and text[-2] == right:
            return text[len(left):-2]
    return text


def clean_secret(raw: str) -> str:
    """Strip invisible chars, matched outer quotes, and common header/env prefixes from a pasted key or token."""
    value = _strip_invisible(raw).strip()
    if not value or "\n" in value or "\r" in value:
        return value
    for _ in range(3):
        before = value
        value = _unwrap_quotes(value, allow_trailing_punct=True).strip()
        for pattern, strip_semi in ((_BEARER, False), (_SHELL_EXPORT, True), (_KEY_LABEL, False), (_ENV_ASSIGN, False)):
            match = pattern.fullmatch(value)
            if match:
                inner = match.group(1).strip()
                if strip_semi and inner.endswith(";"):
                    inner = inner[:-1].strip()
                if inner:
                    value = inner
                break
        if value == before:
            break
    return value


def valid_header_secret(value: str) -> bool:
    """Whether a cleaned secret is empty or safe to send in an HTTP header without whitespace/control chars."""
    return value == "" or (value.isascii() and value.isprintable() and not any(ch.isspace() for ch in value))


def clean_url(raw: str, *, schemes=("http", "https"), endpoint_suffixes=()) -> str:
    """Normalize a pasted API/service URL without weakening validation of malformed or insecure addresses."""
    value = _strip_invisible(raw).strip()
    if not value or "\n" in value or "\r" in value:
        return value
    value = _unwrap_quotes(value, allow_trailing_punct=True, angle=True).strip()
    value = value.replace("：", ":").replace("／", "/")
    if "://" not in value and not any(ch.isspace() for ch in value) and _BARE_HOST_URL.fullmatch(value):
        try:
            scheme = schemes[0] if on_local_network("http://" + value) else schemes[1]
            value = f"{scheme}://{value}"
        except ValueError:
            pass
    try:
        parts = urlsplit(value)
    except ValueError:
        return value
    if not parts.query and not parts.fragment and parts.path:
        path = parts.path.rstrip("/")
        for suffix in sorted(endpoint_suffixes, key=len, reverse=True):
            if path.lower().endswith(suffix.lower()):
                path = path[:-len(suffix)].rstrip("/")
                break
        if path != parts.path:
            value = urlunsplit((parts.scheme, parts.netloc, path, "", ""))
    return value


def clean_model_id(raw: str) -> str:
    """Strip invisible chars, whitespace, and matched outer quotes/backticks/trailing punctuation from a model ID."""
    value = _strip_invisible(raw).strip()
    if not value or "\n" in value or "\r" in value:
        return value
    return _unwrap_quotes(value, allow_trailing_punct=True).strip()


def clean_domain(raw: str) -> str:
    """Extract a host name from a pasted URL, wildcard pattern, or quoted domain."""
    value = _strip_invisible(raw).strip()
    if not value or any(ch.isspace() for ch in value):
        return value
    value = _unwrap_quotes(value, allow_trailing_punct=True, angle=True).strip()
    value = value.replace("：", ":").replace("／", "/")
    if value.startswith("[") and value.endswith("]"):
        return value
    if value.startswith("*."):
        value = value[2:]
    if "://" in value or any(ch in value for ch in ("/", "?", "#", ":")):
        try:
            parts = urlsplit(value if "://" in value else "http://" + value)
            if parts.hostname:
                value = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
        except ValueError:
            return value
    return value.removesuffix(".")
