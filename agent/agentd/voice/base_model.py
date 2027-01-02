"""The TTS base model all characters share: the files of a manifest, downloaded (or copied from a folder the user
picked) only by start(), checked by sha256, kept under <support dir>/voice-base/<manifest version>/ and, for a tar.gz
with "unpack", extracted beside it."""
from dataclasses import dataclass
import functools
import json
import logging
import os
from pathlib import Path
import stat
import tempfile
import threading
import time

from fsutil import atomic_write_json, replace
from infra.platform import lock_file, open_private_file
from voice import transfer
from voice.transfer import File, Job, real_dir, remove_tree

LOG = logging.getLogger(__name__)

# {"files": [{"name", "bytes", "sha256", "unpacked"?}, ...]} of the files whose sha256 was checked; "unpacked" names
# the directory the file's archive was extracted to.
MARKER = ".verified.json"
LOCK = ".lock"  # held for a whole download: agentd processes of one user share the root
STAGE = ".voice-base-import-"
RETIRED = ("gsv-v5dev-*", "voices/v5dev")  # under root: files of an earlier base model, deleted once the current one is ready
IMPORT_DEPTH = 4  # directory levels below an import's folder that it searches
PARTIAL_EXPIRE_S = 7 * 86400  # incomplete downloads left untouched this long are dropped on startup


@dataclass(frozen=True)
class Manifest:
    version: str
    files: tuple


def load_manifest(doc):
    """The Manifest of a document {"version", "files": [a File's fields]} shipped with agentd; ValueError when two of its
    files would overwrite each other."""
    files = tuple(File(**entry) for entry in doc["files"])
    if len({f.name for f in files}) != len(files):
        raise ValueError("manifest names a file twice")
    for f in files:
        # An unpack replaces its whole directory, so nothing else may live in it.
        others = [g.name for g in files] + [g.unpack for g in files if g.unpack and g is not f]
        if f.unpack and any(f"{p}/".startswith(f"{f.unpack}/") or f"{f.unpack}/".startswith(f"{p}/") for p in others):
            raise ValueError(f"{f.name}: unpack {f.unpack!r} overlaps another file or unpack")
    return Manifest(doc["version"], files)


# The files of the helpers' kModel (ops_voice.cpp) and Model.files (SenseVoice.swift), with the same sizes and sha256.
RECOGNIZER_MANIFEST = Path(__file__).with_name("recognizer_manifest.json")


def recognizer_model(source, root):
    """SenseVoice, the helper's speech recognition model on Windows and on macOS before 26, under root. source(): the
    voice_model_source setting."""
    manifest = load_manifest(json.loads(RECOGNIZER_MANIFEST.read_bytes()))
    return BaseModel(root / manifest.version, manifest, hf_source=source, drops_old=True, old_prefix="sensevoice-")


def move_recognizer(old, new):
    """Moves the model that an earlier version downloaded under old to new, unless new has one. What is not the model stays."""
    version = json.loads(RECOGNIZER_MANIFEST.read_bytes())["version"]
    if not real_dir(old / version) or os.path.lexists(new / version):
        return
    try:
        new.mkdir(parents=True, exist_ok=True)
        replace(old / version, new / version)
        if not any(old.iterdir()):
            old.rmdir()
    except OSError as error:  # a file in use on Windows: the next start tries again
        LOG.warning("%s stays: %s", old, error)


def _remove_version(root):
    """remove_tree of a version's folder, its marker last: with a file left it reads as absent and is found again."""
    if real_dir(root):
        atomic_write_json(root / MARKER, {"files": []})
        for path in [path for path in root.iterdir() if path.name != MARKER]:
            remove_tree(path)
    remove_tree(root)


def _candidates(folder, files):
    """{f: [path, ...]} of the regular files under folder, at most IMPORT_DEPTH directory levels down and reached
    through no link, whose basename and size are f's."""
    by_name = {f.name.rsplit("/", 1)[-1]: f for f in files}
    found = {}
    for top, dirs, names in os.walk(folder):
        depth = len(Path(top).relative_to(folder).parts)
        dirs[:] = sorted(d for d in dirs if depth < IMPORT_DEPTH and real_dir(Path(top) / d))
        for name in sorted(names):
            f = by_name.get(name)
            if f is not None and transfer.size(Path(top) / name) == f.bytes:
                found.setdefault(f, []).append(Path(top) / name)
    return found


