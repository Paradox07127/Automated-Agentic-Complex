from datetime import date
from http.client import HTTPException
import json
from pathlib import Path
import re
import threading
import time
from urllib.request import Request, build_opener

from fsutil import atomic_write_json, read_json
from infra.localtime import wall

REPO_URL = "https://github.com/Paradox07127/Automated-Agentic-Complex"  # protocol/ids.json urls.update_repo
DOCS_URL = "https://paradox07127.github.io/Automated-Agentic-Complex"  # protocol/ids.json urls.docs_site
MAIL_FILE = "release-mail.json"
MAX_BYTES = 2 * 1024 * 1024
MAX_READ = 500
MAX_NOTICES = 50
EMPTY = {"releases": [], "notices": [], "read": [], "checked_at": None, "notices_checked_at": None}

_SCRIPT_PATTERN = re.compile(
    r"<\s*script\b[^>]*>[\s\S]*?<\s*/\s*script\s*>|<\s*script\s+[a-z]+\s*=|javascript\s*:|<[a-z][^>]*\bon[a-z]+\s*=",
    re.I,
)
_NOTICE_CHOICES = {"level": ("info", "warning", "tip"), "tag": ("RELEASE", "GUIDE", "SYSTEM")}
_NOTICE_TEXTS = {"min_version": 128, "max_version": 128, "docId": 128, "guideId": 128, "titleEn": 200, "summary": 500,
                 "summaryEn": 500, "bodyEn": 4000, "banner": 200, "bannerEn": 200}
_NOTICE_KEYS = frozenset((
    "id", "title", "titleEn", "summary", "summaryEn", "body", "bodyEn",
    "banner", "bannerEn", "level", "tag", "date", "min_version", "max_version", "docId", "guideId", "target", "url",
))
_TARGET_KEYS = frozenset(("page", "group", "pane", "item", "tab", "view", "focus"))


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


def read_notices(raw):
    data = json.loads(raw)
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
        of = f" in {item.get('id')}"
        for key, limit in (("id", 64), ("title", 200), ("body", 4000)):
            if not _safe_str(item.get(key), limit):
                raise ValueError(f"invalid_notice_{key}{of}")
        if not _calendar_date(item.get("date")):
            raise ValueError("invalid_notice_date" + of)
        for key, choices in _NOTICE_CHOICES.items():
            if item.get(key) is not None and item[key] not in choices:
                raise ValueError(f"invalid_notice_{key}{of}")
        for key, limit in _NOTICE_TEXTS.items():
            if item.get(key) is not None and not _safe_str(item[key], limit, allow_empty=True):
                raise ValueError(f"invalid_notice_{key}{of}")
        url = item.get("url")
        if url is not None and not (_safe_str(url, 512) and url.startswith("https://")):
            raise ValueError("invalid_notice_url" + of)
        if not _safe_target(item.get("target")):
            raise ValueError("invalid_notice_target" + of)
    return [{key: item[key] for key in item if key in _NOTICE_KEYS} for item in notices]


def _releases(raw):
    answer = json.loads(raw)
    if not isinstance(answer, list):
        raise ValueError("invalid_releases")
    try:
        found = [{"tag": r["tag_name"], "version": r["tag_name"].removeprefix("v"), "name": r["name"] or r["tag_name"],
                  "published_at": r["published_at"], "prerelease": r["prerelease"], "url": r["html_url"], "body": r["body"] or ""}
                 # The other tag holds the components the app downloads (tools/release/publish_github.py).
                 for r in answer if not r["draft"] and r["tag_name"].startswith("v")]
        return sorted(found, key=lambda release: release["published_at"], reverse=True)
    except (KeyError, TypeError, AttributeError) as error:
        raise ValueError("invalid_releases") from error


def _with_read(read, ids):
    return list(dict.fromkeys([*read, *ids]))[-MAX_READ:]


def http_fetch(url, max_bytes, timeout):
    req = Request(url, headers={"User-Agent": "AgenticComplex-CodexSync/1.0", "Accept": "application/json"})
    # urlopen keeps the proxies of its first call.
    with build_opener().open(req, timeout=timeout) as resp:
        body = resp.read(max_bytes + 1)
    if len(body) > max_bytes:
        raise ValueError("response_too_large")
    return body


class ReleaseMail:
    """The app's releases, the website's notices, and which of both the user has read."""

    def __init__(self, state_dir, repo_url=REPO_URL, docs_url=DOCS_URL, *, clock=time.time, fetcher=http_fetch):
        self._path = None if state_dir is None else Path(state_dir) / MAIL_FILE
        releases = repo_url.replace("https://github.com/", "https://api.github.com/repos/") + "/releases?per_page=30"
        # source: (address, parser, seconds a check holds, the state's key of its last check)
        self._sources = {"releases": (releases, _releases, 3600, "checked_at"),
                         "notices": (docs_url + "/codex-bundle.json", read_notices, 6 * 3600, "notices_checked_at")}
        self._clock = clock
        self._fetcher = fetcher
        self._lock = threading.Lock()
        self._sync_locks = {source: threading.Lock() for source in self._sources}

    def _load(self):
        """OSError or ValueError when the file is there but does not read, so nothing writes over it."""
        saved = {}
        if self._path is not None:
            try:
                saved = read_json(self._path)
            except FileNotFoundError:
                pass
            if not isinstance(saved, dict):
                raise ValueError("release_mail_unreadable")
        return {**EMPTY, **saved}

    def _save(self, state):
        if self._path is not None:
            atomic_write_json(self._path, state)

    def view(self):
        with self._lock:
            try:
                state = self._load()
            except (OSError, ValueError):
                state = EMPTY
        checked_at = state["checked_at"]
        return {"releases": state["releases"], "notices": state["notices"], "read": state["read"],
                "checked_at": None if checked_at is None else wall(checked_at)}

    def mark_read(self, ids):
        with self._lock:
            state = self._load()
            state["read"] = _with_read(state["read"], ids)
            self._save(state)
            return state["read"]

    def sync(self, source, force=False, timeout=5.0):
        url, parse, holds, stamp = self._sources[source]
        # One sync of a source at a time, so a slower earlier fetch never saves its list over a newer one.
        with self._sync_locks[source]:
            with self._lock:
                try:
                    checked_at = self._load()[stamp]
                except (OSError, ValueError):
                    checked_at = None
            # A check time ahead of the clock does not count: the clock was set back.
            if not force and checked_at is not None and 0 <= self._clock() - checked_at < holds:
                return self._answer(ok=True)
            # outside _lock, so readers never wait for the network
            try:
                found = parse(self._fetcher(url, MAX_BYTES, timeout))
            except (OSError, HTTPException):
                return self._answer(ok=False, offline=True)
            except ValueError:
                return self._answer(ok=False)
            with self._lock:
                try:
                    state = self._load()
                    if source == "releases" and state["checked_at"] is None:
                        newest = [next((r for r in found if r["prerelease"] is kind), None) for kind in (False, True)]
                        state["read"] = _with_read(state["read"], [f"release:{r['tag']}" for r in reversed(found)
                                                                   if r not in newest])
                    state.update({source: found, stamp: self._clock()})
                    self._save(state)
                    saved = True
                except (OSError, ValueError):
                    saved = False
            return self._answer(ok=saved)

    def _answer(self, ok, offline=False):
        return {"ok": ok, "offline": offline, **self.view()}


def get_release_mail(server):
    mail = getattr(server, "release_mail", None)
    if mail is None:
        # setdefault: two first requests at once must share one lock.
        mail = vars(server).setdefault("release_mail", ReleaseMail(getattr(server, "state_dir", None)))
    return mail
