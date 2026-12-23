"""Installed components under the store dir: <store>/<id>/<version>/ is a C11 component directory (component.json and
payload/), <store>/installed.json maps each installed id to its version, and an install downloads and unpacks under
<store>/.staging/<id>-<version>/ before it is renamed into place."""
from contextlib import contextmanager
from dataclasses import dataclass, field
import json
import logging
import os
from pathlib import Path
import shutil
import tempfile
import threading
import time

from components.index import ID, PLATFORMS
from fsutil import atomic_write_json
from infra.platform import lock_file, open_private_file, sync_directory
from voice.base_model import BaseModel, load_manifest

LOG = logging.getLogger(__name__)
INSTALLED = "installed.json"
LOCK = ".lock"  # held around each read-modify-write of installed.json and each move into the store
STAGING = ".staging"
ASIDE = ".replaced-"  # prefix of a copy set aside under the lock, deleted after it
ARCHIVE = "component.tar.gz"
UNPACKED = "component"
POLL_S = 0.1  # how often a job reads its download's state


@dataclass
class Job:
    id: str
    version: str
    state: str = "downloading"  # "downloading" | "verifying" | "installing" | "done" | "failed"
    fraction: float | None = 0.0  # downloading: the archive's share on disk
    # failed: "disk_space" | "download" | "sha256" | "archive" | "manifest:<field>" | "tree" | "io" | "error:<type>"
    reason: str | None = None
    thread: threading.Thread | None = field(default=None, repr=False)
    cancelled: bool = False  # a cancel or a remove of its id came meanwhile: it installs nothing and is no longer listed

    def wire(self):
        return {"id": self.id, "version": self.version, "op": "install", "state": self.state,
                "fraction": self.fraction, "reason": self.reason}


def _download_reason(reason):
    """A job reason for a BaseModel failure reason."""
    kind = reason.partition(":")[0]
    return {"sha256": "sha256", "download": "download", "unpack": "archive", "disk_space": "disk_space"}.get(kind, reason)


def _remove(path):
    """Removes the directory or file at path; a link is removed itself. What another process holds open stays."""
    if path.is_symlink() or path.is_file():
        path.unlink(missing_ok=True)
    else:
        shutil.rmtree(path, ignore_errors=True)


