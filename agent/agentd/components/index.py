from datetime import datetime, timezone
import http.client
import json
import logging
from pathlib import Path
import platform
import re
import threading
import urllib.error
import urllib.request

LOG = logging.getLogger(__name__)
SCHEMA = "endfield-component-index/v1"
TIMEOUT_S = 30
MAX_INDEX_BYTES = 4 * 1024 * 1024
ID = re.compile(r"[a-z][a-z0-9._-]{0,63}")
INTERFACE = re.compile(r"[A-Z][A-Za-z0-9.-]{0,63}")
VERSION = re.compile(r"[0-9]+(?:\.[0-9]+)*")
SHA256 = re.compile(r"[0-9a-f]{64}")
# A relative path of plain names; none begins with a dot.
FILE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]*(?:/[A-Za-z0-9_][A-Za-z0-9._-]*)*")
PLATFORMS = ("macos-arm64", "windows-x64")
KINDS = ("engine", "runtime", "weights")
TEXT_FIELDS = ("title", "description", "publisher")
DOWNLOAD_FIELDS = ("url", "sha256", "files", "archive_bytes")  # for the store alone; bytes: the whole download


class BadIndex(ValueError):
    """The document is no index."""


def _files_fit(doc):
    """Whether files, what is downloaded beside the archive into payload/, are readable and make up bytes with the archive."""
    files, archive = doc.get("files", []), doc.get("archive_bytes", doc["bytes"])
    return (isinstance(files, list) and type(archive) is int and archive > 0
            and all(isinstance(f, dict) and isinstance(f.get("name"), str) and FILE.fullmatch(f["name"])
                    and isinstance(f.get("url"), str) and f["url"].startswith("https://")
                    and isinstance(f.get("sha256"), str) and SHA256.fullmatch(f["sha256"])
                    and type(f.get("bytes")) is int and f["bytes"] > 0 for f in files)
            and archive + sum(f["bytes"] for f in files) == doc["bytes"])


def read_entry(doc):
    """The entry doc holds, None when this version cannot read it."""
    if not isinstance(doc, dict):
        return None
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
            and (doc.get("revoked") is None or isinstance(doc["revoked"], str) and doc["revoked"])
            and _files_fit(doc)):
        return None
    fields = ("id", "version", "platform", "kind", "title", "description", "bytes", "installed_bytes", "requires", "publisher")
    return {**{key: doc[key] for key in fields}, **{key: doc[key] for key in DOWNLOAD_FIELDS if key in doc},
            "revoked": doc.get("revoked")}


def parse(raw):
    """Its entries but those this version cannot read: a newer app's index may hold kinds of packages unknown here."""
    try:
        doc = json.loads(raw)
    except (ValueError, RecursionError):
        raise BadIndex("document") from None
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA or not isinstance(doc.get("generated_at"), str) \
            or not isinstance(doc.get("components"), list):
        raise BadIndex("document")
    entries, skipped = {}, []
    for at, item in enumerate(doc["components"]):
        entry = read_entry(item)
        key = entry and (entry["id"], entry["version"], entry["platform"])
        if entry is None or key in entries:
            skipped.append(str(at))
        else:
            entries[key] = entry
    if skipped:
        LOG.warning("components: index entries skipped, not readable or listed twice, by position: %s", ", ".join(skipped))
    return list(entries.values())


def provided(components=None):
    """{name: version} an entry's `requires` is held against: this Python, the store's run of a package's setup.py, the text encoder
    motion/server.py reads, the websockets mocap/server.py is written for, and in a packaged app each component in the directory components with what its component.json provides."""
    found = {"runtime.python": platform.python_version(), "component-setup": "1", "motion-encoder": "1",
             "mocap-websockets": "17"}
    for path in sorted(components.glob("*/component.json")) if components is not None else ():
        try:
            doc = json.loads(path.read_bytes())
            found.update({doc["id"]: doc["version"], **doc["provides"]})
        except (OSError, ValueError, KeyError, TypeError) as error:
            LOG.warning("components: %s not read: %r", path, error)
    return found


def bundled_versions(components=None):
    """{id: version} of each readable component.json in the app's own components directory."""
    found = {}
    for path in sorted(components.glob("*/component.json")) if components is not None else ():
        try:
            doc = json.loads(path.read_bytes())
            if isinstance(doc.get("id"), str) and ID.fullmatch(doc["id"]) \
                    and isinstance(doc.get("version"), str) and VERSION.fullmatch(doc["version"]):
                found[doc["id"]] = doc["version"]
        except (OSError, ValueError, KeyError, TypeError) as error:
            LOG.warning("components: %s not read: %r", path, error)
    return found


def packaged_components():
    """The app's own components, of which this agentd is one; None in a checkout."""
    own = Path(__file__).resolve().parents[3]
    return own.parent if (own / "component.json").is_file() else None


def meets(requires, provides):
    """Each required version is the provided one or its first numbers: "3.12" is met by 3.12.9 and not by 3.13.0. As
    app/electron/src/main/components.ts has it."""
    return all(name in provides and f"{provides[name]}.".startswith(f"{version}.") for name, version in requires.items())


class Index:
    """url: None when absent; platform: this machine's platform, None when nothing is installable; provides: what
    this app meets the entries' `requires` with; own: entries the app itself lists, there without the index too."""

    def __init__(self, url, platform=None, opener=None, provides=None, own=()):
        self.url = url
        self.platform = platform
        self._provides = provides or {}
        self._own = list(own)
        self._opener = opener
        self._lock = threading.Lock()  # one fetch at a time
        self._state_lock = threading.Lock()
        self._state, self._reason = "absent", None
        self._entries, self._at = [], None

    def status(self):
        """"at": when the listed entries were fetched, None before any good fetch."""
        with self._state_lock:
            return {"state": self._state, "reason": self._reason, "at": self._at, "url_set": self.url is not None}

    def entries(self):
        with self._state_lock:
            return [*self._own, *self._entries]

    def entry(self, id, version):
        """This machine's platform first; None when the index has none."""
        found = [e for e in self.entries() if (e["id"], e["version"]) == (id, version)]
        return next((e for e in found if e["platform"] == self.platform), found[0] if found else None)

    def installable(self, entry):
        return self._published(entry) and meets(entry["requires"], self._provides)

    def needs_app(self, entry):
        """It is for this machine, and only another version of the app can run it."""
        return self._published(entry) and not meets(entry["requires"], self._provides)

    def _published(self, entry):
        return entry["platform"] == self.platform and entry["revoked"] is None

    def refresh(self):
        """A failure keeps the last good entries."""
        if self.url is None:
            return
        with self._lock:
            self._set("loading", None)
            try:
                raw = self._get()
            except urllib.error.HTTPError as error:
                return self._set("failed", "unpublished" if error.code == 404 else "fetch")
            except (OSError, http.client.HTTPException, ValueError):  # ValueError: a redirect to no address
                return self._set("failed", "fetch")
            try:
                entries = parse(raw)
            except BadIndex:
                return self._set("failed", "document")
            with self._state_lock:
                self._state, self._reason, self._entries = "ready", None, entries
                self._at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def _get(self):
        # An opener reads the proxy variables when it is built.
        with (self._opener or urllib.request.build_opener()).open(urllib.request.Request(self.url), timeout=TIMEOUT_S) as response:
            raw = response.read(MAX_INDEX_BYTES + 1)
            if len(raw) > MAX_INDEX_BYTES:
                raise http.client.HTTPException("index_too_large")
            return raw

    def _set(self, state, reason):
        with self._state_lock:
            self._state, self._reason = state, reason
