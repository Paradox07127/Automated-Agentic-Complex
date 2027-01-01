import logging
import threading

from fsutil import atomic_write_json
from infra.set_aside import load_json

LOG = logging.getLogger(__name__)


class Saved:
    """{name: value} in a JSON file of its own. Hold _lock from _all() to the _write() that changes it."""

    def __init__(self, path):
        self.path, self._lock = path, threading.RLock()
        self._kept = None  # None until the file could be read: it is tried at each use, and nothing is written over it before

    def _all(self):
        with self._lock:
            if self._kept is None:
                saved, unread = load_json(self.path, LOG)
                if unread:
                    raise PermissionError(f"{self.path.name} cannot be read")
                self._kept = saved or {}
            return self._kept

    def _write(self, kept):
        atomic_write_json(self.path, kept)
        self._kept = kept
