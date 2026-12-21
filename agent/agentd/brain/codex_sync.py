"""Offline-first product codex corpus, validated cache merge, and on-demand online sync."""
from datetime import datetime
import json
import os
from pathlib import Path
import re
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

from fsutil import atomic_write_json
from infra.localtime import wall

DEFAULT_DOCS_URL = "https://paradox07127.github.io/Automated-Agentic-Complex"
CACHE_FILE = "codex-cache.json"
COOLDOWN_S = 6 * 3600
MANIFEST_MAX_BYTES = 128 * 1024
BUNDLE_MAX_BYTES = 2 * 1024 * 1024
MAX_NOTICES = 50
MAX_ENTRIES = 500
MAX_GUIDES = 200
MAX_BODY_CHARS = 64_000
MAX_TITLE_CHARS = 200

_SCRIPT_PATTERN = re.compile(
    r"<\s*script\b[^>]*>[\s\S]*?<\s*/\s*script\s*>|<\s*script\s+[a-z]+\s*=|javascript\s*:|<[a-z][^>]*\bon[a-z]+\s*=",
    re.I,
)
_HEADING_RE = re.compile(r"^#\s+(.+?)\s*$", re.M)
_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?", re.S)
_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$")
_NOTICE_LEVELS = frozenset(("info", "warning", "tip"))
_NOTICE_TAGS = frozenset(("RELEASE", "GUIDE", "SYSTEM"))
_SETUP_TIERS = frozenset(("ready", "account", "self_host"))
_DOC_CATEGORIES = frozenset(("manual", "guides", "troubleshooting"))
_TOP_KEYS = frozenset(("version", "updated_at", "notices", "entries", "guides"))
_NOTICE_KEYS = frozenset((
    "id", "title", "titleEn", "summary", "summaryEn", "body", "bodyEn",
    "banner", "bannerEn", "level", "tag", "date", "min_version", "max_version", "docId", "guideId", "target", "url",
))
_ENTRY_KEYS = frozenset(("id", "title", "body", "group", "category", "order", "plugin", "target", "tour", "related", "keywords"))
_GUIDE_KEYS = frozenset((
    "id", "code", "title", "titleEn", "subtitle", "subtitleEn", "tier", "hardware", "hardwareEn",
    "body", "bodyZh", "bodyEn", "category", "summary", "plugin", "target", "tour", "related", "keywords",
))
_TARGET_KEYS = frozenset(("page", "group", "pane", "item", "tab", "view", "focus"))


class FetchTooLargeError(ValueError):
    """Raised when an HTTP response exceeds the allowed byte ceiling."""


def default_docs_url(repo_root=None):
    """Resolve the online docs URL from protocol/ids.json `urls.docs_site` or derive from `urls.update_repo`."""
    candidates = []
    if repo_root is not None:
        candidates.append(Path(repo_root) / "protocol" / "ids.json")
    here = Path(__file__).resolve()
    # Repo checkout: agent/agentd/brain/codex_sync.py -> parents[3] is repo root.
    if len(here.parents) > 3:
        candidates.append(here.parents[3] / "protocol" / "ids.json")
    candidates.append(here.parents[1] / "protocol" / "ids.json")
    for path in candidates:
        if not path.is_file():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        urls = data.get("urls") if isinstance(data, dict) else None
        if not isinstance(urls, dict):
            continue
        site = urls.get("docs_site")
        if isinstance(site, str) and site.startswith("https://"):
            return site.rstrip("/")
        repo = urls.get("update_repo")
        if isinstance(repo, str):
            parsed = urlparse(repo)
            parts = [p for p in parsed.path.split("/") if p]
            if parsed.hostname == "github.com" and len(parts) >= 2:
                owner, name = parts[0].lower(), parts[1].removesuffix(".git")
                return f"https://{owner}.github.io/{name}"
    return DEFAULT_DOCS_URL


