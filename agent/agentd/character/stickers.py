"""Per-character stickers: her package's, the user's own (imports/stickers/), and shared ones."""
from contextlib import suppress
import logging
import os
from pathlib import Path
import re
import secrets
import tempfile
import threading
import time

from character_library import read_json
from fsutil import atomic_write_json
from infra.platform import plain_path

LOG = logging.getLogger(__name__)

USER_ID = re.compile(r"^u_[0-9a-f]{8}$")
VALID_NAME = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
MAX_BYTES = 1 << 20  # 1 MiB
MAX_MEANS = 120
INDEX = "stickers.json"


def file_picture(path):
    """Same span shape as api/character.py _picture, for a standalone file on disk."""
    stat = path.stat()
    return {"file": plain_path(path), "offset": 0, "size": stat.st_size, "mark": f"{stat.st_size}-{stat.st_mtime_ns}"}


def load_shared(directory):
    """Official stickers shared across all characters; [] when directory or index is absent."""
    if directory is None:
        return []
    root = Path(directory)
    index = root / INDEX
    if not index.is_file():
        return []
    try:
        doc = read_json(index)
        raw = doc.get("stickers", []) if isinstance(doc, dict) else []
    except (OSError, ValueError, TypeError) as error:
        LOG.warning("shared stickers index not read (%s): %r", index, error)
        return []
    if not isinstance(raw, list):
        return []
    base = root.resolve()
    items = []
    seen = set()
    for one in raw:
        if not isinstance(one, dict):
            continue
        name, rel, means = one.get("name"), one.get("file"), one.get("means")
        if not (isinstance(name, str) and VALID_NAME.fullmatch(name) and name not in seen
                and isinstance(rel, str) and rel and isinstance(means, str) and means.strip()):
            LOG.warning("shared sticker skipped: invalid entry %r", one)
            continue
        try:
            path = (root / rel).resolve()
            path.relative_to(base)
        except (OSError, ValueError):
            LOG.warning("shared sticker %s skipped: path escapes %s", name, base)
            continue
        if not path.is_file():
            LOG.warning("shared sticker %s skipped: missing %s", name, path)
            continue
        seen.add(name)
        items.append({"name": name, "means": means.strip(), "path": path, "source": "shared", "fan": False})
    return items


def _check_means(means):
    text = means.strip() if isinstance(means, str) else ""
    if not (1 <= len(text) <= MAX_MEANS):
        raise ValueError("invalid_means")
    return text


def _check_webp(data):
    if not (isinstance(data, (bytes, bytearray)) and 12 <= len(data) <= MAX_BYTES
            and data[:4] == b"RIFF" and data[8:12] == b"WEBP"):
        raise ValueError("invalid_image")


def _write_bytes(path, data):
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".sticker-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    except BaseException:
        with suppress(OSError):
            os.unlink(tmp)
        raise


