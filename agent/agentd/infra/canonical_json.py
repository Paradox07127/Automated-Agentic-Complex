"""JSON text that is the same for equal values: sorted keys, non-ASCII kept, NaN and infinities refused."""
import hashlib
import json


def dump(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)


def digest(value):
    """The sha256 hex of dump(value)."""
    return hashlib.sha256(dump(value).encode()).hexdigest()
