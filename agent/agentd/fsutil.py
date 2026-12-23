"""Whole-file replacement: a reader sees the old file or the complete new one, never a partial write."""
import json
import os
from pathlib import Path
import tempfile
import time

from infra.platform import set_private_mode


def atomic_write_text(path, text, mode=None):
    """Writes text (UTF-8) to a new file beside path and renames it over path, a symlink there replaced, never written
    through; the file is 0600 unless mode is given."""
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
            if mode is not None:
                set_private_mode(stream.fileno(), mode)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        # On Windows a scanner, indexer or another process can hold the file for a moment.
        for attempt in range(5):
            try:
                os.replace(temporary, path)
                break
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.1)
    finally:
        Path(temporary).unlink(missing_ok=True)


def atomic_write_json(path, obj, mode=None, newline=False, **dump_kwargs):
    atomic_write_text(path, json.dumps(obj, **dump_kwargs) + ("\n" if newline else ""), mode)


def read_json(path):
    return json.loads(Path(path).read_bytes())
