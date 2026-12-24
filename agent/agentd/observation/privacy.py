"""Live consent: the saved configuration can only narrow startup capabilities; an unreadable file fails closed."""
import functools
import itertools
import json
import os
from pathlib import Path
import threading
import time
from fsutil import atomic_write_json
from infra.canonical_json import digest, dump
from infra.settings_generated import SETTINGS

SPECS = {entry["key"]: entry for entry in SETTINGS}
# The kinds an earlier version signed its scopes with; page_text is part of window_text now.
_KINDS = ("window_text", "page_text", "screenshots", "typed_text", "agent_sessions")
SIGNED_KINDS = (_KINDS, (*_KINDS, "background_screenshots"))
QUIET_MAX = 1440  # minutes do not disturb may last with an end
SETTLED_NS = 3 * 10**9  # a write this long after the file's last one always moves its mtime, on FAT32 too (2 s)
_PARSED = {}  # path -> (bytes, body, _stamp or None) of its last good read; callers only read the body


def _stamp(info):
    return info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size


def _saved(path):
    path = Path(path)
    key_path = str(path)
    cached = _PARSED.get(key_path)
    if cached is not None and cached[2] == _stamp(path.stat()):
        return cached[1]
    for attempt in range(4):
        at = time.time_ns()
        with path.open("rb") as source:
            read = os.fstat(source.fileno())
            data = source.read()
        current = path.stat()
        if (read.st_ino, read.st_mtime_ns) == (current.st_ino, current.st_mtime_ns):
            # a same-size rewrite within one clock tick (15.6 ms on Windows) keeps inode and mtime
            stamp = _stamp(read) if at - max(read.st_mtime_ns, read.st_ctime_ns) > SETTLED_NS else None
            cached = _PARSED.get(key_path)
            body = cached[1] if cached is not None and cached[0] == data else json.loads(data.decode("utf-8"))
            if not isinstance(body, dict):
                raise ValueError("changing policy")
            _PARSED[key_path] = (data, body, stamp)
            return body
        if attempt < 3:
            time.sleep(0.01)
    raise ValueError("changing policy")


def setting(body, key):
    spec, value = SPECS[key], body.get(key)
    # an unknown provider must fail in the registry: the default would send media to, and may bill, another model
    if key == "live_provider" and key in body:
        return value if isinstance(value, str) else ""
    kind = spec["kind"]
    fits = type(value) is bool if kind == "toggle" else value in spec["options"] if kind in ("choice", "dropdown") \
        else type(value) in (int, float) and spec["min"] <= value <= spec["max"] if kind == "slider" else isinstance(value, str)
    return value if fits else spec["default"]


def saved_settings(path, keys):
    """{key: setting} of the file at path, or of an absent one (path None); OSError or ValueError when unreadable."""
    body = {} if path is None else _saved(path)
    return {key: setting(body, key) for key in keys}


def saved_plugins(path):
    """The plug-in switches saved in the file at path; empty for an absent one (path None)."""
    saved = {} if path is None else _saved(path).get("plugins")
    return saved if isinstance(saved, dict) else {}


def saved_value(path, key):
    """None when the file is unreadable."""
    try:
        return saved_settings(path, (key,))[key]
    except (OSError, ValueError, TypeError):
        return None


def saved_switch(path, key):
    """Whether the saved setting of key is on; unreadable files always fail closed."""
    return saved_value(path, key) is True


def switch_of(kind):
    return "share_screen_text" if kind == "window_text" else "share_" + kind


def read_consent(path, capabilities):
    """({kind: whether it may be read}, the kinds whose stored data stays). A switch keeps what is stored while a feature
    that reads is off, and at "ask" until the user's answer; only Agent Sessions takes its records along going off."""
    body = None if path is None else _saved(path)
    allowed = {kind: bool(able and (body is None or setting(body, switch_of(kind)))) for kind, able in capabilities.items()}
    return allowed, frozenset(kind for kind, on in allowed.items() if on or kind != "agent_sessions" and body is not None
                              and body.get(switch_of(kind)) in (True, "ask"))


def delete_stored(db):
    with db.lock, db:
        for table in ("observation_analyses", "observation_frames"):
            db.execute("DELETE FROM " + table)
    db.truncate_wal()


def delete_stored_since(db, cutoff):
    with db.lock, db:
        for table in ("observation_analyses", "observation_frames"):
            db.execute("DELETE FROM " + table + " WHERE at>=?", (cutoff,))
    db.truncate_wal()


