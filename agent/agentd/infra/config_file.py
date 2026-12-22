"""config.json's writer: each change is merged into the file under <config>.lock, the lock the shell's ConfigStore takes
(app/electron/src/main/config-store.ts), and a file that exists but is not a readable JSON object is never written over."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import time

from fsutil import atomic_write_text

# A holder writes in milliseconds, so a lock this old was left by a process that died; the shell uses the same age.
LOCK_STALE_S = 10.0
_POLL_S = 0.005
# A creation refused this long is a real permission error, not a lock being deleted.
_REFUSED_S = 1.0


class ConfigUnreadable(Exception):
    """config.json is not a readable JSON object, or its stale lock cannot be removed; nothing was written."""
    code = "config_unreadable"


def _lock_age(lock):
    """Seconds since lock was taken; None when it is gone or cannot be looked at this moment."""
    try:
        return time.time() - lock.stat().st_mtime
    except OSError:
        return None


@contextmanager
def locked(path):
    """Holds <path>.lock, created exclusively, for the block; a lock older than LOCK_STALE_S is removed first."""
    lock = Path(f"{path}.lock")
    refused_since = None
    while True:
        try:
            os.close(os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
            break
        except FileExistsError:
            refused_since = None
        except PermissionError:
            # Windows refuses, for a moment, to create a file whose deletion is still pending.
            refused_since = time.monotonic() if refused_since is None else refused_since
            if time.monotonic() - refused_since > _REFUSED_S:
                raise
        age = _lock_age(lock)
        if age is not None and age > LOCK_STALE_S:
            try:
                lock.unlink(missing_ok=True)
            except OSError as error:
                raise ConfigUnreadable(path.name) from error
            continue
        time.sleep(_POLL_S)
    try:
        yield
    finally:
        try:
            lock.unlink(missing_ok=True)
        except OSError:
            pass  # the block's result stands: the next writer removes the lock once it is stale


def _read(path):
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as error:
        raise ConfigUnreadable(path.name) from error
    try:
        body = json.loads(text)
    except ValueError as error:
        raise ConfigUnreadable(path.name) from error
    if not isinstance(body, dict):
        raise ConfigUnreadable(path.name)
    return body


def update(path, change):
    """Calls change(body) on the file's object ({} when missing) under the lock and writes the result in the shell's
    format; raises ConfigUnreadable, writing nothing, when the file is not a readable JSON object."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with locked(path):
        body = _read(path)
        change(body)
        atomic_write_text(path, json.dumps(body, ensure_ascii=False, indent=2, sort_keys=True), 0o600)