class BaseModel:
    """The base model's files under root. hf_source(): the voice_model_source setting, which picks the host of the files
    on Hugging Face; None keeps the manifest's urls. drops_old: root is one version's folder and those beside it are
    earlier versions, removed once this one is ready."""
    on_change = None  # callable(): state() may have changed, called as a download or copy starts, moves on and ends

    def __init__(self, root, manifest, opener=None, free_space=None, hf_source=None, drops_old=False, old_prefix=""):
        self.root = Path(root)
        self._drops_old = drops_old
        self._old_prefix = old_prefix
        self.manifest = manifest
        self._total = sum(f.bytes for f in manifest.files)
        self._lock = threading.Lock()
        self._replacement = None  # phase of the last job if replacing a ready base: preparing, then switching
        self._worker = transfer.Worker("voice-base-model", self.root / "downloading", opener, free_space, hf_source,
                                       self._changed)
        self._verified = self._read_marker()

    def follow(self, on_job):
        self._worker.on_job = on_job

    def state(self, *, progress=False):
        """The engine keeps using an installed base while a replacement is prepared. Only the UI needs its progress."""
        job = self._worker.job
        if job is not None and job.state != "done":
            if self._replacement is None or (job.state != "failed" and (progress or self._replacement == "switching")):
                return job
        try:
            if all(self._done(f) for f in self.manifest.files):
                return Job(self.manifest.version, self._total, "ready", self._total, reason=job.reason if job else None)
            if job is not None and job.state == "failed":
                return job
            return Job(self.manifest.version, self.missing_bytes(), "absent")
        except OSError as error:
            LOG.warning("base model unavailable: %s", error)
            return Job(self.manifest.version, self._total, "failed", reason="io")

    def missing_bytes(self):
        """The bytes of the files a download would bring."""
        return sum(f.bytes for f in self.manifest.files if not self._fetched(f))

    def retired(self):
        """RETIRED's paths under root."""
        return [found for pattern in RETIRED for found in self.root.glob(pattern)]

    def old_version_dirs(self):
        """Sibling version directories beside root that this model manages (matching old_prefix, holding MARKER or LOCK)."""
        if not self._drops_old or not real_dir(self.root.parent):
            return []
        found = []
        root_exists = self.root.exists()
        root_resolved = self.root.resolve()
        for path in sorted(self.root.parent.iterdir()):
            try:
                if not real_dir(path):
                    continue
                if self._old_prefix and not path.name.startswith(self._old_prefix):
                    continue
                if os.path.samefile(path, self.root) if root_exists else path.resolve() == root_resolved:
                    continue
                if (path / MARKER).is_file() or (path / LOCK).is_file():
                    found.append(path)
            except OSError:
                continue
        return found

    def disk_bytes(self):
        """Bytes of regular files under root and any old version directories managed beside it."""
        roots = [self.root, *(self.old_version_dirs() if self._drops_old else ())]
        total = 0
        for base in roots:
            if not real_dir(base):
                continue
            for top, dirs, names in os.walk(base):
                dirs[:] = [d for d in dirs if real_dir(Path(top) / d)]
                for name in names:
                    try:
                        total += transfer.size(Path(top) / name)
                    except OSError:
                        continue
        return total

    def clean_stale(self):
        """Removes old versions once ready, or expired partial downloads when idle and not ready. Makes no requests."""
        if self._worker.running() or self._worker.left() is not None:
            return
        if self.state().state == "ready":
            self._drop_old()
            return
        if not real_dir(self.root):
            return
        partials = []
        for path in self.root.rglob("*" + transfer.PARTIAL):
            try:
                info = path.lstat()
                if stat.S_ISREG(info.st_mode) and not transfer.linked(info):
                    partials.append((path, info.st_mtime))
            except OSError:
                continue
        if partials and time.time() - max(mtime for _, mtime in partials) > PARTIAL_EXPIRE_S:
            for path, _ in partials:
                try:
                    path.unlink(missing_ok=True)
                except OSError as error:
                    LOG.warning("%s stays: %s", path, error)

    def start(self, source=None, release=None):
        """Downloads the missing files on a background thread, or with source (a folder) copies them from the files
        found under it without any request. For a replacement, release() stops the engine just before the swap."""
        with self._lock:
            if self._worker.running():
                return False
            self._replacement = "preparing" if release is not None else None
            have = sum(transfer.on_disk(self.root, f) for f in self.manifest.files) if source is None else 0
            self._worker.start(Job(self.manifest.version, self._total, done=have), functools.partial(self._bring, source, release),
                               "" if source is None else None, self._drop_old)
        self._changed()
        return True

    def resume(self):
        """Goes on with the download an agentd that stopped left."""
        for stage in self.root.glob(STAGE + "*"):
            try:
                with os.fdopen(open_private_file(self.root / LOCK, os.O_RDWR), "rb+") as lock:
                    lock_file(lock, blocking=False)
                    if real_dir(stage) and (stage / ".copying").is_file():
                        remove_tree(stage)
            except BlockingIOError:
                break  # another process is still using it
            except OSError as error:
                LOG.warning("%s stays: %s", stage, error)
        if self._worker.left() is not None:
            self.start()
        else:
            self.clean_stale()

    def _drop_old(self):
        """Removes RETIRED's files and the versions earlier manifests left beside root, once every file in use is there."""
        if not self._drops_old or self.state().state != "ready":
            return
        for path in self.retired():
            try:
                remove_tree(path)
            except OSError as error:
                LOG.warning("%s stays: %s", path, error)
        for path in self.old_version_dirs():
            try:
                _remove_version(path)
            except OSError as error:
                LOG.warning("%s stays: %s", path, error)

    def cancel(self):
        """Stops the running download or copy, which then ends "absent", its partial kept for the next start."""
        self._worker.cancel()

    def delete(self, release=None, all_versions=False):
        """Removes root (and with all_versions any older managed sibling versions); release() stops the processes that
        hold its files, once the model reads absent. False, removing nothing, while a download or copy runs; OSError
        when a file stays."""
        with self._lock:
            if self._worker.running():
                return False
            self._verified, self._worker.job = {}, None
            (self.root / MARKER).unlink(missing_ok=True)
        if release is not None:
            release()
        with self._lock:
            if self._worker.running():  # started during release(); it checks the files again
                return False
            remove_tree(self.root)
            if all_versions and self._drops_old:
                for old in self.old_version_dirs():
                    _remove_version(old)
        return True

    def _bring(self, source, release):
        self.root.mkdir(parents=True, exist_ok=True)
        lock = open_private_file(self.root / LOCK, os.O_RDWR | os.O_CREAT)
        try:
            lock_file(lock)
            verified = self._read_marker()  # what another process finished while this one waited
            with self._lock:
                self._verified = verified
            if release is not None:
                if all(self._done(f) for f in self.manifest.files):
                    return self._replace(Path(source), release)
                self._replacement = None
                self._changed()
            missing = [f for f in self.manifest.files if not self._fetched(f)]
            lost = 0
            if source is None:
                self._worker.bring(self.root, missing, got=self._record)
            else:
                lost = self._import(Path(source), missing, self.root, self._record)
            for f in self.manifest.files:
                if self._fetched(f) and not self._done(f):
                    self._worker.update(state="verifying")
                    transfer.unpack(self.root, f, self._worker.stop)
                    self._record(f, f.unpack)
            if lost:
                raise transfer.Failed(f"import_missing:{lost}")
        finally:
            os.close(lock)

    def _replace(self, folder, release):
        # Both sets are the same manifest. Each file can be switched atomically, leaving a usable set even if Windows
        # holds a later file open. The lock, verification record and any unrelated files in the directory stay put.
        with tempfile.TemporaryDirectory(dir=self.root, prefix=STAGE) as temp:
            (Path(temp) / ".copying").touch()
            stage = Path(temp) / "files"
            stage.mkdir()
            lost = self._import(folder, self.manifest.files, stage)
            if lost:
                raise transfer.Failed(f"import_missing:{lost}")
            for f in self.manifest.files:
                if f.unpack:
                    transfer.unpack(stage, f, self._worker.stop)
            if self._worker.stop.is_set():
                raise transfer.Cancelled
            self._replacement = "switching"
            release()
            for path in stage.rglob("*"):
                if not real_dir(path):
                    name = path.relative_to(stage)
                    transfer.make_parents(self.root, name.as_posix())
                    replace(path, self.root / name)

    def _import(self, folder, missing, root, got=lambda f: None):
        """Copies missing from folder; how many it lacks."""
        found = _candidates(folder, missing)
        self._worker.need_space(root, sum(f.bytes for f in found))
        lost, done = 0, self._total - sum(f.bytes for f in missing)
        for f in missing:
            transfer.make_parents(root, f.name)
            if any(self._worker.copy(root, f, path, done) for path in found.get(f, ())):
                got(f)
                done += f.bytes
            else:
                lost += 1
        return lost

    def _record(self, f, unpacked=None):
        with self._lock:
            self._verified[f.name] = (f.bytes, f.sha256, unpacked)
            marker = [{"name": n, "bytes": b, "sha256": s, **({"unpacked": u} if u else {})}
                      for n, (b, s, u) in self._verified.items()]
        atomic_write_json(self.root / MARKER, {"files": marker})

    def _changed(self):
        if self.on_change is not None and self._replacement != "preparing":
            self.on_change()

    def _fetched(self, f):
        with self._lock:
            record = self._verified.get(f.name)
        if record and record[:2] == (f.bytes, f.sha256) and transfer.size(self.root / f.name) == f.bytes:
            return record
        return None

    def _done(self, f):
        record = self._fetched(f)
        return record is not None and (f.unpack is None or record[2] == f.unpack and real_dir(self.root / f.unpack))

    def _read_marker(self):
        try:
            files = json.loads((self.root / MARKER).read_bytes())["files"]
            return {e["name"]: (e["bytes"], e["sha256"], e.get("unpacked")) for e in files}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return {}
