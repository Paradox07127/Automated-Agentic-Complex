import json
import os
from pathlib import Path
import tempfile
import time

from infra.platform import set_private_mode


def replace(source, target, seconds=0.5):
    """os.replace, tried again for that long: on Windows a scanner, indexer or another process can hold a file for a moment,
    and a folder does not move while any file in it is open."""
    attempts = round(seconds / 0.1)
    for attempt in range(attempts):
        try:
            os.replace(source, target)
            break
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(0.1)


def atomic_write_text(path, text, mode=None):
    """A symlink at path is replaced, never written through; the file is 0600 unless mode is given."""
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
            if mode is not None:
                set_private_mode(stream.fileno(), mode)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def atomic_write_json(path, obj, mode=None, newline=False, **dump_kwargs):
    atomic_write_text(path, json.dumps(obj, **dump_kwargs) + ("\n" if newline else ""), mode)


def read_json(path):
    return json.loads(Path(path).read_bytes())
