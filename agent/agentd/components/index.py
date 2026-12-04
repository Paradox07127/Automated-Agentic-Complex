"""The component catalog: components-index.json and its detached Ed25519 signature <url>.sig, fetched on refresh();
the last good index is kept in memory only."""
import base64
import binascii
from datetime import datetime, timezone
import http.client
import json
import re
import threading
import urllib.request

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

SCHEMA = "endfield-component-index/v1"
TIMEOUT_S = 30
ID = re.compile(r"[a-z][a-z0-9._-]{0,63}")  # protocol/C11-components/validate.py
INTERFACE = re.compile(r"[A-Z][A-Za-z0-9.-]{0,63}")
VERSION = re.compile(r"[0-9]+(?:\.[0-9]+)*")
SHA256 = re.compile(r"[0-9a-f]{64}")
PLATFORMS = ("macos-arm64", "windows-x64")
KINDS = ("engine", "runtime", "weights")
TEXT_FIELDS = ("title", "description", "publisher")


class BadIndex(ValueError):
    """reason: "no_trusted_key" | "signature" | "document" | "entry:<id, or its position when it has none>"."""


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
            and type(doc.get("bytes")) is int and doc["bytes"] > 0
            and isinstance(url, str) and url.startswith("https://") and url.endswith(".tar.gz")
            and text("sha256") and SHA256.fullmatch(doc["sha256"])
            and text("tree_sha256") and SHA256.fullmatch(doc["tree_sha256"])
            and isinstance(requires, dict)
            and all(isinstance(k, str) and (INTERFACE.fullmatch(k) or ID.fullmatch(k))
                    and isinstance(v, str) and VERSION.fullmatch(v) for k, v in requires.items())
            and (doc.get("revoked") is None or isinstance(doc["revoked"], str) and doc["revoked"])):
        raise bad
    fields = ("id", "version", "platform", "kind", "title", "description", "bytes", "url", "sha256", "tree_sha256",
              "requires", "publisher")
    return {**{key: doc[key] for key in fields}, "revoked": doc.get("revoked")}


def parse(raw, signature, keys):
    """The entries of the index bytes raw whose base64 detached signature one of keys (raw Ed25519 public keys) made;
    BadIndex otherwise."""
    if not keys:
        raise BadIndex("no_trusted_key")
    try:
        sig = base64.b64decode(signature.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise BadIndex("signature") from None
    for key in keys:
        try:
            Ed25519PublicKey.from_public_bytes(key).verify(sig, raw)
            break
        except InvalidSignature:
            continue
    else:
        raise BadIndex("signature")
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
    """url: --component-index, None when absent; keys: the trusted raw Ed25519 public keys; platform: this machine's
    C11 platform (None: nothing is installable); opener: a urllib opener."""

    def __init__(self, url, keys, platform=None, opener=None):
        self.url = url
        self.keys = tuple(keys)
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
        """Fetches and checks the index and its signature; a failure keeps the last good entries."""
        if self.url is None:
            return
        with self._lock:
            self._set("loading", None)
            try:
                raw, signature = self._get(self.url), self._get(self.url + ".sig")
            except (OSError, http.client.HTTPException):  # urllib.error.URLError and HTTPError are OSErrors
                return self._set("failed", "fetch")
            try:
                entries = parse(raw, signature, self.keys)
            except BadIndex as error:
                return self._set("failed", str(error))
            with self._state_lock:
                self._state, self._reason, self._entries, self._at = "ready", None, entries, _now()

    def _get(self, url):
        with self._opener.open(urllib.request.Request(url), timeout=TIMEOUT_S) as response:
            return response.read()

    def _set(self, state, reason):
        with self._state_lock:
            self._state, self._reason = state, reason

