"""The operating system holds agentd's provider and service credentials; infra.platform's secret_store opens it."""
from contextlib import contextmanager
import logging
import uuid

LOG = logging.getLogger(__name__)


class ModelError(RuntimeError):
    """A stable error code; str() is the code. detail: the cause as the provider or the network reported it, with
    credentials removed (transport.failure_detail), or None."""

    def __init__(self, code, detail=None):
        super().__init__(code)
        self.detail = detail


class MemorySecrets:
    def __init__(self):
        self._values = {}

    def put(self, name, value):
        self._values[name] = value

    def get(self, name):
        return self._values.get(name)

    def delete(self, name):
        self._values.pop(name, None)


@contextmanager
def setting_secret(store, previous, prefix, value):
    """Commit an endpoint and its credential reference together. None keeps the key, empty bytes clear it."""
    if value is None:
        yield previous
        return
    ref = prefix + uuid.uuid4().hex if value else None
    if ref:
        store.put(ref, value)
    try:
        yield ref
    except BaseException:
        if ref:
            store.delete(ref)
        raise
    # After the commit the setting already names ref: a failed delete leaves only an unreferenced entry.
    if previous:
        try:
            store.delete(previous)
        except (ModelError, OSError) as error:
            LOG.warning("secrets: an unused credential stayed in the store: %s", type(error).__name__)
