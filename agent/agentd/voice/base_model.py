"""The TTS base model all characters share: the files of a manifest, downloaded (or copied from a folder the user
picked) only by start(), checked by sha256, kept under <support dir>/voice-base/<manifest version>/ and, for a tar.gz
with "unpack", extracted beside it."""
from dataclasses import dataclass
import functools
import json
import logging
import os
from pathlib import Path
import threading

from fsutil import atomic_write_json
from infra import paths
from infra.platform import lock_file, open_private_file
from voice import transfer
from voice.transfer import File, Job, real_dir, remove_tree

LOG = logging.getLogger(__name__)

# {"files": [{"name", "bytes", "sha256", "unpacked"?}, ...]} of the files whose sha256 was checked; "unpacked" names
# the directory the file's archive was extracted to.
MARKER = ".verified.json"
LOCK = ".lock"  # held for a whole download: agentd processes of one user share the root
RETIRED = ("gsv-v5dev-*", "voices/v5dev")  # under root: a second GPT-SoVITS model of about 800 MB, no longer offered
IMPORT_DEPTH = 4  # directory levels below an import's folder that it searches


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


def root_for(support_dir, manifest):
    return Path(support_dir) / "voice-base" / manifest.version


# The files of the Windows helper's kModel (ops_voice.cpp), with the same sizes and sha256.
RECOGNIZER_MANIFEST = Path(__file__).with_name("recognizer_manifest.json")


def recognizer_model(source, root=None):
    """The Windows helper's speech recognition model, under root or where the helper looks. source(): the
    voice_model_source setting."""
    manifest = load_manifest(json.loads(RECOGNIZER_MANIFEST.read_bytes()))
    return BaseModel((root or paths.recognizer_models_dir()) / manifest.version, manifest, hf_source=source)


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

    def __init__(self, root, manifest, opener=None, free_space=None, hf_source=None, drops_old=False):
        self.root = Path(root)
        self._drops_old = drops_old
        self.manifest = manifest
        self._total = sum(f.bytes for f in manifest.files)
        self._lock = threading.Lock()
        self._worker = transfer.Worker("voice-base-model", self.root / "downloading", opener, free_space, hf_source,
                                       self._changed)
        self._verified = self._read_marker()

    def state(self):
        """The running or failed Job, else one that is "ready" or "absent" and counts what a download would bring."""
        job = self._worker.job
        if job is not None and job.state != "done":
            return job
        if all(self._done(f) for f in self.manifest.files):
            return Job(self.manifest.version, self._total, "ready", self._total)
        return Job(self.manifest.version, self.missing_bytes(), "absent")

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
            self._worker.start(Job(self.manifest.version, self._total), functools.partial(self._bring, source),
                               "" if source is None else None, self._drop_old)
        self._changed()

    def resume(self):
        """Goes on with the download an agentd that stopped left."""
        if self._worker.left() is not None:
            self.start()
        else:
            self._drop_old()

    def _drop_old(self):
        """Removes RETIRED's files and the versions earlier manifests left beside root, once every file in use is there."""
        if not self._drops_old or self.state().state != "ready":
            return
        for path in self.retired() + [marker.parent for marker in self.root.parent.glob(f"*/{MARKER}")]:
            try:
                if path.parent != self.root.parent:
                    remove_tree(path)
                elif not os.path.samefile(path, self.root):
                    _remove_version(path)
            except OSError as error:
                LOG.warning("%s stays: %s", path, error)

    def cancel(self):
        """Stops the running download or copy, which then ends "absent", its partial kept for the next start."""
        self._worker.cancel()

    def delete(self, release=None):
        """Removes root; release() stops the processes that hold its files, once the model reads absent. False, removing
        nothing, while a download or copy runs; OSError when a file stays."""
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
        return True

    def _bring(self, source):
        self.root.mkdir(parents=True, exist_ok=True)
        lock = open_private_file(self.root / LOCK, os.O_RDWR | os.O_CREAT)
        try:
            lock_file(lock)
            verified = self._read_marker()  # what another process finished while this one waited
            with self._lock:
                self._verified = verified
            missing = [f for f in self.manifest.files if not self._fetched(f)]
            lost = 0
            if source is None:
                self._worker.bring(self.root, missing, got=self._record)
            else:
                lost = self._import(Path(source), missing)
            for f in self.manifest.files:
                if self._fetched(f) and not self._done(f):
                    self._worker.update(state="verifying")
                    transfer.unpack(self.root, f)
                    self._record(f, f.unpack)
            if lost:
                raise transfer.Failed(f"import_missing:{lost}")
        finally:
            os.close(lock)

    def _import(self, folder, missing):
        """Copies missing from folder; how many it lacks."""
        found = _candidates(folder, missing)
        self._worker.need_space(self.root, sum(f.bytes for f in found))
        lost, done = 0, self._total - sum(f.bytes for f in missing)
        for f in missing:
            transfer.make_parents(self.root, f.name)
            if any(self._worker.copy(self.root, f, path, done) for path in found.get(f, ())):
                self._record(f)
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
        return f.unpack is None or unpacked == f.unpack and real_dir(self.root / f.unpack)

    def _read_marker(self):
        try:
            files = json.loads((self.root / MARKER).read_bytes())["files"]
            return {e["name"]: (e["bytes"], e["sha256"], e.get("unpacked")) for e in files}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return {}