def delete_stored_hidden(db, hides, summaries):
    """The frames of windows hides() names, and the analyses that cite one of summaries."""
    with db.lock, db:
        frames = [ident for ident, meta in db.execute("SELECT id, metadata FROM observation_frames") if hides(json.loads(meta))]
        sources = set(summaries)
        analyses = [ident for ident, raw in db.execute("SELECT id,dependencies FROM observation_analyses")
                    if any(d["id"] in sources for d in json.loads(raw))]
        for table, gone in (("observation_frames", frames), ("observation_analyses", analyses)):
            db.execute(f"DELETE FROM {table} WHERE id IN (SELECT value FROM json_each(?))", (dump(gone),))
    db.truncate_wal()


def scope_signature(kept):
    return dump({"granted": sorted(kept)})


@functools.cache
def _signed_scopes():
    """Digest -> granted kinds, for a scope saved before it was JSON."""
    scopes = {}
    for level, *on in itertools.product(("status", "focused", "window"), *((False, True),) * len(SIGNED_KINDS[1])):
        granted = frozenset(kind for kind, kept in zip(SIGNED_KINDS[1], on) if kept)
        scopes[digest([sorted(granted), level])] = granted
        scopes.update((digest([{kind: kind in granted for kind in kinds}, level]), granted)
                      for kinds in SIGNED_KINDS if granted <= set(kinds))
    return scopes


def stored_grants(stored):
    """The granted kinds of the scope `stored`; None for a damaged or missing record."""
    try:
        granted = frozenset(json.loads(stored)["granted"])
    except (ValueError, TypeError, KeyError):
        granted = _signed_scopes().get(stored) if isinstance(stored, str) else None
    return None if granted is None else merged(granted)


def merged(kinds):
    """kinds an earlier version wrote, as this one names them."""
    return frozenset("window_text" if kind == "page_text" else kind for kind in kinds)


def same_scope(stored, kept):
    granted = stored_grants(stored)
    return granted is not None and granted <= kept


class ConsentPolicy:
    def __init__(self, path, capabilities):
        self.path, self.capabilities = path, capabilities
        self.lock = threading.RLock()  # taken last: a chat turn takes it while it holds the user store's
        self.applying = threading.RLock()  # sync_privacy holds it from pending() to applied()
        self.permissions = None
        self.kept = frozenset()
        self.readable = True
        self.unread_at_start = False
        self.startup_owed = False
        self.epoch = 0
        self.revoked = set()
        self.revoked_at = {}
        self.mark = None  # path of the file that keeps the revocations not applied yet for the next start

    def snapshot(self):
        # Read under the lock: a slower old read cannot overwrite a newer revocation.
        with self.lock:
            capabilities = self.capabilities()
            try:
                permissions, kept = read_consent(self.path(), capabilities)
            except (OSError, ValueError, TypeError):
                if self.readable:
                    self.epoch += 1
                    self.readable = False
                return dict.fromkeys(capabilities, False), self.epoch
            if permissions != self.permissions or kept != self.kept or not self.readable:
                revoked = self.kept - kept
                if revoked or not self.readable or self.permissions is None or any(
                        on and not permissions[kind] for kind, on in self.permissions.items()):
                    self.epoch += 1
                self.permissions = permissions
                self.kept = kept
                self.readable = True
                self._revoke(revoked)
            return dict(permissions), self.epoch

    def known(self):
        """Whether the last snapshot gave the user's own switches. Take it with the snapshot under the lock."""
        with self.lock:
            return self.readable and not self.unread_at_start

    def _revoke(self, kinds):
        for kind in kinds:
            self.revoked.add(kind)
            self.revoked_at[kind] = self.revoked_at.get(kind, 0) + 1
        if kinds and self.mark is not None:
            atomic_write_json(self.mark, sorted(self.revoked), 0o600)

    def owed(self):
        """The kinds a revocation of the last run was not applied for."""
        return merged(json.loads(self.mark.read_text(encoding="utf-8"))) if self.mark is not None and self.mark.exists() else set()

    def pending(self):
        with self.lock:
            return set(self.revoked), {kind: self.revoked_at[kind] for kind in self.revoked}

    def applied(self, kinds, read):
        with self.lock:
            self.revoked -= {kind for kind in kinds if self.revoked_at.get(kind) == read.get(kind)}
            if self.mark is not None and not self.revoked:
                self.mark.unlink(missing_ok=True)

    def counts(self):
        """What revoked_since() compares: read it before the consent a record is judged by."""
        with self.lock:
            return dict(self.revoked_at)

    def revoked_since(self, counts):
        """The kinds taken back since; a store asks under its own lock, as each count goes up before that store is cleared."""
        with self.lock:
            return {kind for kind, count in self.revoked_at.items() if count != counts.get(kind)}

    def revoke(self, kinds):
        with self.lock:
            if kinds:
                self.epoch += 1
                self._revoke(kinds)
