"""The TTS base model all characters share: the files of a manifest, downloaded (or copied from a folder the user
picked) only by start(), checked by sha256, kept under <support dir>/voice-base/<manifest version>/ and, for a tar.gz
with "unpack", extracted beside it."""
from dataclasses import dataclass
import errno
import functools
import json
import logging
import os
from pathlib import Path
import re
import shutil
import stat
import tarfile
import threading

from fsutil import atomic_write_json
from infra import paths
from infra.platform import lock_file, open_private_file
from resource_store import digest
from voice import transfer
from voice.transfer import PARTIAL

LOG = logging.getLogger(__name__)

# {"files": [{"name", "bytes", "sha256", "unpacked"?}, ...]} of the files whose sha256 was checked; "unpacked" names
# the directory the file's archive was extracted to.
MARKER = ".verified.json"
LOCK = ".lock"  # held for a whole download: agentd processes of one user share the root
UNPACKING = ".unpacking"
RETIRED = ("gsv-v5dev-*", "voices/v5dev")  # under root: a second GPT-SoVITS model of about 800 MB, no longer offered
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


def load_manifest(doc):
    """The Manifest of a decoded JSON document {"version", "files": [{"name", "url", "sha256", "bytes", "unpack"?}]};
    ValueError for a bad one."""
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


# The files of the Windows helper's kModel (ops_voice.cpp), with the same sizes and sha256.
RECOGNIZER_MANIFEST = Path(__file__).with_name("recognizer_manifest.json")


def recognizer_model(source, root=None):
    """The Windows helper's speech recognition model, under root or where the helper looks. source(): the
    voice_model_source setting."""
    manifest = load_manifest(json.loads(RECOGNIZER_MANIFEST.read_bytes()))
    return BaseModel((root or paths.recognizer_models_dir()) / manifest.version, manifest, hf_source=source)


