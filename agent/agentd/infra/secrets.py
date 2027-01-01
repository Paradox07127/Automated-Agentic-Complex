from contextlib import contextmanager
import logging
import uuid

LOG = logging.getLogger(__name__)


class ModelError(RuntimeError):
    """str() is the code; detail: the cause as reported, with credentials removed, or None."""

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
    """value None keeps the key, empty bytes clear it."""
    if value is None:
        yield previous
        return
    ref = prefix + uuid.uuid4().hex if value else None
    if ref:
        store.put(ref, value)
    unused = ref
    try:
        yield ref
        unused = previous  # the setting names ref from here on
    finally:
        if unused:
            try:
                store.delete(unused)
            except (ModelError, OSError) as error:
                LOG.warning("secrets: an unused credential stayed in the store: %s", type(error).__name__)


def saved_key(row):
    """The key in a provider's row of ModelSettings.snapshot(), None without one. Raises when the store holds one and does not give it."""
    if error := row.get("key_error"):
        raise ModelError(error)
    return row.get("api_key")
