"""<store>/<id>/<version>/ is a component directory, <store>/installed.json maps each id to its version."""
from contextlib import contextmanager, suppress
import json
import logging
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time

from components.index import ID, PLATFORMS, VERSION
from fsutil import atomic_write_json
from infra.platform import (child_environment, lock_file, long_path, make_private_dir, new_group_options, open_private_file,
                            plain_path, release_group, signal_group, sync_directory, track_group)
from infra.set_aside import load_json
from voice.transfer import Cancelled, Failed, File, Job, Worker, make_parents, unpack

LOG = logging.getLogger(__name__)
INSTALLED = "installed.json"
LOCK = ".lock"  # held around each read-modify-write of installed.json and each move into the store
STAGING = ".staging"  # <id>/<sha256 start of its first file>/: an install's download, which the next one of the same goes on with
SHA_START = 12  # hex digits: Windows paths under it can near their limit
STAGED_S = 7 * 86400  # one that nothing went on with for so long is dropped
UNFINISHED = {"disk_space", "download", "io", "setup"}  # what a later try of the same archive can get past
ASIDE = ".replaced-"
ARCHIVE = "component.tar.gz"
UNPACKED = "component"
# payload/setup/ of a package with a setup.py: what that makes the rest of the payload of, before the component is placed without it.
SETUP = "setup"
SETUP_POLL_S = 0.2


def _remove(path):
    """A link is removed itself; what another process holds open stays."""
    if path.is_symlink() or path.is_file():
        path.unlink(missing_ok=True)
    else:
        shutil.rmtree(path, ignore_errors=True)