def _real_dir(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISDIR(info.st_mode) and not transfer.linked(info)


def _make_parents(root, name):
    """Creates the directories of name (a path under root) that are missing; OSError when one is a link or no directory."""
    path = root
    for part in name.split("/")[:-1]:
        path = path / part
        path.mkdir(exist_ok=True)
        if not _real_dir(path):
            raise OSError(errno.ELOOP, "not a plain directory", str(path))


def _remove_tree(path):
    """Removes what is at path; a link is removed itself, never what it points to. OSError when something stays."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if transfer.linked(info) or not stat.S_ISDIR(info.st_mode):
        path.unlink()
    else:
        shutil.rmtree(path)


def _tree_bytes(path):
    """The sizes of the regular files under path, reached through no link."""
    total = 0
    for top, dirs, names in os.walk(path):
        dirs[:] = [d for d in dirs if _real_dir(Path(top) / d)]
        total += sum(info.st_size for info in (os.lstat(Path(top) / n) for n in names) if stat.S_ISREG(info.st_mode))
    return total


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
            if f is not None and transfer.size(Path(top) / name) == f.bytes:
                found.setdefault(f, []).append(Path(top) / name)
    return found


def _plain_member(member):
    """A regular file or directory whose name stays under the extraction directory."""
    parts = member.name.split("/")
    return (member.isfile() or member.isdir()) and "\\" not in member.name and not {"", ".", ".."} & set(parts)


class BaseModel:
    """The base model's files under root. hf_source(): the voice_model_source setting, which picks the host of the files
    on Hugging Face; None keeps the manifest's urls."""
    on_change = None  # callable(): state() may have changed, called as a download or copy starts, moves on and ends

    def __init__(self, root, manifest, opener=None, free_space=None, hf_source=None):
        self.root = Path(root)
        self.manifest = manifest
        self._hf_source = hf_source
        self._opener = opener
        self._space = {} if free_space is None else {"free_space": free_space}
        self._total = sum(f.bytes for f in manifest.files)
        self._lock = threading.Lock()
        self._worker = transfer.Worker("voice-base-model", self.root / "downloading")
        self._phase = None  # the running download's State, or the last run's failed State
        self._verified = self._read_marker()

    def state(self):
        with self._lock:
            if self._phase is not None:
                return self._phase
        return State("ready") if all(self._done(f) for f in self.manifest.files) else State("absent")

    def missing_bytes(self):
        """The bytes of the files a download would bring."""
        return sum(f.bytes for f in self.manifest.files if not self._fetched(f))

    def retired(self):
        """RETIRED's paths under root."""
        return [found for pattern in RETIRED for found in self.root.glob(pattern)]

    def start(self, source=None):
        """Downloads the missing files on a background thread, or with source (a folder) copies them from the files
        found under it without any request; does nothing while one runs."""
        with self._lock:
            if self._worker.running():
                return
            self._phase = State("downloading", fraction=0.0)
            self._worker.start(functools.partial(self._download_all, source), self._end, "" if source is None else None)
        self._changed()

    def resume(self):
        """Goes on with the download an agentd that stopped left."""
        if self._worker.left() is not None:
            self.start()
        else:
            self._drop_retired()

    def _drop_retired(self):
        """Removes RETIRED's files once every file in use is there."""
        if self.state().name != "ready":
            return
        for path in self.retired():
            try:
                _remove_tree(path)
            except OSError as error:
                LOG.warning("%s stays: %s", path, error)

    def cancel(self):
        """Stops the running download or copy, which then ends "absent", its partial kept for the next start."""
        with self._lock:
            self._worker.cancel()

    def delete(self, release=None):
        """Removes root; release() stops the processes that hold its files, once the model reads absent. False, removing
        nothing, while a download or copy runs; OSError when a file stays."""
        with self._lock:
            if self._worker.running():
                return False
            self._verified, self._phase = {}, None
            (self.root / MARKER).unlink(missing_ok=True)
        if release is not None:
            release()
        with self._lock:
            if self._worker.running():  # started during release(); it checks the files again
                return False
            _remove_tree(self.root)
        return True

    def old(self):
        """[{"version", "bytes", "modified"}] of the other version directories beside root, which an earlier manifest left;
        modified: the directory's mtime in epoch seconds."""
        try:
            entries = sorted(self.root.parent.iterdir())
        except FileNotFoundError:
            return []
        return [{"version": path.name, "bytes": _tree_bytes(path), "modified": int(os.lstat(path).st_mtime)} for path in entries
                if path.name != self.root.name and _NAME.fullmatch(path.name) and _real_dir(path)]

    def delete_old(self, version):
        """Removes the version directory beside root; ValueError when version is no plain name or root's own,
        FileNotFoundError when there is no such directory, another OSError when a file stays."""
        if not _NAME.fullmatch(version) or version == self.root.name:
            raise ValueError(f"{version!r} is not an old version")
        path = self.root.parent / version
        if not _real_dir(path):
            raise FileNotFoundError(version)
        if self.root.exists() and os.path.samefile(path, self.root):  # another spelling on a case-insensitive filesystem
            raise ValueError(f"{version!r} is not an old version")
        _remove_tree(path)

    def _end(self, phase, error):
        self._set(State("failed", reason=error) if error else phase)
        self._drop_retired()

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
            if transfer.size(self.root / f.name) == f.bytes and not os.path.lexists(self._partial(f)):
                os.replace(self.root / f.name, self._partial(f))
        found = None if source is None else _candidates(Path(source), fetch)
        short = sum(f.bytes - min(transfer.size(self._partial(f)), f.bytes) for f in fetch if found is None or f in found)
        if not transfer.enough_space(self.root, short, **self._space):
            return State("failed", reason="disk_space")
        lost = 0
        host = None
        for f in missing:
            if f in fetch:
                _make_parents(self.root, f.name)
                partial = self._partial(f)
                if found is None:
                    url = f.url
                    hub = transfer.HF_HOSTS["huggingface"] + "/"
                    if self._hf_source is not None and url.startswith(hub):
                        host = host or transfer.pick_hf_host(self._opener, self._hf_source(), url.removeprefix(hub))
                        url = f"{transfer.HF_HOSTS[host]}/{url.removeprefix(hub)}"
                    if not transfer.fetch(self._opener, url, partial, f.bytes, self._worker.stop,
                                          functools.partial(self._progress, f)):
                        return State("failed", reason=f"download:{f.name}")
                    self._set(State("verifying"))
                    if digest(partial) != f.sha256:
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

    def _copy(self, f, paths):
        """Copies the first of paths whose sha256 is f's into f's partial; False when none is."""
        partial = self._partial(f)
        for path in paths:
            partial.unlink(missing_ok=True)
            with open(path, "rb") as source, \
                    os.fdopen(open_private_file(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL), "wb") as out:
                transfer.copy_blocks(source, out, f.bytes, self._worker.stop, functools.partial(self._progress, f))
            self._set(State("verifying"))
            if digest(partial) == f.sha256:
                return True
            partial.unlink()
        return False

    def _progress(self, current, current_bytes):
        done = current_bytes + sum(f.bytes for f in self.manifest.files if f is not current and self._done(f))
        self._set(State("downloading", fraction=done / self._total))

    def _set(self, phase):
        with self._lock:
            self._phase = phase
        self._changed()

    def _changed(self):
        if self.on_change is not None:
            self.on_change()

    def _fetched(self, f):
        with self._lock:
            verified = self._verified.get(f.name, ())[:2] == (f.bytes, f.sha256)
        return verified and transfer.size(self.root / f.name) == f.bytes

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
