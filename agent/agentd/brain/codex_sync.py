"""The product docs shipped with this build, and the website's notices with a validated cache and on-demand sync."""
from datetime import date
from http.client import HTTPException
import json
from pathlib import Path
import re
import threading
import time
from urllib.request import Request, urlopen

from fsutil import atomic_write_json
from infra.localtime import wall

DOCS_URL = "https://paradox07127.github.io/Automated-Agentic-Complex"  # protocol/ids.json urls.docs_site
CACHE_FILE = "codex-cache.json"
COOLDOWN_S = 6 * 3600
MANIFEST_MAX_BYTES = 128 * 1024
BUNDLE_MAX_BYTES = 2 * 1024 * 1024
MAX_NOTICES = 50

_SCRIPT_PATTERN = re.compile(
    r"<\s*script\b[^>]*>[\s\S]*?<\s*/\s*script\s*>|<\s*script\s+[a-z]+\s*=|javascript\s*:|<[a-z][^>]*\bon[a-z]+\s*=",
    re.I,
)
_HEADING_RE = re.compile(r"^#\s+(.+?)\s*$", re.M)
_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?", re.S)
_NOTICE_CHOICES = {"level": ("info", "warning", "tip"), "tag": ("RELEASE", "GUIDE", "SYSTEM")}
# optional text of a notice -> the most characters it may have
_NOTICE_TEXTS = {"min_version": 128, "max_version": 128, "docId": 128, "guideId": 128, "titleEn": 200, "summary": 500,
                 "summaryEn": 500, "bodyEn": 4000, "banner": 200, "bannerEn": 200}
_NOTICE_KEYS = frozenset((
    "id", "title", "titleEn", "summary", "summaryEn", "body", "bodyEn",
    "banner", "bannerEn", "level", "tag", "date", "min_version", "max_version", "docId", "guideId", "target", "url",
))
_TARGET_KEYS = frozenset(("page", "group", "pane", "item", "tab", "view", "focus"))


class FetchTooLargeError(ValueError):
    pass


def _safe_str(value, max_len, *, allow_empty=False):
    return isinstance(value, str) and (allow_empty or bool(value.strip())) and len(value) <= max_len \
        and not _SCRIPT_PATTERN.search(value)


def _safe_target(value):
    return value is None or isinstance(value, dict) and set(value) <= _TARGET_KEYS \
        and _safe_str(value.get("page"), 32) and all(_safe_str(v, 64) for v in value.values())


def _calendar_date(value):
    try:
        return isinstance(value, str) and date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def validate_bundle(data):
    """The version and notices of an online bundle, without the keys only a newer app knows; ValueError on any other."""
    if not isinstance(data, dict):
        raise ValueError("invalid_bundle")
    if not _safe_str(data.get("version"), 64):
        raise ValueError("invalid_bundle_version")
    notices = data.get("notices", [])
    if not isinstance(notices, list) or len(notices) > MAX_NOTICES:
        raise ValueError("invalid_bundle_notices")
    for item in notices:
        if not isinstance(item, dict):
            raise ValueError("invalid_notice_item")
        if not all(_safe_str(item.get(key), limit) for key, limit in (("id", 64), ("title", 200), ("body", 4000))):
            raise ValueError("invalid_notice_fields")
        if not _calendar_date(item.get("date")):
            raise ValueError("invalid_notice_date")
        for key, choices in _NOTICE_CHOICES.items():
            if item.get(key) is not None and item[key] not in choices:
                raise ValueError(f"invalid_notice_{key}")
        for key, limit in _NOTICE_TEXTS.items():
            if item.get(key) is not None and not _safe_str(item[key], limit, allow_empty=True):
                raise ValueError(f"invalid_notice_{key}")
        url = item.get("url")
        if url is not None and not (_safe_str(url, 512) and url.startswith("https://")):
            raise ValueError("invalid_notice_url")
        if not _safe_target(item.get("target")):
            raise ValueError("invalid_notice_target")
    return {"version": data["version"].strip(),
            "notices": [{key: item[key] for key in item if key in _NOTICE_KEYS} for item in notices]}


def _document(path, category, group, prefix=""):
    raw = path.read_text(encoding="utf-8")
    head, meta = _FRONTMATTER_RE.match(raw), {}
    for line in head.group(1).splitlines() if head else ():
        key, colon, value = (part.strip() for part in line.partition(":"))
        if colon and not key.startswith("#"):
            if key in ("related", "keywords"):
                value = [part.strip() for part in value.split(",") if part.strip()]
            meta[key] = json.loads(value) if key == "target" else int(value) if key == "order" else value
    body = raw[head.end():].strip() if head else raw.strip()
    heading = _HEADING_RE.search(body)
    return {"id": meta.get("id") or prefix + path.stem, "category": category, "group": meta.get("group") or group,
            "title": meta.get("title") or (heading.group(1) if heading else path.stem), "order": meta.get("order", 999),
            "plugin": meta.get("plugin"), "target": meta.get("target"), "tour": meta.get("tour"),
            "related": meta.get("related", []), "keywords": meta.get("keywords", []), "body": body}


