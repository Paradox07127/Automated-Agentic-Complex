"""The Breeze speech models on this machine: the GGUF files breeze_models.json names, downloaded when a route asks from
Hugging Face or its mirror hf-mirror.com and checked once by sha256, and .gguf files the user imports. Each one is
<support dir>/voice-models/breeze/<id>/model.gguf; models.json beside them names each one and the current one."""
from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import threading
import urllib.request

from fsutil import atomic_write_json
from infra.platform import MODEL_MEMORY, clone_file
from resource_store import digest
from voice import transfer

CATALOG = Path(__file__).with_name("breeze_models.json")
INDEX = "models.json"
MODEL_FILE = "model.gguf"
GIB = 1 << 30
_ID = re.compile(r"[a-z0-9_-]{1,64}")


class Busy(Exception):
    """A download or import runs already."""


@dataclass(frozen=True)
class Job:
    id: str
    source: str | None  # "huggingface" | "hf_mirror"; None for an import and while auto waits for Hugging Face
    done: int  # bytes on disk
    total: int
    state: str = "downloading"  # | "importing" | "verifying" | "failed"
    reason: str | None = None  # failed: "disk_space" | "download" | "sha_mismatch" | "error:<exception type>"

    def wire(self):
        return {"id": self.id, "source": self.source, "fraction": self.done / self.total, "bytes": self.done,
                "state": self.state, "reason": self.reason}


def _entry(doc):
    """models.json's record of one model with only the keys it uses; ValueError when one is missing or of a wrong type."""
    entry = {key: doc[key] for key in ("id", "name", "source", "bytes", "precision")}
    if not (isinstance(entry["id"], str) and _ID.fullmatch(entry["id"]) and isinstance(entry["name"], str)
            and isinstance(entry["source"], str) and type(entry["bytes"]) is int
            and (entry["precision"] is None or isinstance(entry["precision"], str))):
        raise ValueError(f"bad model entry {entry['id']!r}")
    return entry


def _read_index(path):
    """{"current": id or None, "models": {id: entry}} of models.json; no models when it is missing or bad."""
    try:
        doc = json.loads(path.read_bytes())
        models = {entry["id"]: entry for entry in map(_entry, doc["models"])}
        current = doc.get("current")
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {"current": None, "models": {}}
    return {"current": current if current in models else None, "models": models}