def resolve_docs_dir(docs_dir=None):
    """Locate the offline docs directory: explicit override, staged packaged agentd/docs, or repo docs/."""
    if docs_dir is not None:
        return Path(docs_dir)
    here = Path(__file__).resolve()
    # Packaged agentd stages docs into agentd/docs beside brain/.
    packaged = here.parents[1] / "docs"
    if (packaged / "manual" / "index.json").is_file():
        return packaged
    if len(here.parents) > 3:
        repo_docs = here.parents[3] / "docs"
        if (repo_docs / "manual" / "index.json").is_file():
            return repo_docs
    return packaged if packaged.is_dir() else (here.parents[3] / "docs" if len(here.parents) > 3 else packaged)


def _safe_str(value, max_len=MAX_BODY_CHARS, *, allow_empty=True):
    if not isinstance(value, str):
        return False
    if not allow_empty and not value.strip():
        return False
    if len(value) > max_len:
        return False
    if _SCRIPT_PATTERN.search(value):
        return False
    return True


def _safe_str_list(value, *, max_items=32, max_len=128):
    return (isinstance(value, list) and len(value) <= max_items
            and all(_safe_str(item, max_len, allow_empty=False) for item in value))


def _safe_target(value):
    if value is None:
        return True
    if not isinstance(value, dict) or not set(value) <= _TARGET_KEYS:
        return False
    if "page" not in value or not _safe_str(value["page"], 32, allow_empty=False):
        return False
    return all(_safe_str(v, 64, allow_empty=False) for v in value.values())


