"""The TTS base model all characters share: the files of a manifest, downloaded on first use only by start() (or copied
from a folder the user picked), resumed from <name>.partial, checked by sha256, kept under
<support dir>/voice-base/<manifest version>/ and, for a tar.gz with "unpack", extracted beside it."""
from dataclasses import dataclass
import errno
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tarfile
import threading
import urllib.error
import urllib.request

from fsutil import atomic_write_json
from infra.platform import lock_file, open_private_file

# {"files": [{"name", "bytes", "sha256", "unpacked"?}, ...]} of the files whose sha256 was checked; "unpacked" names
# the directory the file's archive was extracted to.
MARKER = ".verified.json"
LOCK = ".lock"  # held for a whole download: agentd processes of one user share the root
PARTIAL = ".partial"
UNPACKING = ".unpacking"
SPACE_MARGIN = 256 << 20
RETRIES = 5  # failed attempts per file before the download fails
BACKOFF_S = 1.0  # the wait after the first failed attempt, doubled after each further one
TIMEOUT_S = 30
CHUNK = 1 << 20
IMPORT_DEPTH = 4  # directory levels below an import's folder that it searches

_NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]*")  # one path component; the leading character rules out "." and ".."
_SHA256 = re.compile(r"[0-9a-f]{64}")


@dataclass(frozen=True)
class ManifestFile:
    name: str
    url: str
    sha256: str
    bytes: int
    unpack: str | None = None  # the directory under the root that becomes the tar.gz's one top directory


@dataclass(frozen=True)
class Manifest:
    version: str
    files: tuple


@dataclass(frozen=True)
class State:
    name: str  # "absent" | "downloading" | "verifying" | "ready" | "failed"
    fraction: float | None = None  # downloading: bytes on disk over all bytes
    # failed: "disk_space" | "sha256:<name>" | "download:<name>" | "unpack:<name>" | "import_missing:<count>" |
    # "error:<exception type>"
    reason: str | None = None


def _relative(path):
    return isinstance(path, str) and all(_NAME.fullmatch(part) for part in path.split("/"))


def load_manifest(doc, variant=None):
    """The Manifest of a decoded JSON document {"version", "files": [{"name", "url", "sha256", "bytes", "unpack"?,
    "variant"?}]}, with the files that name no variant and those of variant; ValueError when the version is not a plain
    name, a name or unpack not plain names joined by "/", an unpack not on a .tar.gz or overlapping another file or
    unpack, a url not http(s), a sha256 not 64 hex or bytes not above 0."""
    version = doc.get("version")
    if not isinstance(version, str) or not _NAME.fullmatch(version):
        raise ValueError(f"manifest version {version!r} is not a plain name")
    files = doc.get("files")
    if not isinstance(files, list) or not files:
        raise ValueError("manifest has no files")
    out = []
    for entry in files:
        name, url, sha, size, unpack = (entry.get(k) for k in ("name", "url", "sha256", "bytes", "unpack"))
        if not _relative(name) or name.endswith(PARTIAL):
            raise ValueError(f"manifest file name {name!r} is not a relative path of plain names")
        if unpack is not None and (not _relative(unpack) or not name.endswith(".tar.gz")):
            raise ValueError(f"{name}: unpack {unpack!r} is not a relative path of plain names on a .tar.gz")
        if not isinstance(url, str) or not url.startswith(("http://", "https://")):
            raise ValueError(f"{name}: url {url!r} is not http(s)")
        if not isinstance(sha, str) or not _SHA256.fullmatch(sha.lower()):
            raise ValueError(f"{name}: sha256 {sha!r} is not 64 hex digits")
        if type(size) is not int or size <= 0:
            raise ValueError(f"{name}: bytes {size!r} is not above 0")
        if entry.get("variant", variant) == variant:
            out.append(ManifestFile(name, url, sha.lower(), size, unpack))
    if len({f.name for f in out}) != len(out):
        raise ValueError("manifest names a file twice")
    for f in out:
        # An unpack replaces its whole directory, so nothing else may live in it.
        others = [g.name for g in out] + [g.unpack for g in out if g.unpack and g is not f]
        if f.unpack and any(f"{p}/".startswith(f"{f.unpack}/") or f"{f.unpack}/".startswith(f"{p}/") for p in others):
            raise ValueError(f"{f.name}: unpack {f.unpack!r} overlaps another file or unpack")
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
    """The size of the regular file at path, 0 when there is none; a symlink or reparse point is not followed."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return 0
    return info.st_size if stat.S_ISREG(info.st_mode) and not _linked(info) else 0


def _linked(info):
    """An lstat result is a symlink or, on Windows, another reparse point such as a junction."""
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _real_dir(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISDIR(info.st_mode) and not _linked(info)


def _make_parents(root, name):
    """Creates the directories of name (a path under root) that are missing; OSError when one is a link or no directory."""
    path = root
    for part in name.split("/")[:-1]:
        path = path / part
        path.mkdir(exist_ok=True)
        if not _real_dir(path):
            raise OSError(errno.ELOOP, "not a plain directory", str(path))


def _remove_tree(path):
    """Removes what is at path; a link is removed itself, never what it points to."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if _linked(info) or not stat.S_ISDIR(info.st_mode):
        path.unlink()
    else:
        shutil.rmtree(path, ignore_errors=True)


