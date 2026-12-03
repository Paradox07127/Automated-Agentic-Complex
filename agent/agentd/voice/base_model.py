"""The TTS base model all characters share: the files of a manifest, downloaded on first use only by start(), resumed
from <name>.partial, checked by sha256 and kept under <support dir>/voice-base/<manifest version>/."""
from dataclasses import dataclass
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import threading
import time
import urllib.error
import urllib.request

from fsutil import atomic_write_json

MARKER = ".verified.json"  # {"files": [{"name", "bytes", "sha256"}, ...]} of the files whose sha256 was checked
PARTIAL = ".partial"
SPACE_MARGIN = 256 << 20
RETRIES = 5  # failed attempts per file before the download fails
BACKOFF_S = 1.0  # the wait after the first failed attempt, doubled after each further one
TIMEOUT_S = 30
CHUNK = 1 << 20

_NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]*")  # one path component; the leading character rules out "." and ".."
_SHA256 = re.compile(r"[0-9a-f]{64}")


@dataclass(frozen=True)
class ManifestFile:
    name: str
    url: str
    sha256: str
    bytes: int


@dataclass(frozen=True)
class Manifest:
    version: str
    files: tuple


@dataclass(frozen=True)
class State:
    name: str  # "absent" | "downloading" | "verifying" | "ready" | "failed"
    fraction: float | None = None  # downloading: bytes on disk over all bytes
    reason: str | None = None  # failed: "disk_space" | "sha256:<name>" | "download:<name>" | "error:<exception type>"


def load_manifest(doc):
    """The Manifest of a decoded JSON document {"version", "files": [{"name", "url", "sha256", "bytes"}]}; ValueError
    when a name or the version is not a plain file name, a url not http(s), a sha256 not 64 hex or bytes not above 0."""
    version = doc.get("version")
    if not isinstance(version, str) or not _NAME.fullmatch(version):
        raise ValueError(f"manifest version {version!r} is not a plain name")
    files = doc.get("files")
    if not isinstance(files, list) or not files:
        raise ValueError("manifest has no files")
    out = []
    for entry in files:
        name, url, sha, size = (entry.get(k) for k in ("name", "url", "sha256", "bytes"))
        if not isinstance(name, str) or not _NAME.fullmatch(name) or name.endswith(PARTIAL):
            raise ValueError(f"manifest file name {name!r} is not a plain file name")
        if not isinstance(url, str) or not url.startswith(("http://", "https://")):
            raise ValueError(f"{name}: url {url!r} is not http(s)")
        if not isinstance(sha, str) or not _SHA256.fullmatch(sha.lower()):
            raise ValueError(f"{name}: sha256 {sha!r} is not 64 hex digits")
        if type(size) is not int or size <= 0:
            raise ValueError(f"{name}: bytes {size!r} is not above 0")
        out.append(ManifestFile(name, url, sha.lower(), size))
    if len({f.name for f in out}) != len(out):
        raise ValueError("manifest names a file twice")
    return Manifest(version, tuple(out))


def root_for(support_dir, manifest):
    return Path(support_dir) / "voice-base" / manifest.version


def _sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        while block := stream.read(CHUNK):
            digest.update(block)
    return digest.hexdigest()


def _size(path):
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


class BaseModel:
    """The base model's files under root. opener: a urllib opener (the default one takes proxies from the
    environment); on_progress(done, total): bytes on disk and bytes of all files, called from the download thread."""

    def __init__(self, root, manifest, opener=None, on_progress=None, free_space=None):
        self.root = Path(root)
        self.manifest = manifest
        self._opener = opener or urllib.request.build_opener()
        self._on_progress = on_progress
        self._free_space = free_space or (lambda path: shutil.disk_usage(path).free)
        self._total = sum(f.bytes for f in manifest.files)
        self._lock = threading.Lock()
        self._thread = None
        self._phase = None  # the running download's State, or the last run's failed State
        self._verified = self._read_marker()

    def state(self):
        with self._lock:
            if self._phase is not None:
                return self._phase
        return State("ready") if all(self._done(f) for f in self.manifest.files) else State("absent")

    def start(self):
        """Downloads the missing files on a background thread; does nothing while one runs."""
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._phase = State("downloading", fraction=0.0)
            self._thread = threading.Thread(target=self._run, name="voice-base-model", daemon=True)
            self._thread.start()

    def _run(self):
        try:
            phase = self._download_all()
        except Exception as e:
            phase = State("failed", reason=f"error:{type(e).__name__}")
        with self._lock:
            self._phase = phase

    def _download_all(self):
        missing = [f for f in self.manifest.files if not self._done(f)]
        if not missing:
            return None
        self.root.mkdir(parents=True, exist_ok=True)
        short = sum(f.bytes - min(_size(self._partial(f)), f.bytes) for f in missing)
        if self._free_space(self.root) < short + SPACE_MARGIN:
            return State("failed", reason="disk_space")
        for f in missing:
            if not self._fetch(f):
                return State("failed", reason=f"download:{f.name}")
            self._set(State("verifying"))
            partial = self._partial(f)
            if _sha256(partial) != f.sha256:
                partial.unlink()
                return State("failed", reason=f"sha256:{f.name}")
            os.replace(partial, self.root / f.name)
            with self._lock:
                self._verified[f.name] = (f.bytes, f.sha256)
                marker = [{"name": n, "bytes": b, "sha256": s} for n, (b, s) in self._verified.items()]
            atomic_write_json(self.root / MARKER, {"files": marker})
        return None

    def _fetch(self, f):
        """Brings f's partial to f.bytes; False after RETRIES failed attempts."""
        partial = self._partial(f)
        failures = 0
        while (have := _size(partial)) != f.bytes:
            if have > f.bytes:
                partial.unlink()
                continue
            if failures == RETRIES:
                return False
            if failures:
                time.sleep(BACKOFF_S * 2 ** (failures - 1))
            request = urllib.request.Request(f.url, headers={"Range": f"bytes={have}-"} if have else {})
            try:
                with self._opener.open(request, timeout=TIMEOUT_S) as response:
                    # A server that ignores Range answers 200 with the whole file.
                    resumed = response.status == 206
                    with open(partial, "ab" if resumed else "wb") as out:
                        done = have if resumed else 0
                        while block := response.read(CHUNK):
                            out.write(block)
                            done += len(block)
                            self._progress(f, done)
            except urllib.error.HTTPError as e:
                e.close()
                if e.code == 416:
                    partial.unlink(missing_ok=True)
                failures += 1
            except (OSError, http.client.HTTPException):
                failures += 1
            else:
                if _size(partial) != f.bytes:
                    failures += 1
        return True

    def _progress(self, current, current_bytes):
        done = current_bytes + sum(f.bytes for f in self.manifest.files if f is not current and self._done(f))
        self._set(State("downloading", fraction=done / self._total))
        if self._on_progress:
            self._on_progress(done, self._total)

    def _set(self, phase):
        with self._lock:
            self._phase = phase

    def _done(self, f):
        with self._lock:
            verified = self._verified.get(f.name) == (f.bytes, f.sha256)
        return verified and _size(self.root / f.name) == f.bytes

    def _partial(self, f):
        return self.root / (f.name + PARTIAL)

    def _read_marker(self):
        try:
            files = json.loads((self.root / MARKER).read_bytes())["files"]
            return {e["name"]: (e["bytes"], e["sha256"]) for e in files}
        except (OSError, ValueError, KeyError, TypeError):
            return {}
