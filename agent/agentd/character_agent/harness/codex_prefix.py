"""The instructions of a prompt that comes again, kept in the provider's cache from one Codex session to the next.

A model finds the start of a prompt in its cache only where an earlier prompt of the same thread ended. So one prompt ends right after
the instructions, and each session goes on from a copy of that thread, which goes with the session's folder."""
import hashlib
import json
import time
from pathlib import Path
from typing import NamedTuple

KEPT_SECONDS = 1800  # the provider keeps it at least this long after its last use
SHORTEST = 3000  # characters of instructions; the provider keeps nothing under 1,024 tokens, and Codex puts some 2,000 characters before them
OPENING = "The instructions above hold for all that follows. This message needs no answer."


class Thread(NamedTuple):
    ident: str
    name: str  # of its file, which Codex reads its id from
    content: bytes


_threads = {}  # key -> (Thread, until when the provider keeps it), or (None, until when it is not tried again); on the engines' loop


def key(*parts):
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def tried(ident):
    now = time.monotonic()
    for old in [k for k, (_, until) in _threads.items() if until < now]:
        del _threads[old]
    return ident in _threads


def find(ident):
    return _threads[ident][0] if tried(ident) else None


def note(ident, thread):
    _threads[ident] = thread, time.monotonic() + KEPT_SECONDS


def copy(thread, folder):
    path = Path(folder) / thread.name
    path.parent.mkdir(mode=0o700, exist_ok=True)
    path.write_bytes(thread.content)
    path.chmod(0o600)
    return str(path)
