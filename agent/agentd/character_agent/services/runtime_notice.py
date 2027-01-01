import logging
import threading

from infra.canonical_json import digest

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
        current = digest(self.snapshot())
        with self.lock:
            if current == self.digest:
                return
            # Published under the lock, so revisions reach the feed in order.
            self.publish("runtime", {"revision": self.revision + 1})
            self.digest = current
            self.revision += 1

    def poke(self):
        with self.lock:
            self.dirty = True
            if self.worker is not None:
                return
            worker = threading.Thread(target=self._drain, name="runtime-notice", daemon=True)
            worker.start()
            self.worker = worker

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