def validate_bundle(data):
    """Strictly validate an online codex bundle JSON object; raises ValueError on invalid structure or unsafe content."""
    if not isinstance(data, dict) or not set(data) <= _TOP_KEYS:
        raise ValueError("invalid_bundle_keys")
    version = data.get("version")
    if not _safe_str(version, 64, allow_empty=False):
        raise ValueError("invalid_bundle_version")
    updated_at = data.get("updated_at", "")
    if updated_at is not None and not _safe_str(updated_at, 64):
        raise ValueError("invalid_bundle_updated_at")
    notices = data.get("notices", [])
    entries = data.get("entries", [])
    guides = data.get("guides", [])
    if not isinstance(notices, list) or len(notices) > MAX_NOTICES:
        raise ValueError("invalid_bundle_notices")
    if not isinstance(entries, list) or len(entries) > MAX_ENTRIES:
        raise ValueError("invalid_bundle_entries")
    if not isinstance(guides, list) or len(guides) > MAX_GUIDES:
        raise ValueError("invalid_bundle_guides")

    clean_notices = []
    for item in notices:
        if not isinstance(item, dict) or not set(item) <= _NOTICE_KEYS:
            raise ValueError("invalid_notice_item")
        if not (_safe_str(item.get("id"), 64, allow_empty=False)
                and _safe_str(item.get("title"), MAX_TITLE_CHARS, allow_empty=False)
                and _safe_str(item.get("body"), 4000, allow_empty=False)):
            raise ValueError("invalid_notice_fields")
        if "level" in item and item["level"] is not None and item["level"] not in _NOTICE_LEVELS:
            raise ValueError("invalid_notice_level")
        if "tag" in item and item["tag"] is not None and item["tag"] not in _NOTICE_TAGS:
            raise ValueError("invalid_notice_tag")
        for key in ("date", "min_version", "max_version", "docId", "guideId"):
            if key in item and item[key] is not None and not _safe_str(item[key], 128):
                raise ValueError(f"invalid_notice_{key}")
        for key, limit in (("titleEn", MAX_TITLE_CHARS), ("summary", 500), ("summaryEn", 500), ("bodyEn", 4000),
                           ("banner", MAX_TITLE_CHARS), ("bannerEn", MAX_TITLE_CHARS)):
            if key in item and item[key] is not None and not _safe_str(item[key], limit):
                raise ValueError(f"invalid_notice_{key}")
        if "url" in item and item["url"] is not None:
            url = item["url"]
            if not _safe_str(url, 512, allow_empty=False) or not url.startswith("https://"):
                raise ValueError("invalid_notice_url")
        if not _safe_target(item.get("target")):
            raise ValueError("invalid_notice_target")
        clean_notices.append(dict(item))

    clean_entries = []
    for item in entries:
        if not isinstance(item, dict) or not set(item) <= _ENTRY_KEYS:
            raise ValueError("invalid_entry_item")
        if not (_safe_str(item.get("id"), 128, allow_empty=False) and _SLUG_RE.fullmatch(item["id"])
                and _safe_str(item.get("title"), MAX_TITLE_CHARS, allow_empty=False)
                and _safe_str(item.get("body"), MAX_BODY_CHARS, allow_empty=False)):
            raise ValueError("invalid_entry_fields")
        category = item.get("category", "manual")
        if category not in _DOC_CATEGORIES:
            raise ValueError("invalid_entry_category")
        if "order" in item and item["order"] is not None and type(item["order"]) is not int:
            raise ValueError("invalid_entry_order")
        for key in ("group", "plugin", "tour"):
            if key in item and item[key] is not None and not _safe_str(item[key], 64):
                raise ValueError(f"invalid_entry_{key}")
        if not _safe_target(item.get("target")):
            raise ValueError("invalid_entry_target")
        for key in ("related", "keywords"):
            if key in item and item[key] is not None and not _safe_str_list(item[key]):
                raise ValueError(f"invalid_entry_{key}")
        clean_entries.append({**item, "category": category})

    clean_guides = []
    for item in guides:
        if not isinstance(item, dict) or not set(item) <= _GUIDE_KEYS:
            raise ValueError("invalid_guide_item")
        has_body = any(isinstance(item.get(k), str) and item[k].strip() for k in ("body", "bodyZh", "bodyEn"))
        if not (_safe_str(item.get("id"), 128, allow_empty=False) and _SLUG_RE.fullmatch(item["id"])
                and _safe_str(item.get("title"), MAX_TITLE_CHARS, allow_empty=False)
                and has_body):
            raise ValueError("invalid_guide_fields")
        for key in ("body", "bodyZh", "bodyEn"):
            if key in item and item[key] is not None and not _safe_str(item[key], MAX_BODY_CHARS):
                raise ValueError(f"invalid_guide_{key}")
        category = item.get("category", "guides")
        if category not in _DOC_CATEGORIES:
            raise ValueError("invalid_guide_category")
        if "tier" in item and item["tier"] is not None and item["tier"] not in _SETUP_TIERS:
            raise ValueError("invalid_guide_tier")
        for key, limit in (("code", 32), ("titleEn", MAX_TITLE_CHARS), ("subtitle", 300), ("subtitleEn", 300),
                           ("hardware", 200), ("hardwareEn", 200), ("summary", 500)):
            if key in item and item[key] is not None and not _safe_str(item[key], limit):
                raise ValueError(f"invalid_guide_{key}")
        for key in ("plugin", "tour"):
            if key in item and item[key] is not None and not _safe_str(item[key], 64):
                raise ValueError(f"invalid_guide_{key}")
        if not _safe_target(item.get("target")):
            raise ValueError("invalid_guide_target")
        for key in ("related", "keywords"):
            if key in item and item[key] is not None and not _safe_str_list(item[key]):
                raise ValueError(f"invalid_guide_{key}")
        clean_guides.append({**item, "category": category})

    return {
        "version": version.strip(),
        "updated_at": (updated_at or "").strip(),
        "notices": clean_notices,
        "entries": clean_entries,
        "guides": clean_guides,
    }


def _parse_frontmatter(raw):
    match = _FRONTMATTER_RE.match(raw)
    if not match:
        return {}, raw.strip()
    meta = {}
    for line in match.group(1).splitlines():
        line = line.strip()
        if not line or line.startswith("#") or ":" not in line:
            continue
        key, value = line.split(":", 1)
        key, value = key.strip(), value.strip()
        if key == "target":
            try:
                parsed = json.loads(value)
                if isinstance(parsed, dict):
                    meta[key] = parsed
            except ValueError:
                pass
        elif key == "order":
            try:
                meta[key] = int(value)
            except ValueError:
                pass
        elif key == "related":
            meta[key] = [part.strip() for part in value.split(",") if part.strip()]
        elif key == "keywords":
            meta[key] = [part.strip() for part in value.split(",") if part.strip()]
        else:
            meta[key] = value
    return meta, raw[match.end():].strip()


def _extract_title(body, fallback):
    match = _HEADING_RE.search(body)
    return match.group(1).strip() if match else fallback