def _candidates(folder, files):
    """{f: [path, ...]} of the regular files under folder, at most IMPORT_DEPTH directory levels down and reached
    through no link, whose basename and size are f's."""
    by_name = {f.name.rsplit("/", 1)[-1]: f for f in files}
    found = {}
    for top, dirs, names in os.walk(folder):
        depth = len(Path(top).relative_to(folder).parts)
        dirs[:] = sorted(d for d in dirs if depth < IMPORT_DEPTH and _real_dir(Path(top) / d))
        for name in sorted(names):
            f = by_name.get(name)
            if f is not None and _size(Path(top) / name) == f.bytes:
                found.setdefault(f, []).append(Path(top) / name)
    return found


def _range_start(content_range):
    """The first byte of a Content-Range "bytes <first>-<last>/<total>"; None when it is not one."""
    match = re.fullmatch(r"bytes (\d+)-\d+/(\d+|\*)", content_range or "")
    return int(match[1]) if match else None


class _Cancelled(Exception):
    """cancel() was asked while a download or copy ran."""


def _plain_member(member):
    """A regular file or directory whose name stays under the extraction directory."""
    parts = member.name.split("/")
    return (member.isfile() or member.isdir()) and "\\" not in member.name and not {"", ".", ".."} & set(parts)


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
        self._stop = threading.Event()
        self._verified = self._read_marker()

    def state(self):
        with self._lock:
            if self._phase is not None:
                return self._phase
        return State("ready") if all(self._done(f) for f in self.manifest.files) else State("absent")

    def start(self, source=None):
        """Downloads the missing files on a background thread, or with source (a folder) copies them from the files
        found under it without any request; does nothing while one runs."""
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._phase = State("downloading", fraction=0.0)
            self._stop.clear()
            self._thread = threading.Thread(target=self._run, args=(source,), name="voice-base-model", daemon=True)
            self._thread.start()

    def cancel(self):
        """Stops the running download or copy at its next block; it then ends "absent" with its partial kept for the
        next start to resume. Does nothing while none runs."""
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                self._stop.set()

    def _run(self, source):
        try:
            phase = self._download_all(source)
        except _Cancelled:
            phase = None
        except Exception as e:
            phase = State("failed", reason=f"error:{type(e).__name__}")
        with self._lock:
            self._phase = phase

    def _download_all(self, source):
        if all(self._done(f) for f in self.manifest.files):
            return None
        self.root.mkdir(parents=True, exist_ok=True)
        lock = open_private_file(self.root / LOCK, os.O_RDWR | os.O_CREAT)
        try:
            lock_file(lock)
            verified = self._read_marker()  # what another process finished while this one waited
            with self._lock:
                self._verified = verified
            return self._download_missing(source)
        finally:
            os.close(lock)

    def _download_missing(self, source):
        missing = [f for f in self.manifest.files if not self._done(f)]
        if not missing:
            return None
        fetch = [f for f in missing if not self._fetched(f)]
        for f in fetch:
            _make_parents(self.root, f.name)
            # Renamed into place but not recorded: back to a full partial, which is only checked.
            if _size(self.root / f.name) == f.bytes and not os.path.lexists(self._partial(f)):
                os.replace(self.root / f.name, self._partial(f))
        found = None if source is None else _candidates(Path(source), fetch)
        short = sum(f.bytes - min(_size(self._partial(f)), f.bytes) for f in fetch if found is None or f in found)
        if self._free_space(self.root) < short + SPACE_MARGIN:
            return State("failed", reason="disk_space")
        lost = 0
        for f in missing:
            if f in fetch:
                _make_parents(self.root, f.name)
                partial = self._partial(f)
                if found is None:
                    if not self._fetch(f):
                        return State("failed", reason=f"download:{f.name}")
                    self._set(State("verifying"))
                    if _sha256(partial) != f.sha256:
                        partial.unlink()
                        return State("failed", reason=f"sha256:{f.name}")
                elif not self._copy(f, found.get(f, ())):
                    lost += 1
                    continue
                os.replace(partial, self.root / f.name)
                self._record(f, None)
            if f.unpack:
                self._set(State("verifying"))
                try:
                    self._unpack(f)
                except (tarfile.TarError, ValueError):
                    return State("failed", reason=f"unpack:{f.name}")
                self._record(f, f.unpack)
        return State("failed", reason=f"import_missing:{lost}") if lost else None

    def _record(self, f, unpacked):
        with self._lock:
            self._verified[f.name] = (f.bytes, f.sha256, unpacked)
            marker = [{"name": n, "bytes": b, "sha256": s, **({"unpacked": u} if u else {})}
                      for n, (b, s, u) in self._verified.items()]
        atomic_write_json(self.root / MARKER, {"files": marker})

    def _unpack(self, f):
        """Extracts f's archive to a temporary directory and renames its one top directory to f.unpack, replacing what
        an interrupted earlier unpack left there; ValueError for any member but a plain file or directory under it."""
        dest = self.root / f.unpack
        temp = self.root / (f.unpack + UNPACKING)
        _make_parents(self.root, f.unpack)
        _remove_tree(temp)
        temp.mkdir()
        try:
            with tarfile.open(self.root / f.name, "r:gz") as archive:
                members = archive.getmembers()
                tops = {m.name.split("/")[0] for m in members}
                if len(tops) != 1 or not all(_plain_member(m) for m in members):
                    raise ValueError(f"{f.name} holds a member that is not a plain file or directory under one top")
                archive.extractall(temp, members=members, filter="data")
            top = temp / tops.pop()
            if not top.is_dir():
                raise ValueError(f"{f.name} has no top directory")
            _remove_tree(dest)
            os.replace(top, dest)
        finally:
            _remove_tree(temp)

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
            if failures and self._stop.wait(BACKOFF_S * 2 ** (failures - 1)):
                raise _Cancelled
            request = urllib.request.Request(f.url, headers={"Range": f"bytes={have}-"} if have else {})
            try:
                with self._opener.open(request, timeout=TIMEOUT_S) as response:
                    # A server that ignores Range answers 200 with the whole file; a 206 that does not start at the
                    # partial's end cannot be appended, so the partial starts over.
                    resumed = response.status == 206
                    if resumed and _range_start(response.headers.get("Content-Range")) != have:
                        partial.unlink(missing_ok=True)
                    else:
                        if not resumed:
                            partial.unlink(missing_ok=True)
                        flags = os.O_WRONLY | os.O_CREAT | (os.O_APPEND if resumed else os.O_EXCL)
                        with os.fdopen(open_private_file(partial, flags), "ab" if resumed else "wb") as out:
                            done = have if resumed else 0
                            while done < f.bytes and (block := self._read(response, min(CHUNK, f.bytes - done))):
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

    def _copy(self, f, paths):
        """Copies the first of paths whose sha256 is f's into f's partial; False when none is."""
        partial = self._partial(f)
        for path in paths:
            partial.unlink(missing_ok=True)
            with open(path, "rb") as source, \
                    os.fdopen(open_private_file(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL), "wb") as out:
                done = 0
                while done < f.bytes and (block := self._read(source, min(CHUNK, f.bytes - done))):
                    out.write(block)
                    done += len(block)
                    self._progress(f, done)
            self._set(State("verifying"))
            if _sha256(partial) == f.sha256:
                return True
            partial.unlink()
        return False

    def _read(self, stream, size):
        if self._stop.is_set():
            raise _Cancelled
        return stream.read(size)

    def _progress(self, current, current_bytes):
        done = current_bytes + sum(f.bytes for f in self.manifest.files if f is not current and self._done(f))
        self._set(State("downloading", fraction=done / self._total))
        if self._on_progress:
            self._on_progress(done, self._total)

    def _set(self, phase):
        with self._lock:
            self._phase = phase

    def _fetched(self, f):
        with self._lock:
            verified = self._verified.get(f.name, ())[:2] == (f.bytes, f.sha256)
        return verified and _size(self.root / f.name) == f.bytes

    def _done(self, f):
        if not self._fetched(f):
            return False
        with self._lock:
            unpacked = self._verified[f.name][2]
        return f.unpack is None or unpacked == f.unpack and _real_dir(self.root / f.unpack)

    def _partial(self, f):
        return self.root / (f.name + PARTIAL)

    def _read_marker(self):
        try:
            files = json.loads((self.root / MARKER).read_bytes())["files"]
            return {e["name"]: (e["bytes"], e["sha256"], e.get("unpacked")) for e in files}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return {}