class BreezeModels:
    """support_dir: where large downloads live. source(): the voice_model_source setting, "huggingface", "hf_mirror"
    or "auto". on_current(path): called with the current model's file each time it changes, None once there is none.
    catalog: breeze_models.json's document. opener: a urllib opener. free_space(path): the bytes free there."""

    def __init__(self, support_dir, source, on_current=None, catalog=None, opener=None, free_space=None):
        self.root = Path(support_dir) / "voice-models" / "breeze"
        self.catalog = catalog or json.loads(CATALOG.read_bytes())
        self._entries = {entry["id"]: entry for entry in self.catalog["models"]}
        self._source = source
        self._on_current = on_current
        self._opener = opener or urllib.request.build_opener()
        self._free_space = free_space or (lambda path: shutil.disk_usage(path).free)
        self._lock = threading.Lock()  # the job and models.json
        # Held from a change of models.json through its on_current call and a delete's removal, so the callbacks run
        # in the order of the writes and no file goes while a server the callback stops still has it open.
        self._changes = threading.Lock()
        self._stop = threading.Event()
        self._thread = None
        self._job = None  # the running download or import, or the last one when it failed

    def state(self):
        """The catalog's models, then the other installed ones, each with its estimated memory cost on this machine;
        the download job; the current model's id."""
        with self._lock:
            index, job = _read_index(self.root / INDEX), self._job
        installed, current = index["models"], index["current"]
        margin = self.catalog["import_margin_gib"][MODEL_MEMORY]
        models = [{"id": e["id"], "name": e["name"], "precision": e["id"], "bytes": e["bytes"],
                   "estimate_gib": e["estimate"][MODEL_MEMORY], "default": e.get("default", False),
                   "installed": e["id"] in installed, "current": e["id"] == current,
                   "source": installed[e["id"]]["source"] if e["id"] in installed else None}
                  for e in self.catalog["models"]]
        models += [{**m, "estimate_gib": m["bytes"] / GIB + margin, "default": False, "installed": True,
                    "current": m["id"] == current} for m in installed.values() if m["id"] not in self._entries]
        return {"models": models, "job": job and job.wire(), "current": current}

    def download(self, model_id):
        """Downloads a catalog model on a background thread; nothing when it is installed. KeyError for an id the
        catalog lacks, Busy while a download or import runs."""
        entry = self._entries[model_id]
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                raise Busy(self._job.id)
            if model_id in _read_index(self.root / INDEX)["models"]:
                return
            self._start(Job(model_id, None, 0, entry["bytes"]), self._download, entry)

    def cancel(self):
        """Stops the running download at its next block, its partial kept for the next download to resume, or the
        running import, its partial removed."""
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                self._stop.set()

    def import_file(self, path):
        """Copies the .gguf file at path into the library on a background thread, leaving the original as it is; the
        started Job, its id the new model's. ValueError when path is no .gguf file or an empty one, Busy while a download or import
        runs."""
        path = Path(path)
        if path.suffix.lower() != ".gguf" or not path.is_file() or path.stat().st_size == 0:
            raise ValueError(f"{path.name} is not a .gguf file")
        job = Job(f"imported-{secrets.token_hex(4)}", None, 0, path.stat().st_size, state="importing")
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                raise Busy(self._job.id)
            self._start(job, self._import, path)
        return job

    def activate(self, model_id):
        """Makes an installed model current; KeyError when it is not installed."""
        with self._changes:
            with self._lock:
                index = _read_index(self.root / INDEX)
                if model_id not in index["models"]:
                    raise KeyError(model_id)
                index["current"] = model_id
                self._write(index)
            self._current(self.root / model_id / MODEL_FILE)

    def delete(self, model_id):
        """Removes an installed model's folder, then its entry; when it was current, none is from the start, and the
        server that ran it has stopped before its file goes, as Windows cannot delete a file a process holds open.
        KeyError when it is not installed; OSError, its entry kept, when a file stays."""
        with self._changes:
            with self._lock:
                index = _read_index(self.root / INDEX)
                if model_id not in index["models"]:
                    raise KeyError(model_id)
                was_current = index["current"] == model_id
                if was_current:
                    index["current"] = None
                    self._write(index)
            if was_current:
                self._current(None)
            if os.path.lexists(self.root / model_id):  # a folder removed by hand leaves nothing to remove
                shutil.rmtree(self.root / model_id)
            with self._lock:
                index = _read_index(self.root / INDEX)
                del index["models"][model_id]
                self._write(index)

    def _start(self, job, work, arg):
        """Runs work(arg) for job on the background thread; the caller holds the lock."""
        self._job = job
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, args=(work, arg), name="breeze-model", daemon=True)
        self._thread.start()

    def _run(self, work, arg):
        try:
            reason = work(arg)
        except transfer.Cancelled:
            reason = None
        except Exception as e:
            reason = f"error:{type(e).__name__}"
        with self._lock:
            self._job = None if reason is None else replace(self._job, state="failed", reason=reason)

    def _download(self, entry):
        """None once entry's model is installed, else why it is not."""
        folder = self.root / entry["id"]
        folder.mkdir(parents=True, exist_ok=True)
        partial = folder / (MODEL_FILE + transfer.PARTIAL)
        have = min(transfer.size(partial), entry["bytes"])
        self._update(done=have)
        if not transfer.enough_space(self._free_space, folder, entry["bytes"] - have):
            return "disk_space"
        repo, commit = self.catalog["repo"], self.catalog["commit"]
        path = f"{repo}/resolve/{commit}/{entry['file']}"
        source = transfer.pick_hf_host(self._opener, self._source(), path)
        self._update(source=source)
        # True only once the partial holds exactly the catalog's byte count.
        if not transfer.fetch(self._opener, f"{transfer.HF_HOSTS[source]}/{path}", partial, entry["bytes"], self._stop,
                              lambda done: self._update(done=done), backoff_s=transfer.BACKOFF_S, chunk=transfer.CHUNK):
            return "download"
        self._update(state="verifying")
        if digest(partial) != entry["sha256"]:
            partial.unlink(missing_ok=True)
            (folder / MODEL_FILE).unlink(missing_ok=True)
            return "sha_mismatch"
        os.replace(partial, folder / MODEL_FILE)
        self._install({"id": entry["id"], "name": entry["name"], "source": f"{source}@{commit}",
                       "bytes": entry["bytes"], "precision": entry["id"]})
        return None

    def _import(self, path):
        """None once the .gguf file at path is installed as the job's model, else why it is not; its folder goes
        when the copy does not end."""
        self.root.mkdir(parents=True, exist_ok=True)
        if not transfer.enough_space(self._free_space, self.root, self._job.total):
            return "disk_space"
        folder = self.root / self._job.id
        folder.mkdir()
        partial = folder / (MODEL_FILE + transfer.PARTIAL)
        try:
            if clone_file(path, partial):
                self._update(done=self._job.total)
            else:
                self._copy(path, partial)
            os.replace(partial, folder / MODEL_FILE)
        except Exception:
            shutil.rmtree(folder)  # a folder that stays fails the job by its own error
            raise
        self._install({"id": self._job.id, "name": path.stem, "source": "imported",
                       "bytes": transfer.size(folder / MODEL_FILE), "precision": None})
        return None

    def _copy(self, source, destination):
        """Copies source to destination a block at a time, the job's done after each; Cancelled once stop is set."""
        with open(source, "rb") as stream, open(destination, "xb") as out:
            done = 0
            while block := transfer.read(stream, transfer.CHUNK, self._stop):
                out.write(block)
                done += len(block)
                self._update(done=done)

    def _install(self, entry):
        """Records entry's model, made current when none is."""
        with self._changes:
            with self._lock:
                index = _read_index(self.root / INDEX)
                index["models"][entry["id"]] = entry
                first = index["current"] is None
                if first:
                    index["current"] = entry["id"]
                self._write(index)
            if first:
                self._current(self.root / entry["id"] / MODEL_FILE)

    def _write(self, index):
        atomic_write_json(self.root / INDEX, {"current": index["current"], "models": list(index["models"].values())},
                          indent=1)

    def _current(self, path):
        if self._on_current is not None:
            self._on_current(path)

    def _update(self, **changes):
        with self._lock:
            self._job = replace(self._job, **changes)