def load_builtin_corpus(docs_dir=None):
    """Load built-in offline documentation from docs/manual/, docs/guides/, docs/product.md, docs/troubleshooting.md."""
    root = resolve_docs_dir(docs_dir)
    groups = []
    entries = []
    guides = []

    manual_dir = root / "manual"
    index_path = manual_dir / "index.json"
    if index_path.is_file():
        try:
            index_data = json.loads(index_path.read_text(encoding="utf-8"))
            if isinstance(index_data, dict) and isinstance(index_data.get("groups"), list):
                groups = [g for g in index_data["groups"] if isinstance(g, dict) and "id" in g and "label" in g]
        except (OSError, ValueError):
            pass

    if manual_dir.is_dir():
        for md_path in sorted(manual_dir.rglob("*.md")):
            if md_path.name.lower() == "readme.md":
                continue
            try:
                raw = md_path.read_text(encoding="utf-8")
            except OSError:
                continue
            meta, body = _parse_frontmatter(raw)
            doc_id = meta.get("id") or md_path.stem
            group = meta.get("group") or md_path.parent.name
            title = meta.get("title") or _extract_title(body, doc_id)
            entries.append({
                "id": doc_id,
                "title": title,
                "category": "manual",
                "group": group,
                "order": meta.get("order", 999),
                "plugin": meta.get("plugin"),
                "target": meta.get("target"),
                "tour": meta.get("tour"),
                "related": meta.get("related", []),
                "keywords": meta.get("keywords", []),
                "body": body,
                "source": "builtin",
            })

    guides_dir = root / "guides"
    if guides_dir.is_dir():
        for md_path in sorted(guides_dir.glob("*.md")):
            try:
                raw = md_path.read_text(encoding="utf-8")
            except OSError:
                continue
            meta, body = _parse_frontmatter(raw)
            stem = md_path.name[:-3]  # preserves e.g. "browser-extension.en"
            doc_id = meta.get("id") or f"guide:{stem}"
            title = meta.get("title") or _extract_title(body, stem)
            guides.append({
                "id": doc_id,
                "title": title,
                "category": "guides",
                "group": "guides",
                "order": meta.get("order", 999),
                "plugin": meta.get("plugin"),
                "target": meta.get("target"),
                "tour": meta.get("tour"),
                "related": meta.get("related", []),
                "keywords": meta.get("keywords", []),
                "body": body,
                "source": "builtin",
            })

    for filename, doc_id, category in (
        ("product.md", "product", "guides"),
        ("product.en.md", "product.en", "guides"),
        ("troubleshooting.md", "troubleshooting", "troubleshooting"),
        ("troubleshooting.en.md", "troubleshooting.en", "troubleshooting"),
    ):
        path = root / filename
        if not path.is_file():
            continue
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError:
            continue
        meta, body = _parse_frontmatter(raw)
        title = meta.get("title") or _extract_title(body, doc_id)
        guides.append({
            "id": doc_id,
            "title": title,
            "category": category,
            "group": category,
            "order": meta.get("order", 999),
            "plugin": meta.get("plugin"),
            "target": meta.get("target"),
            "tour": meta.get("tour"),
            "related": meta.get("related", []),
            "keywords": meta.get("keywords", []),
            "body": body,
            "source": "builtin",
        })

    return {"groups": groups, "entries": entries, "guides": guides, "notices": []}