class Stickers:
    """Manages package, user-uploaded and shared stickers per character."""

    def __init__(self, get_repository, shared_dir=None):
        self._get_repository = get_repository
        self.shared_dir = Path(shared_dir) if shared_dir is not None else None
        self.shared = load_shared(self.shared_dir)
        self._lock = threading.RLock()

    @property
    def repository(self):
        return self._get_repository()

    def _require(self, cid):
        if not self.repository.available(cid):
            raise LookupError("unknown_character")

    def _folder(self, cid):
        return self.repository.library().imports_dir(cid) / "stickers"

    def _index_path(self, cid):
        return self._folder(cid) / INDEX

    def _read_records(self, cid):
        index = self._index_path(cid)
        if not index.is_file():
            return []
        try:
            doc = read_json(index)
            rows = doc.get("stickers", []) if isinstance(doc, dict) else []
        except (OSError, ValueError, TypeError) as error:
            LOG.warning("%s: user stickers index not read: %r", cid, error)
            return []
        return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []

    def _save_records(self, cid, rows):
        folder = self._folder(cid)
        folder.mkdir(parents=True, exist_ok=True)
        atomic_write_json(folder / INDEX, {"stickers": rows})

    def user_list(self, cid):
        if self.repository.catalog is None:
            return []
        folder = self._folder(cid)
        items = []
        seen = set()
        for entry in self._read_records(cid):
            sid, means = entry.get("id"), entry.get("means")
            if not (isinstance(sid, str) and USER_ID.fullmatch(sid) and sid not in seen
                    and isinstance(means, str) and means.strip()):
                continue
            path = folder / f"{sid}.webp"
            if not path.is_file():
                continue
            seen.add(sid)
            items.append({"name": sid, "means": means.strip(), "path": path, "source": "user", "fan": False})
        return items

    def add(self, cid, means, webp_bytes):
        self._require(cid)
        text = _check_means(means)
        _check_webp(webp_bytes)
        with self._lock:
            folder = self._folder(cid)
            folder.mkdir(parents=True, exist_ok=True)
            rows = self._read_records(cid)
            existing = {r.get("id") for r in rows}
            while (sid := f"u_{secrets.token_hex(4)}") in existing or (folder / f"{sid}.webp").exists():
                pass
            _write_bytes(folder / f"{sid}.webp", webp_bytes)
            rows.append({
                "id": sid,
                "means": text,
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            })
            try:
                self._save_records(cid, rows)
            except BaseException:
                with suppress(OSError):
                    (folder / f"{sid}.webp").unlink(missing_ok=True)
                raise
        return {"name": sid, "means": text, "source": "user", "fan": False}

    def rename(self, cid, sticker_id, means):
        self._require(cid)
        text = _check_means(means)
        if not (isinstance(sticker_id, str) and USER_ID.fullmatch(sticker_id)):
            raise LookupError("unknown_sticker")
        with self._lock:
            rows = self._read_records(cid)
            for row in rows:
                if row.get("id") == sticker_id:
                    row["means"] = text
                    self._save_records(cid, rows)
                    return {"name": sticker_id, "means": text, "source": "user", "fan": False}
        raise LookupError("unknown_sticker")

    def remove(self, cid, sticker_id):
        self._require(cid)
        if not (isinstance(sticker_id, str) and USER_ID.fullmatch(sticker_id)):
            raise LookupError("unknown_sticker")
        with self._lock:
            rows = self._read_records(cid)
            kept = [r for r in rows if r.get("id") != sticker_id]
            if len(kept) == len(rows):
                raise LookupError("unknown_sticker")
            self._save_records(cid, kept)
            (self._folder(cid) / f"{sticker_id}.webp").unlink(missing_ok=True)
        return True

    def for_character(self, package, *, fan=True):
        """Merged stickers in priority order: package > user > shared, deduplicated by name."""
        merged = []
        seen = set()
        try:
            own = package.stickers(fan=fan)
        except (OSError, ValueError, KeyError, TypeError) as error:
            LOG.warning("%s: package stickers not read: %r", package.id, error)
            own = []
        for one in own:
            if not isinstance(one, dict):
                continue
            name, means = one.get("name"), one.get("means")
            if not (isinstance(name, str) and VALID_NAME.fullmatch(name) and name not in seen
                    and isinstance(means, str) and means.strip()):
                continue
            seen.add(name)
            merged.append({**one, "name": name, "means": means.strip(), "source": "package", "fan": bool(one.get("fan"))})
        for one in self.user_list(package.id):
            if one["name"] not in seen:
                seen.add(one["name"])
                merged.append(one)
        for one in self.shared:
            if one["name"] not in seen:
                seen.add(one["name"])
                merged.append(one)
        return merged

    def prompt_list(self, cid, *, fan=True):
        return [{"name": one["name"], "means": one["means"]}
                for one in self.for_character(self.repository.package(cid), fan=fan)]
