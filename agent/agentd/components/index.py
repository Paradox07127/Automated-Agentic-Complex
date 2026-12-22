"""The component catalog: components-index.json, fetched over HTTPS on refresh(); the last good index is kept in
memory only."""
from datetime import datetime, timezone
import http.client
import json
import re
import threading
import urllib.error
import urllib.request

SCHEMA = "endfield-component-index/v1"
TIMEOUT_S = 30
MAX_INDEX_BYTES = 4 * 1024 * 1024
ID = re.compile(r"[a-z][a-z0-9._-]{0,63}")  # protocol/C11-components/validate.py
INTERFACE = re.compile(r"[A-Z][A-Za-z0-9.-]{0,63}")
VERSION = re.compile(r"[0-9]+(?:\.[0-9]+)*")
SHA256 = re.compile(r"[0-9a-f]{64}")
PLATFORMS = ("macos-arm64", "windows-x64")
KINDS = ("engine", "runtime", "weights")
TEXT_FIELDS = ("title", "description", "publisher")


class BadIndex(ValueError):
    """reason: "document" | "entry:<id, or its position when it has none>"."""


def _entry(doc, at):
    """The entry with every field, "revoked" None when absent; BadIndex when a field is missing or malformed."""
    label = doc.get("id") if isinstance(doc, dict) and isinstance(doc.get("id"), str) and doc["id"] else str(at)
    bad = BadIndex(f"entry:{label}")
    if not isinstance(doc, dict):
        raise bad
    text = lambda key: isinstance(doc.get(key), str)  # noqa: E731
    url = doc.get("url")
    requires = doc.get("requires")
    if not (text("id") and ID.fullmatch(doc["id"]) and text("version") and VERSION.fullmatch(doc["version"])
            and doc.get("platform") in PLATFORMS and doc.get("kind") in KINDS and all(map(text, TEXT_FIELDS))
            and all(type(doc.get(key)) is int and doc[key] > 0 for key in ("bytes", "installed_bytes"))
            and isinstance(url, str) and url.startswith("https://") and url.endswith(".tar.gz")
            and text("sha256") and SHA256.fullmatch(doc["sha256"])
            and isinstance(requires, dict)
            and all(isinstance(k, str) and (INTERFACE.fullmatch(k) or ID.fullmatch(k))
                    and isinstance(v, str) and VERSION.fullmatch(v) for k, v in requires.items())
            and (doc.get("revoked") is None or isinstance(doc["revoked"], str) and doc["revoked"])):
        raise bad
    fields = ("id", "version", "platform", "kind", "title", "description", "bytes", "installed_bytes", "url", "sha256", "requires",
              "publisher")
    return {**{key: doc[key] for key in fields}, "revoked": doc.get("revoked")}


def parse(raw):
    """The entries of the index bytes raw; BadIndex when the document or an entry is malformed."""
    try:
        doc = json.loads(raw)
    except ValueError:
        raise BadIndex("document") from None
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA or not isinstance(doc.get("generated_at"), str) \
            or not isinstance(doc.get("components"), list):
        raise BadIndex("document")
    entries = [_entry(entry, at) for at, entry in enumerate(doc["components"])]
    seen = set()
    for entry in entries:
        key = (entry["id"], entry["version"], entry["platform"])
        if key in seen:
            raise BadIndex(f"entry:{entry['id']}")
        seen.add(key)
    return entries


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Index:
    """url: --component-index, None when absent; platform: this machine's C11 platform (None: nothing is installable);
    opener: a urllib opener."""

    def __init__(self, url, platform=None, opener=None):
        self.url = url
        self.platform = platform
        self._opener = opener or urllib.request.build_opener()
        self._lock = threading.Lock()  # one fetch at a time
        self._state_lock = threading.Lock()
        self._state, self._reason = "absent", None
        self._entries, self._at = [], None  # the last good index and when it was fetched

    def status(self):
        """GET /components "index": "at" is when the entries listed were fetched, None before any good fetch."""
        with self._state_lock:
            return {"state": self._state, "reason": self._reason, "at": self._at, "url_set": self.url is not None}

    def entries(self):
        with self._state_lock:
            return list(self._entries)

    def entry(self, id, version):
        """The entry of id and version, this machine's platform first; None when the index has none."""
        found = [e for e in self.entries() if (e["id"], e["version"]) == (id, version)]
        return next((e for e in found if e["platform"] == self.platform), found[0] if found else None)

    def installable(self, entry):
        return entry["platform"] == self.platform and entry["revoked"] is None

    def refresh(self):
        """Fetches and checks the index; a failure keeps the last good entries."""
        if self.url is None:
            return
        with self._lock:
            self._set("loading", None)
            try:
                raw = self._get(self.url)
            except urllib.error.HTTPError as error:
                return self._set("failed", "unpublished" if error.code == 404 else "fetch")
            except (OSError, http.client.HTTPException):  # urllib.error.URLError is an OSError
                return self._set("failed", "fetch")
            try:
                entries = parse(raw)
            except BadIndex as error:
                return self._set("failed", str(error))
            with self._state_lock:
                self._state, self._reason, self._entries, self._at = "ready", None, entries, _now()

    def _get(self, url):
        with self._opener.open(urllib.request.Request(url), timeout=TIMEOUT_S) as response:
            raw = response.read(MAX_INDEX_BYTES + 1)
            if len(raw) > MAX_INDEX_BYTES:
                raise http.client.HTTPException("index_too_large")
            return raw

    def _set(self, state, reason):
        with self._state_lock:
            self._state, self._reason = state, reason

