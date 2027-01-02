"""The Breeze speech models on this machine: the GGUF files breeze_models.json names, downloaded when a route asks, and
.gguf files the user imports. Each one is <support dir>/voice-models/breeze/<id>/model.gguf; models.json beside them
names each one and the current one."""
import json
import logging
import os
from pathlib import Path
import re
import secrets
import threading
import time

from fsutil import atomic_write_json
from infra.platform import MODEL_MEMORY, clone_file
from infra.set_aside import load_json
from voice import transfer
from voice.transfer import Cancelled, File, Job

LOG = logging.getLogger(__name__)
CATALOG = Path(__file__).with_name("breeze_models.json")
INDEX = "models.json"
MODEL_FILE = "model.gguf"
UPDATE_DIR = ".update"
PARTIAL_EXPIRE_S = 7 * 86400
GIB = 1 << 30
_ID = re.compile(r"[a-z0-9_-]{1,64}")


class Busy(Exception):
    """A download or import runs already."""


def _entry(doc):
    """models.json's record of one model with only the keys it uses; ValueError when one is missing or of a wrong type."""
    entry = {key: doc[key] for key in ("id", "name", "source", "bytes", "precision")}
    if "sha256" in doc:
        entry["sha256"] = doc["sha256"]
        if entry["sha256"] is not None and not isinstance(entry["sha256"], str):
            raise ValueError(f"bad model entry {entry['id']!r}")
    if not (isinstance(entry["id"], str) and _ID.fullmatch(entry["id"]) and isinstance(entry["name"], str)
            and isinstance(entry["source"], str) and type(entry["bytes"]) is int
            and (entry["precision"] is None or isinstance(entry["precision"], str))):
        raise ValueError(f"bad model entry {entry['id']!r}")
    return entry


def _index(doc):
    try:
        models = {entry["id"]: entry for entry in map(_entry, doc["models"])}
        return {"current": doc.get("current") if doc.get("current") in models else None, "models": models}
    except (ValueError, KeyError, TypeError, AttributeError):
        return None


def _read_index(path, *, writing=False):
    """{"current": id or None, "models": {id: entry}} of models.json; no models when it is missing or bad.
    writing: PermissionError when it is there but cannot be read, so that nothing is written over it."""
    doc, unreadable = load_json(path, LOG, _index)
    if unreadable and writing:
        raise PermissionError("models.json unreadable")
    return _index(doc) or {"current": None, "models": {}}


