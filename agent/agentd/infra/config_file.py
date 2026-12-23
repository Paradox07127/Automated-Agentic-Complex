from contextlib import contextmanager
import json
import os
from pathlib import Path
import time

from fsutil import atomic_write_text

# A holder writes in milliseconds, so a lock this old was left by a process that died; the shell uses the same age.
LOCK_STALE_S = 10.0
_POLL_S = 0.005
# seconds; a creation refused longer is a real permission error
_REFUSED_S = 1.0


class ConfigUnreadable(Exception):
    code = "config_unreadable"


@contextmanager
def locked(path):
    """The lock the shell's ConfigStore takes too (app/electron/src/main/config-store.ts)."""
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
        try:
            stale = time.time() - lock.stat().st_mtime > LOCK_STALE_S
        except OSError:  # gone, or not to be looked at this moment
            stale = False
        if stale:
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


def update(path, change):
    """change(body) edits the object in place; a file that holds no JSON object is never written over."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with locked(path):
        try:
            body = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            body = {}
        except (OSError, ValueError) as error:
            raise ConfigUnreadable(path.name) from error
        if not isinstance(body, dict):
            raise ConfigUnreadable(path.name)
        change(body)
        atomic_write_text(path, json.dumps(body, ensure_ascii=False, indent=2, sort_keys=True), 0o600)