class Store:
    """root: the store dir; opener and free_space go to the BaseModel downloader."""

    def __init__(self, root, opener=None, free_space=None):
        self.root = Path(root)
        self._opener = opener
        self._free_space = free_space
        self._lock = threading.Lock()
        self._jobs = {}  # id -> its last Job, listed until the next install of that id, or until a remove of that id cancels it

    @contextmanager
    def _locked(self):
        self.root.mkdir(parents=True, exist_ok=True)
        fd = open_private_file(self.root / LOCK, os.O_RDWR | os.O_CREAT)
        try:
            lock_file(fd)
            yield
        finally:
            os.close(fd)

    def _read(self):
        try:
            return json.loads((self.root / INSTALLED).read_bytes())
        except FileNotFoundError:
            return {}

    def _write(self, installed):
        atomic_write_json(self.root / INSTALLED, installed)
        sync_directory(self.root)

    def clean(self):
        """At startup: removes the staging dir, the store's set-aside copies and every component directory
        installed.json does not name; nothing in a directory without installed.json, which may not be a store."""
        if not (self.root / INSTALLED).is_file():
            return
        with self._locked():
            installed = self._read()
            for child in self.root.iterdir():
                if not child.is_dir() or child.is_symlink():
                    continue
                if child.name not in installed:
                    if child.name != STAGING and not child.name.startswith(ASIDE) and not ID.fullmatch(child.name):
                        continue
                    LOG.info("components: removing leftover %s", child)
                    _remove(child)
                    continue
                for version in child.iterdir():
                    if version.name != installed[child.name]:
                        LOG.info("components: removing leftover %s", version)
                        _remove(version)

    def installed(self):
        """[{id, version, bytes, files, platform, broken}] of installed.json; broken: None, or why the directory does
        not hold that component ("missing", "manifest", "manifest:<field>"), in which case the other fields are None."""
        out = []
        for id, version in sorted(self._read().items()):
            item = {"id": id, "version": version, "bytes": None, "files": None, "platform": None, "broken": None}
            directory = self.root / id / version
            try:
                doc = json.loads((directory / "component.json").read_bytes())
            except FileNotFoundError:
                item["broken"] = "missing"
            except (OSError, ValueError):
                item["broken"] = "manifest"
            else:
                problem = _manifest_problem(doc)
                if problem is not None:
                    item["broken"] = problem
                else:
                    item.update(bytes=doc["bytes"], files=doc["files"], platform=doc["platform"])
            out.append(item)
        return out

    def payload(self, id):
        """The payload directory of the installed component id, None when there is none."""
        version = self._read().get(id)
        path = self.root / id / version / "payload" if version is not None else None
        return path if path is not None and path.is_dir() else None

    def versions(self):
        """{id: version} of installed.json."""
        return dict(self._read())

    def jobs(self):
        with self._lock:
            return [job.wire() for job in self._jobs.values() if not job.cancelled]

    def install(self, entry):
        """Starts installing an index entry on a thread; False while an install of its id runs."""
        with self._lock:
            running = self._jobs.get(entry["id"])
            if running is not None and running.thread.is_alive():
                return False
            job = Job(entry["id"], entry["version"])
            job.thread = threading.Thread(target=self._run, args=(job, entry), name=f"component-{entry['id']}",
                                          daemon=True)
            self._jobs[entry["id"]] = job
            job.thread.start()
        return True

    def cancel(self, id):
        """Stops a running install of id: its download stops at the next block (a check or unpack under way finishes
        first), its staging is deleted and it installs nothing unless it had already moved into place; it is no longer
        listed, and a new install of id is busy until it has stopped. False when none runs."""
        with self._lock:
            job = self._jobs.get(id)
            if job is None or job.cancelled or not job.thread.is_alive():
                return False
            job.cancelled = True
        return True

    def remove(self, id, release=None):
        """Cancels a running install of id, drops id from installed.json and sets its directory aside, then deletes
        that; False when it is not installed. release(): called once installed.json no longer names id and before its
        directory moves, for the processes that hold its files to stop."""
        with self._locked():
            installed = self._read()
            if id not in installed:
                return False
            del installed[id]
            self._write(installed)
            with self._lock:
                job = self._jobs.get(id)
                if job is not None and job.thread.is_alive():
                    job.cancelled = True
            if release is not None:
                release()
            left = Path(tempfile.mkdtemp(prefix=ASIDE, dir=self.root))
            try:
                (self.root / id).rename(left / id)
            except OSError:  # gone, or a file in it held open where that blocks a rename: deleted in place
                _remove(self.root / id)
        # What a running process still holds open stays until clean() at the next start.
        _remove(left)
        return True

    def _set(self, job, state, fraction=None, reason=None):
        with self._lock:
            job.state, job.fraction, job.reason = state, fraction, reason

    def _run(self, job, entry):
        staging = self.root / STAGING / f"{entry['id']}-{entry['version']}"
        try:
            _remove(staging)
            staging.mkdir(parents=True)
            reason = self._download(job, entry, staging) or self._place(job, entry, staging / UNPACKED)
        except OSError:
            reason = "io"
        except Exception as error:
            reason = f"error:{type(error).__name__}"
            LOG.exception("components: install of %s failed", entry["id"])
        finally:
            _remove(staging)
        with self._lock:
            if job.cancelled:
                if self._jobs.get(job.id) is job:
                    del self._jobs[job.id]
                return
        if reason is None:
            self._set(job, "done", fraction=1.0)
        else:
            self._set(job, "failed", reason=reason)

    def _download(self, job, entry, staging):
        """Downloads and unpacks entry's archive into staging/component; None, or why it failed."""
        manifest = load_manifest({"version": entry["version"], "files": [
            {"name": ARCHIVE, "url": entry["url"], "sha256": entry["sha256"], "bytes": entry["bytes"],
             "unpack": UNPACKED}]})
        free = self._free_space or (lambda path: shutil.disk_usage(path).free)
        model = BaseModel(staging, manifest, opener=self._opener, free_space=lambda path: free(path) - entry["installed_bytes"])
        model.start()
        while (state := model.state()).name in ("downloading", "verifying"):
            if job.cancelled:
                model.cancel()
            self._set(job, state.name, fraction=state.fraction)
            time.sleep(POLL_S)
        if job.cancelled:
            return "cancelled"
        return _download_reason(state.reason) if state.name == "failed" else None

    def _place(self, job, entry, unpacked):
        """Checks the unpacked component is one and moves it to <store>/<id>/<version>; None, or why not."""
        self._set(job, "verifying")
        try:
            json.loads((unpacked / "component.json").read_bytes())
        except FileNotFoundError:
            return "manifest:missing"
        except ValueError:
            return "manifest:json"
        if not (unpacked / "payload").is_dir():
            return "tree"
        self._set(job, "installing")
        id, version = entry["id"], entry["version"]
        destination = self.root / id / version
        left = None
        with self._locked():
            if job.cancelled:  # read under the lock remove() sets it in
                return "cancelled"
            destination.parent.mkdir(exist_ok=True)
            if destination.exists():  # installed.json may name it: replaced only once the new copy is in place
                left = Path(tempfile.mkdtemp(prefix=ASIDE, dir=self.root))
                destination.rename(left / "component")
                try:
                    unpacked.rename(destination)
                except OSError:
                    (left / "component").rename(destination)
                    raise
            else:
                unpacked.rename(destination)
            installed = self._read()
            installed[id] = version
            self._write(installed)
        if left is not None:
            _remove(left)
        for other in destination.parent.iterdir():
            if other.name != version:
                _remove(other)
        return None


def _manifest_problem(doc):
    """None when doc is a component.json whose platform, files and bytes installed() can list, else "manifest" or
    "manifest:<field>"."""
    if not isinstance(doc, dict):
        return "manifest"
    if doc.get("platform") not in PLATFORMS:
        return "manifest:platform"
    for key in ("files", "bytes"):
        if type(doc.get(key)) is not int or doc[key] < 0:
            return f"manifest:{key}"
    return None