class BreezeModels:
    """source(): the voice_model_source setting. on_current(path): called with the current model's file each time it
    changes, None once there is none. catalog: breeze_models.json's document. opener: a urllib
    opener, None for one built at each request."""

    def __init__(self, support_dir, source, on_current=lambda path: None, catalog=None, opener=None):
        self.root = Path(support_dir) / "voice-models" / "breeze"
        self.catalog = catalog or json.loads(CATALOG.read_bytes())
        self._entries = {entry["id"]: entry for entry in self.catalog["models"]}
        self._on_current = on_current
        self._lock = threading.Lock()  # models.json, and a job's start and cancel
        # Held from a change of models.json through its on_current call and a delete's removal, so the callbacks run
        # in the order of the writes and no file goes while a server the callback stops still has it open.
        self._changes = threading.Lock()
        self._worker = transfer.Worker("breeze-model", self.root / "downloading", opener, hf_source=source)

    def follow(self, on_job):
        self._worker.on_job = on_job

    def _outdated(self, entry, installed_entry):
        if installed_entry.get("sha256"):
            return installed_entry["sha256"] != entry["sha256"]
        return installed_entry["source"].rpartition("@")[2] != self.catalog["commit"]

    def _partial_bytes(self, model_id):
        return (transfer.size(self.root / model_id / (MODEL_FILE + transfer.PARTIAL))
                + transfer.size(self.root / model_id / UPDATE_DIR / (MODEL_FILE + transfer.PARTIAL)))

    def state(self):
        """The catalog's models, then the other installed ones; the running or failed job; the current model's id."""
        with self._lock:
            index, job = _read_index(self.root / INDEX), self._worker.job
        installed, current = index["models"], index["current"]
        margin = self.catalog["import_margin_gib"][MODEL_MEMORY]
        models = [{"id": e["id"], "name": e["name"], "precision": e["id"], "bytes": e["bytes"],
                   "estimate_gib": e["estimate"][MODEL_MEMORY], "default": e.get("default", False),
                   "installed": e["id"] in installed, "current": e["id"] == current,
                   "source": installed[e["id"]]["source"] if e["id"] in installed else None,
                   "update_available": e["id"] in installed and self._outdated(e, installed[e["id"]]),
                   "partial_bytes": self._partial_bytes(e["id"])}
                  for e in self.catalog["models"]]
        models += [{**m, "estimate_gib": m["bytes"] / GIB + margin, "default": False, "installed": True,
                    "current": m["id"] == current, "update_available": False, "partial_bytes": 0}
                   for m in installed.values() if m["id"] not in self._entries]
        return {"models": models, "job": job.wire() if job is not None and job.state != "done" else None,
                "current": current}

    def download(self, model_id):
        """Downloads a catalog model (or an update to an installed one) on a background thread; nothing when it is
        installed and up to date. KeyError for an id the catalog lacks, Busy while a job runs."""
        entry = self._entries[model_id]
        with self._lock:
            if self._worker.running():
                raise Busy
            installed = _read_index(self.root / INDEX)["models"]
            if model_id in installed and not self._outdated(entry, installed[model_id]):
                self._worker.forget()  # an agentd that stopped as it came
                return
            updating = model_id in installed
            dest = (self.root / model_id / UPDATE_DIR) if updating else (self.root / model_id)
            have = transfer.on_disk(dest, self._file(entry))
            self._worker.start(Job(model_id, entry["bytes"], done=have),
                               lambda: self._download(entry, updating=updating), resume=model_id)

    def resume(self):
        """Goes on with the download an agentd that stopped left, removes the import it left, and clears expired partials."""
        for partial in list(self.root.glob(f"imported-*/{MODEL_FILE}{transfer.PARTIAL}")):
            try:
                transfer.remove_tree(partial.parent)
            except OSError as error:
                LOG.warning("the import that did not end stays in %s: %s", partial.parent, error)
        left = self._worker.left()
        installed = _read_index(self.root / INDEX)["models"]
        now = time.time()
        for entry in self.catalog["models"]:
            mid = entry["id"]
            if mid == left:
                continue
            if mid not in installed:
                partial = self.root / mid / (MODEL_FILE + transfer.PARTIAL)
                try:
                    if os.path.lexists(partial) and now - partial.lstat().st_mtime > PARTIAL_EXPIRE_S:
                        transfer.remove_tree(self.root / mid)
                except OSError as error:
                    LOG.warning("stale partial stays in %s: %s", self.root / mid, error)
            update_dir = self.root / mid / UPDATE_DIR
            if transfer.real_dir(update_dir):
                partial = update_dir / (MODEL_FILE + transfer.PARTIAL)
                try:
                    mtime = (partial if os.path.lexists(partial) else update_dir).lstat().st_mtime
                    if now - mtime > PARTIAL_EXPIRE_S:
                        transfer.remove_tree(update_dir)
                except OSError as error:
                    LOG.warning("stale update stays in %s: %s", update_dir, error)
        if left in self._entries:
            self.download(left)

    def cancel(self):
        """Stops the running download, its partial kept for the next one to resume, or import, its partial removed."""
        with self._lock:
            self._worker.cancel()

    def import_file(self, path):
        """Copies the .gguf file at path into the library on a background thread; the started Job, its id the new
        model's. ValueError when path is no .gguf file or its content is not GGUF, Busy while a job runs."""
        path = Path(path)
        if path.suffix.lower() != ".gguf" or not path.is_file():
            raise ValueError(f"{path.name} is not a .gguf file")
        with open(path, "rb") as stream:
            if stream.read(4) != b"GGUF":
                raise ValueError(f"{path.name} is not a GGUF file")
        job = Job(f"imported-{secrets.token_hex(4)}", path.stat().st_size, "importing")
        with self._lock:
            if self._worker.running():
                raise Busy
            self._worker.start(job, lambda: self._import(job, path))
        return job

    def activate(self, model_id):
        """Makes an installed model current; KeyError when it is not installed or its file is missing."""
        with self._changes:
            with self._lock:
                index = _read_index(self.root / INDEX, writing=True)
                if model_id not in index["models"] or not (self.root / model_id / MODEL_FILE).is_file():
                    raise KeyError(model_id)
                index["current"] = model_id
                self._write(index)
            self._on_current(self.root / model_id / MODEL_FILE)

    def delete(self, model_id):
        """Removes an installed model's folder (or a catalog model's leftover partial), once on_current(None) stopped the
        server that held its file, then its entry. KeyError when it is not installed and has no leftover; Busy while that
        model downloads; OSError, its entry kept, when a file stays."""
        with self._changes:
            with self._lock:
                if self._worker.running() and self._worker.job is not None and self._worker.job.id == model_id:
                    raise Busy
                index = _read_index(self.root / INDEX, writing=True)
                if model_id not in index["models"]:
                    if model_id in self._entries and os.path.lexists(self.root / model_id):
                        leftover, was_current = True, False
                    else:
                        raise KeyError(model_id)
                else:
                    leftover = False
                    was_current = index["current"] == model_id
                    if was_current:
                        index["current"] = None
                        self._write(index)
            if leftover:
                transfer.remove_tree(self.root / model_id)
                return
            if was_current:
                self._on_current(None)
            if os.path.lexists(self.root / model_id):  # a folder removed by hand leaves nothing to remove
                transfer.remove_tree(self.root / model_id)
            with self._lock:
                index = _read_index(self.root / INDEX, writing=True)
                del index["models"][model_id]
                self._write(index)

    def _file(self, entry):
        return File(MODEL_FILE, f"{transfer.HF_HOSTS['huggingface']}/{self.catalog['repo']}/resolve/{self.catalog['commit']}/{entry['file']}",
                    entry["sha256"], entry["bytes"])

    def _download(self, entry, updating=False):
        if not updating:
            folder = self.root / entry["id"]
            folder.mkdir(parents=True, exist_ok=True)
            self._worker.bring(folder, [self._file(entry)])
            self._install({"id": entry["id"], "name": entry["name"], "source": f"{self._worker.job.source}@{self.catalog['commit']}",
                           "bytes": entry["bytes"], "precision": entry["id"], "sha256": entry["sha256"]})
            return
        stage = self.root / entry["id"] / UPDATE_DIR
        stage.mkdir(parents=True, exist_ok=True)
        self._worker.bring(stage, [self._file(entry)])
        updated = {"id": entry["id"], "name": entry["name"], "source": f"{self._worker.job.source}@{self.catalog['commit']}",
                   "bytes": entry["bytes"], "precision": entry["id"], "sha256": entry["sha256"]}
        with self._changes:
            with self._lock:
                if self._worker.stop.is_set():
                    raise Cancelled
                index = _read_index(self.root / INDEX, writing=True)
                was_current = index["current"] == entry["id"]
            if was_current:
                self._on_current(None)
            try:
                os.replace(stage / MODEL_FILE, self.root / entry["id"] / MODEL_FILE)
                transfer.remove_tree(stage)
                with self._lock:
                    index = _read_index(self.root / INDEX, writing=True)
                    index["models"][entry["id"]] = updated
                    self._write(index)
            finally:
                if was_current:
                    self._on_current(self.root / entry["id"] / MODEL_FILE)

    def _import(self, job, path):
        """Its folder goes when the copy does not end."""
        self.root.mkdir(parents=True, exist_ok=True)
        self._worker.need_space(self.root, job.total)
        folder = self.root / job.id
        folder.mkdir()
        partial = folder / (MODEL_FILE + transfer.PARTIAL)
        try:
            if clone_file(path, partial):
                self._worker.update(done=job.total)
            else:
                with open(path, "rb") as stream, open(partial, "xb") as out:
                    transfer.copy_blocks(stream, out, None, self._worker.stop, lambda done: self._worker.update(done=done))
            os.replace(partial, folder / MODEL_FILE)
            self._install({"id": job.id, "name": path.stem, "source": "imported",
                           "bytes": transfer.size(folder / MODEL_FILE), "precision": None})
        except Exception:
            with self._lock:
                installed = job.id in _read_index(self.root / INDEX)["models"]  # only what follows it failed
            if not installed:
                transfer.remove_tree(folder)  # a folder that stays fails the job by its own error
            raise

    def _install(self, entry):
        """Records entry's model, made current when none is; Cancelled when a cancel came first."""
        with self._changes:
            with self._lock:
                if self._worker.stop.is_set():  # cancel() takes this lock: it lands before this point or finds it installed
                    raise Cancelled
                index = _read_index(self.root / INDEX, writing=True)
                index["models"][entry["id"]] = entry
                first = index["current"] is None
                if first:
                    index["current"] = entry["id"]
                self._write(index)
            if first:
                self._on_current(self.root / entry["id"] / MODEL_FILE)

    def _write(self, index):
        atomic_write_json(self.root / INDEX, {"current": index["current"], "models": list(index["models"].values())},
                          indent=1)