def _http_fetch(url, max_bytes, timeout):
    """Fetch url bytes with a strict response size cap; raises FetchTooLargeError or network errors."""
    req = Request(url, headers={"User-Agent": "AgenticComplex-CodexSync/1.0", "Accept": "application/json"})
    with urlopen(req, timeout=timeout) as resp:
        declared = resp.headers.get("Content-Length")
        if declared is not None:
            try:
                if int(declared) > max_bytes:
                    raise FetchTooLargeError("response_too_large")
            except ValueError:
                pass
        chunks = []
        total = 0
        while True:
            chunk = resp.read(min(32768, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise FetchTooLargeError("response_too_large")
            chunks.append(chunk)
        return b"".join(chunks)


class CodexSync:
    """Offline-first codex corpus manager with explicit on-demand online sync."""

    def __init__(self, state_dir, docs_url=None, *, docs_dir=None, clock=time.time, fetcher=None):
        self.state_dir = Path(state_dir) if state_dir is not None else None
        self.docs_url = (docs_url or default_docs_url()).rstrip("/")
        self.docs_dir = docs_dir
        self._clock = clock
        self._fetcher = fetcher or _http_fetch
        self._lock = threading.RLock()
        self._checked_at = None  # epoch seconds of last sync attempt
        self._remote_version = None
        self._builtin_cache = None
        self._builtin_at = 0.0  # epoch seconds, set with _builtin_cache

    @property
    def cache_path(self):
        return None if self.state_dir is None else self.state_dir / CACHE_FILE

    def _read_cache(self):
        path = self.cache_path
        if path is None or not path.is_file():
            return None
        try:
            raw = path.read_bytes()
            if len(raw) > BUNDLE_MAX_BYTES:
                return None
            return self._current(validate_bundle(json.loads(raw.decode("utf-8"))))
        except (OSError, ValueError, UnicodeError):
            return None

    def _builtin(self):
        if self._builtin_cache is None:
            self._builtin_cache = load_builtin_corpus(self.docs_dir)
            root = resolve_docs_dir(self.docs_dir)
            self._builtin_at = max((path.stat().st_mtime for path in root.rglob("*.md")), default=0.0)
        return self._builtin_cache

    def _current(self, bundle):
        """The bundle without its texts when the website was built before the docs shipped here; its notices always count."""
        self._builtin()
        try:
            built_at = datetime.fromisoformat(bundle["updated_at"]).timestamp()
        except ValueError:
            built_at = 0.0
        return bundle if built_at > self._builtin_at else {**bundle, "entries": [], "guides": []}

    def corpus(self):
        """Return the merged offline-first corpus: valid cached online bundle overlaid on built-in docs."""
        with self._lock:
            base = self._builtin()
            cached = self._read_cache()
        entries_by_id = {doc["id"]: dict(doc) for doc in base["entries"]}
        guides_by_id = {doc["id"]: dict(doc) for doc in base["guides"]}
        notices = []
        source = "builtin"
        version = None
        if cached is not None:
            source = "cache"
            version = cached["version"]
            notices = list(cached["notices"])
            for entry in cached["entries"]:
                prev = entries_by_id.get(entry["id"], {})
                entries_by_id[entry["id"]] = {
                    "group": prev.get("group", "general"),
                    "order": prev.get("order", 999),
                    "plugin": prev.get("plugin"),
                    "target": prev.get("target"),
                    "tour": prev.get("tour"),
                    "related": prev.get("related", []),
                    "keywords": prev.get("keywords", []),
                    **entry,
                    "source": "cache",
                }
            for guide in cached["guides"]:
                prev = guides_by_id.get(guide["id"], {})
                combined_body = guide.get("body") or "\n\n".join(
                    part for part in (guide.get("bodyZh"), guide.get("bodyEn")) if part
                )
                guides_by_id[guide["id"]] = {
                    "group": prev.get("group", guide.get("category", "guides")),
                    "order": prev.get("order", 999),
                    "plugin": prev.get("plugin"),
                    "target": prev.get("target"),
                    "tour": prev.get("tour"),
                    "related": prev.get("related", []),
                    "keywords": prev.get("keywords", []),
                    **guide,
                    "body": combined_body,
                    "source": "cache",
                }
        return {
            "groups": list(base["groups"]),
            "entries": list(entries_by_id.values()),
            "guides": list(guides_by_id.values()),
            "notices": notices,
            "source": source,
            "version": version,
        }

    def all_docs(self):
        """Flat list of all docs (manual entries + guides + troubleshooting) in the merged corpus."""
        merged = self.corpus()
        return [*merged["entries"], *merged["guides"]]

    def status(self):
        """Offline status snapshot; never performs network I/O."""
        with self._lock:
            cached = self._read_cache()
            checked_at = wall(self._checked_at) if self._checked_at is not None else None
            cached_version = cached["version"] if cached is not None else None
            has_update = bool(self._remote_version and self._remote_version != cached_version)
            return {
                "cached_version": cached_version,
                "checked_at": checked_at,
                "notices": list(cached["notices"]) if cached is not None else [],
                "has_update": has_update,
                "source": "cache" if cached is not None else "builtin",
            }

    def updates_payload(self):
        """Response payload for GET /codex/updates (offline, instant)."""
        with self._lock:
            cached = self._read_cache()
            info = self.status()
            return {**info, "bundle": cached}

    def sync(self, force=False, timeout=5.0):
        """On-demand online sync with 6-hour cooldown unless force=True. Never raises on network failure."""
        with self._lock:
            now = self._clock()
            if not force and self._checked_at is not None and (now - self._checked_at) < COOLDOWN_S:
                return {"ok": True, "updated": False, "skipped": True, "reason": "cooldown", **self.updates_payload()}
            cached = self._read_cache()
            cached_version = cached["version"] if cached is not None else None

        # Fetch manifest outside the lock so readers are never blocked by network I/O.
        manifest_url = f"{self.docs_url}/manifest.json"
        try:
            raw_manifest = self._fetcher(manifest_url, MANIFEST_MAX_BYTES, timeout)
        except FetchTooLargeError:
            return {"ok": False, "offline": False, "reason": "manifest_too_large", **self.status()}
        except (HTTPError, URLError, TimeoutError, OSError) as exc:
            return {"ok": False, "offline": True, "reason": type(exc).__name__, **self.status()}

        try:
            manifest = json.loads(raw_manifest.decode("utf-8"))
        except (ValueError, UnicodeError):
            return {"ok": False, "offline": False, "reason": "invalid_manifest_json", **self.status()}

        if not isinstance(manifest, dict) or not _safe_str(manifest.get("version"), 64, allow_empty=False):
            return {"ok": False, "offline": False, "reason": "invalid_manifest_schema", **self.status()}

        remote_version = manifest["version"].strip()
        with self._lock:
            self._checked_at = self._clock()
            self._remote_version = remote_version

        if cached_version == remote_version and cached is not None:
            return {
                "ok": True,
                "updated": False,
                "skipped": False,
                **self.status(),
                "bundle": cached,
                "bundle_meta": {
                    "version": cached["version"],
                    "updated_at": cached["updated_at"],
                    "notices_count": len(cached["notices"]),
                    "entries_count": len(cached["entries"]),
                    "guides_count": len(cached["guides"]),
                },
            }

        bundle_url = f"{self.docs_url}/codex-bundle.json"
        try:
            raw_bundle = self._fetcher(bundle_url, BUNDLE_MAX_BYTES, timeout)
        except FetchTooLargeError:
            return {"ok": False, "offline": False, "reason": "bundle_too_large", **self.status()}
        except (HTTPError, URLError, TimeoutError, OSError) as exc:
            return {"ok": False, "offline": True, "reason": type(exc).__name__, **self.status()}

        try:
            bundle_data = json.loads(raw_bundle.decode("utf-8"))
            validated = validate_bundle(bundle_data)
        except (ValueError, UnicodeError) as exc:
            return {"ok": False, "offline": False, "reason": str(exc) or "invalid_bundle_schema", **self.status()}

        if self.cache_path is not None:
            try:
                self.cache_path.parent.mkdir(parents=True, exist_ok=True)
                atomic_write_json(self.cache_path, validated)
            except OSError:
                return {"ok": False, "offline": False, "reason": "cache_write_failed", **self.status()}

        with self._lock:
            self._remote_version = validated["version"]
            validated = self._current(validated)
            info = self.status()
        return {
            "ok": True,
            "updated": True,
            "skipped": False,
            **info,
            "bundle": validated,
            "bundle_meta": {
                "version": validated["version"],
                "updated_at": validated["updated_at"],
                "notices_count": len(validated["notices"]),
                "entries_count": len(validated["entries"]),
                "guides_count": len(validated["guides"]),
            },
        }


def get_codex_sync(server):
    """Return server's CodexSync instance, lazily initializing it from server.state_dir."""
    sync = getattr(server, "codex_sync", None)
    if sync is None:
        sync = CodexSync(getattr(server, "state_dir", None))
        server.codex_sync = sync
    return sync