def load_builtin_corpus(docs_dir=None):
    """The documents of docs/manual/, docs/guides/, docs/product.md and docs/troubleshooting.md."""
    here = Path(__file__).resolve()
    staged = here.parents[1] / "docs"  # where the packaged app has them
    root = Path(docs_dir or (staged if (staged / "manual" / "index.json").is_file() else here.parents[3] / "docs"))
    docs = []
    for path in sorted((root / "manual").rglob("*.md")):
        if path.name.lower() != "readme.md":
            doc = _document(path, "manual", path.parent.name)
            # A page's English file carries the Chinese page's head.
            if path.stem.endswith(".en") and not doc["id"].endswith(".en"):
                doc["id"] += ".en"
            docs.append(doc)
    docs += [_document(path, "guides", "guides", "guide:") for path in sorted((root / "guides").glob("*.md"))]
    for name, category in (("product", "guides"), ("troubleshooting", "troubleshooting")):
        docs += [_document(path, category, category) for path in sorted(root.glob(f"{name}*.md"), reverse=True)]
    return docs


def http_fetch(url, max_bytes, timeout):
    """url's bytes; FetchTooLargeError over max_bytes, OSError or HTTPException when the network fails."""
    req = Request(url, headers={"User-Agent": "AgenticComplex-CodexSync/1.0", "Accept": "application/json"})
    with urlopen(req, timeout=timeout) as resp:
        body = resp.read(max_bytes + 1)
    if len(body) > max_bytes:
        raise FetchTooLargeError("response_too_large")
    return body


def _manifest_version(data):
    if not isinstance(data, dict) or not _safe_str(data.get("version"), 64):
        raise ValueError("invalid_manifest_schema")
    return data["version"].strip()


class CodexSync:
    def __init__(self, state_dir, docs_url=DOCS_URL, *, docs_dir=None, clock=time.time, fetcher=http_fetch):
        self.cache_path = None if state_dir is None else Path(state_dir) / CACHE_FILE
        self.docs_url = docs_url
        self.docs_dir = docs_dir
        self._clock = clock
        self._fetcher = fetcher
        self._lock = threading.RLock()
        self._checked_at = None  # epoch seconds
        self._remote_version = None
        self._docs = None

    def _read_cache(self):
        try:
            raw = b"" if self.cache_path is None else self.cache_path.read_bytes()
            return validate_bundle(json.loads(raw)) if 0 < len(raw) <= BUNDLE_MAX_BYTES else None
        except (OSError, ValueError):
            return None

    def all_docs(self):
        """The documents shipped with this build."""
        with self._lock:
            if self._docs is None:
                self._docs = load_builtin_corpus(self.docs_dir)
            return self._docs

    def status(self):
        """Never uses the network."""
        with self._lock:
            cached = self._read_cache() or {"version": None, "notices": []}
            return {
                "cached_version": cached["version"],
                "checked_at": None if self._checked_at is None else wall(self._checked_at),
                "notices": cached["notices"],
                "has_update": self._remote_version is not None and self._remote_version != cached["version"],
                "source": "builtin" if cached["version"] is None else "cache",
            }

    def sync(self, force=False, timeout=5.0):
        """On-demand, at most every COOLDOWN_S unless force; never raises on a network failure."""
        with self._lock:
            if not force and self._checked_at is not None and self._clock() - self._checked_at < COOLDOWN_S:
                return {"ok": True, "updated": False, "skipped": True, "reason": "cooldown", **self.status()}
        # Fetched outside the lock so readers never wait for the network.
        step = "manifest"
        try:
            version = self._remote_version = _manifest_version(
                json.loads(self._fetcher(f"{self.docs_url}/manifest.json", MANIFEST_MAX_BYTES, timeout)))
            updated = (self._read_cache() or {}).get("version") != version
            if updated:
                step = "bundle"
                bundle = validate_bundle(
                    json.loads(self._fetcher(f"{self.docs_url}/codex-bundle.json", BUNDLE_MAX_BYTES, timeout)))
        except FetchTooLargeError:
            return self._failed(f"{step}_too_large")
        except (OSError, HTTPException) as error:
            return self._failed(type(error).__name__, offline=True)
        except ValueError as error:
            decoding = isinstance(error, (json.JSONDecodeError, UnicodeDecodeError))
            return self._failed("invalid_manifest_json" if decoding and step == "manifest" else str(error))
        if updated:
            self._remote_version = bundle["version"]
            if self.cache_path is not None:
                try:
                    atomic_write_json(self.cache_path, bundle)
                except OSError:
                    return self._failed("cache_write_failed")
        # Only now: a failed bundle is fetched again without waiting out the cooldown.
        self._checked_at = self._clock()
        return {"ok": True, "updated": updated, "skipped": False, **self.status()}

    def _failed(self, reason, offline=False):
        return {"ok": False, "offline": offline, "reason": reason, **self.status()}


def get_codex_sync(server):
    sync = getattr(server, "codex_sync", None)
    if sync is None:
        sync = server.codex_sync = CodexSync(getattr(server, "state_dir", None))
    return sync
