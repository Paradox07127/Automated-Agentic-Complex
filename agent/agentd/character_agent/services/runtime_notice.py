import hashlib
import json
import logging
import threading

LOG = logging.getLogger(__name__)


class RuntimeNotice:
    def __init__(self, snapshot, publish):
        self.snapshot, self.publish = snapshot, publish
        self.lock = threading.Lock()
        self.digest = None
        self.revision = 0
        self.dirty = False
        self.worker = None

    def check(self):
        value = self.snapshot()
        digest = hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()
        with self.lock:
            if digest == self.digest:
                return
            self.digest = digest
            self.revision += 1
            # Published under the lock, so revisions reach the feed in order.
            self.publish("runtime", {"revision": self.revision})

    def poke(self):
        with self.lock:
            self.dirty = True
            if self.worker is not None:
                return
            self.worker = threading.Thread(target=self._drain, name="runtime-notice", daemon=True)
            self.worker.start()

    def _drain(self):
        while True:
            with self.lock:
                if not self.dirty:
                    self.worker = None
                    return
                self.dirty = False
            try:
                self.check()
            except Exception:
                LOG.exception("runtime notice check failed")