class Store:
    def __init__(self, root, opener=None, free_space=None, on_end=lambda id, changed: None, hf_source=None):
        """on_end: an install or a removal of id ended; changed: installed.json is another one. hf_source: as Worker's."""
        self.root = Path(root)
        self._on_end = on_end
        self._opener = opener
        self._free_space = free_space
        self._hf_source = hf_source
        self._lock = threading.Lock()
        self._jobs = {}  # id -> the (version, Worker) of its last install, listed unless it was cancelled

    @contextmanager
    def _locked(self):
        self.root.mkdir(parents=True, exist_ok=True)
        fd = open_private_file(self.root / LOCK, os.O_RDWR | os.O_CREAT)
        try:
            lock_file(fd)
            yield
        finally:
            os.close(fd)

    def _listed(self):
        """({id: version}, the ids of its damaged entries), a damaged file set aside as an empty one; OSError while it cannot be read."""
        saved, held = load_json(self.root / INSTALLED, LOG)
        if held:
            raise OSError(f"{INSTALLED} could not be read")
        installed = {id: version for id, version in (saved or {}).items()
                     if isinstance(version, str) and ID.fullmatch(id) and VERSION.fullmatch(version)}
        return installed, (saved or {}).keys() - installed.keys()

    def _read(self):
        return self._listed()[0]

    def _write(self, installed):
        atomic_write_json(self.root / INSTALLED, installed)
        sync_directory(self.root)

    def clean(self):
        """At startup; but for old downloads nothing in a directory without installed.json, which may not be a store."""
        for left in (self.root / STAGING).glob("*"):
            written = [path.lstat().st_mtime for path in left.glob("[0-9a-f]" * SHA_START + "/*")]
            if time.time() - max(written, default=0) > STAGED_S:
                _remove(left)
        if not (self.root / INSTALLED).is_file():
            return
        with self._locked():
            installed, damaged = self._listed()
            if damaged:
                LOG.warning("%s has damaged entries: %s", INSTALLED, ", ".join(sorted(damaged)))
            if damaged or not (self.root / INSTALLED).is_file():  # set aside as damaged: what it named is no leftover
                return
            for child in self.root.iterdir():
                if not child.is_dir() or child.is_symlink():
                    continue
                if child.name not in installed:
                    if not child.name.startswith(ASIDE) and not ID.fullmatch(child.name):
                        continue
                    LOG.info("components: removing leftover %s", child)
                    _remove(child)
                    continue
                for version in child.iterdir():
                    if version.name != installed[child.name]:
                        LOG.info("components: removing leftover %s", version)
                        _remove(version)

    def installed(self):
        """broken: None, or why the directory does not hold that component; the other fields are then None."""
        out = []
        for id, version in sorted(self._read().items()):
            item = {"id": id, "version": version, "bytes": None, "platform": None, "broken": None}
            directory = self.root / id / version
            out.append(item)
            try:
                if not (directory / "payload").is_dir():
                    item["broken"] = "missing"
                    continue
                doc = json.loads((directory / "component.json").read_bytes())
            except (OSError, ValueError):
                doc = None
            if not isinstance(doc, dict):
                item["broken"] = "manifest"
            elif doc.get("platform") not in PLATFORMS:
                item["broken"] = "manifest:platform"
            elif type(doc.get("bytes")) is not int or doc["bytes"] < 0:
                item["broken"] = "manifest:bytes"
            else:
                item.update(bytes=doc["bytes"], platform=doc["platform"])
        return out

    def payload(self, id, oldest="0"):
        """The payload directory of the installed component id, None when there is none or only a version before oldest."""
        version = self._read().get(id)
        numbers = lambda v: [int(n) for n in v.split(".")]  # noqa: E731
        path = self.root / id / version / "payload" if version is not None and numbers(version) >= numbers(oldest) else None
        return path if path is not None and path.is_dir() else None

    def jobs(self):
        with self._lock:
            jobs = [(version, worker.job) for version, worker in self._jobs.values() if not worker.stop.is_set()]
        return [{"id": job.id, "version": version, "state": job.state, "fraction": job.fraction,
                 "bytes": job.total, "reason": job.reason} for version, job in jobs if job is not None]

    def install(self, entry, release=None):
        """False while an install of its id runs. entry: of the index, or without url one of files alone. release(): as remove's, once installed.json names the new version."""
        id = entry["id"]
        with self._lock:
            if id in self._jobs and self._jobs[id][1].running():
                return False
            worker = Worker(f"component-{id}", opener=self._opener, free_space=self._free_space, hf_source=self._hf_source)
            self._jobs[id] = entry["version"], worker
            first = entry if "url" in entry else entry["files"][0]
            staging = Path(long_path(self.root / STAGING / id / first["sha256"][:SHA_START]))
            worker.start(Job(id, entry["bytes"]), lambda: self._install(worker, entry, staging, release),
                         end=lambda: self._end(id, worker, staging))
        return True

    def cancel(self, id):
        """False when none runs. It installs nothing unless it had already moved into place, and what it brought goes."""
        with self._lock:
            worker = self._jobs[id][1] if id in self._jobs else None
            running = worker is not None and worker.running()
            if running and worker.stop.is_set():
                return False
            if not running or worker.job.state in ("done", "failed"):
                if ID.fullmatch(id):
                    _remove(self.root / STAGING / id)
                return False
            worker.cancel()
        return True

    def remove(self, id, release=None):
        """release(): stops the processes that hold its files, once installed.json no longer names id."""
        with self._locked():
            installed = self._read()
            if id not in installed:
                return False
            del installed[id]
            self._write(installed)
            self.cancel(id)
            if release is not None:
                release()
            left = Path(tempfile.mkdtemp(prefix=ASIDE, dir=self.root))
            try:
                (self.root / id).rename(left / id)
            except OSError:
                _remove(self.root / id)
        _remove(left)
        self._on_end(id, True)
        return True

    def _install(self, worker, entry, staging, release):
        staging.mkdir(parents=True, exist_ok=True)
        for other in staging.parent.iterdir():
            if other != staging:
                _remove(other)
        for made in staging.iterdir():  # what a stopped try unpacked would count against the space for the next copy
            if made.is_dir():
                _remove(made)
        archives = [File(ARCHIVE, entry["url"], entry["sha256"], entry.get("archive_bytes", entry["bytes"]), UNPACKED)] if "url" in entry else []
        # Under short names of their own, linked to their places once the archive is unpacked.
        files = {f["name"]: File(f"{at}-{f['sha256'][:SHA_START]}", f["url"], f["sha256"], f["bytes"])
                 for at, f in enumerate(entry.get("files", ()))}
        kept = sum(f.bytes for name, f in files.items() if not name.startswith(SETUP + "/"))
        worker.bring(staging, [*archives, *files.values()], room=entry["installed_bytes"] - kept)
        payload = staging / UNPACKED / "payload"
        for archive in archives:
            unpack(staging, archive, worker.stop)
        if not archives:
            payload.mkdir(parents=True)
            atomic_write_json(payload.with_name("component.json"), {key: entry[key] for key in ("id", "version", "platform", "bytes")})
        for name, f in files.items():
            make_parents(payload, name)
            os.link(staging / f.name, payload / name)  # it stays for the next try until this one is done
        self._place(worker, entry, staging / UNPACKED, release)

    def _end(self, id, worker, staging):
        with self._lock:
            job = worker.job
            if worker.stop.is_set() or job is None or job.reason not in UNFINISHED:
                _remove(staging)
                with suppress(OSError):  # another process's download of another version lies there
                    staging.parent.rmdir()
        self._on_end(id, job is not None and job.state == "done")

    def _setup(self, worker, payload, python):
        """Runs the package's setup.py with its own Python and nothing of the user's; what it prints goes to the log."""
        tmp = payload.parent.with_name("tmp")
        make_private_dir(tmp)
        argv = [plain_path(payload / python), "-I", "-B", "-X", "utf8", plain_path(payload / SETUP / "setup.py")]
        with subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8",
                              errors="replace", env=child_environment(tmp), **new_group_options()) as proc:
            out = None
            try:
                track_group(proc)
                while out is None:
                    try:
                        out, _ = proc.communicate(timeout=SETUP_POLL_S)
                    except subprocess.TimeoutExpired:
                        if worker.stop.is_set():
                            raise Cancelled from None
            except BaseException:
                with suppress(OSError):
                    signal_group(proc, force=True)
                proc.kill()
                for _ in range(20):  # Windows lets go of an ended program's files a moment later
                    _remove(payload)
                    if not payload.exists():
                        break
                    time.sleep(0.1)
                raise
            finally:
                release_group(proc)
        LOG.log(logging.WARNING if proc.returncode else logging.INFO, "components: setup exit=%s\n%s", proc.returncode, out)
        if proc.returncode:
            raise Failed("setup")
        _remove(payload / SETUP)

    def _place(self, worker, entry, unpacked, release):
        try:
            doc = json.loads((unpacked / "component.json").read_bytes())
        except FileNotFoundError:
            raise Failed("manifest:missing") from None
        except ValueError:
            raise Failed("manifest:json") from None
        if not (unpacked / "payload").is_dir():
            raise Failed("tree")
        worker.update(state="installing")
        if (unpacked / "payload" / SETUP / "setup.py").is_file():
            self._setup(worker, unpacked / "payload", doc["entrypoints"]["python"])
        id, version = entry["id"], entry["version"]
        destination = self.root / id / version
        left = None
        with self._locked():
            if worker.stop.is_set():  # read under the lock remove() sets it in
                raise Cancelled
            destination.parent.mkdir(exist_ok=True)
            if destination.exists():  # installed.json may name it: replaced only once the new copy is in place
                left = Path(tempfile.mkdtemp(prefix=ASIDE, dir=self.root))
                destination.rename(left / "component")
            try:
                unpacked.rename(destination)
            except OSError:
                if left is not None:
                    (left / "component").rename(destination)
                raise
            installed = self._read()
            installed[id] = version
            self._write(installed)
            if release is not None:
                release()
            for other in destination.parent.iterdir():
                if other.name != version:
                    _remove(other)
        if left is not None:
            _remove(left)
