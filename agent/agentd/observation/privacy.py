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
from infra.store import checkpoint

SPECS = {entry["key"]: entry for entry in SETTINGS}
_KINDS = ("window_text", "page_text", "screenshots", "typed_text", "agent_sessions")
SIGNED_KINDS = (_KINDS, (*_KINDS, "background_screenshots"))
PRUNE_BATCH = 500  # rows one transaction deletes, so other writers wait at most one batch
GONE = "observation_gone_rowid"  # memory_settings key: every stored frame up to this rowid is deleted, its row may be left
GONE_ROWID = f"(SELECT COALESCE(MAX(CAST(value AS INTEGER)),0) FROM memory_settings WHERE key='{GONE}')"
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


def read_consent(path, capabilities):
    if path is None:
        return dict(capabilities), "focused"
    body = _saved(path)
    level = setting(body, "screen_context_level")
    allowed = {kind: bool(able and setting(body, "share_" + kind)) for kind, able in capabilities.items()}
    allowed["window_text"] = allowed["window_text"] and level in ("focused", "window")
    return allowed, level


def delete_stored(db):
    """Every frame is gone for the readers; delete_gone() removes the rows after the first batch. The caller holds the
    store's lock and commits."""
    db.execute("DELETE FROM observation_analyses")
    db.execute("DELETE FROM observation_work_events")
    db.execute("INSERT OR REPLACE INTO memory_settings(key,value) SELECT ?,rowid FROM observation_frames"
               " ORDER BY rowid DESC LIMIT 1", (GONE,))
    _delete_batch(db)


def _delete_batch(db):
    if db.execute("DELETE FROM observation_frames WHERE rowid IN (SELECT rowid FROM observation_frames"
                  f" WHERE rowid<={GONE_ROWID} LIMIT ?)", (PRUNE_BATCH,)).rowcount < PRUNE_BATCH:
        db.execute("DELETE FROM memory_settings WHERE key=?", (GONE,))


def delete_gone(memory, stopped):
    # the wait lets a thread that needs the lock take it between two batches
    while memory.setting(GONE) is not None and not stopped.wait(.01):
        with memory.lock:
            _delete_batch(memory.db)
            memory.db.commit()
            if memory.setting(GONE) is None:
                memory.db.truncate_wal()


def delete_stored_since(db, cutoff):
    """The caller holds the store's lock and commits."""
    db.execute("DELETE FROM observation_processed WHERE analysis_id IN"
               " (SELECT id FROM observation_analyses WHERE at>=?)", (cutoff,))
    for table in ("observation_work_events", "observation_analyses", "observation_frames"):
        db.execute("DELETE FROM " + table + " WHERE at>=?", (cutoff,))


def scope_signature(permissions, level):
    return dump({"level": level, "granted": sorted(kind for kind, on in permissions.items() if on)})


@functools.cache
def _signed_scopes():
    """Digest -> scope, for a scope saved before it was JSON."""
    scopes = {}
    for level, *on in itertools.product(SPECS["screen_context_level"]["options"], *((False, True),) * len(SIGNED_KINDS[1])):
        granted = frozenset(kind for kind, kept in zip(SIGNED_KINDS[1], on) if kept)
        scopes[digest([sorted(granted), level])] = granted, level
        scopes.update((digest([{kind: kind in granted for kind in kinds}, level]), (granted, level))
                      for kinds in SIGNED_KINDS if granted <= set(kinds))
    return scopes


def stored_grants(stored):
    """(granted kinds, level) of the scope `stored`; (None, None) for a damaged or missing record."""
    try:
        scope = json.loads(stored)
        return frozenset(scope["granted"]), scope["level"]
    except (ValueError, TypeError, KeyError):
        return _signed_scopes().get(stored, (None, None)) if isinstance(stored, str) else (None, None)


def same_scope(stored, permissions, level):
    granted, kept_level = stored_grants(stored)
    return granted is not None and all(permissions.get(kind) for kind in granted) \
        and not (kept_level == "window" and level != "window")


def forget_rescoped(memory, scope, stopped):
    """While no observation service runs. scope None deletes whatever the stored scope."""
    stored = memory.setting("observation_permission_signature")
    if scope is None or stored is not None and not same_scope(stored, *scope):
        with memory.lock:
            delete_stored(memory.db)
            memory.db.commit()
        checkpoint(memory)
    finish_deletion(memory, stopped)


def finish_deletion(memory, stopped):
    """While no observation service runs, whose thread does it."""
    if memory.setting(GONE) is not None:
        threading.Thread(target=delete_gone, args=(memory, stopped), name="observation-delete", daemon=True).start()


class ConsentPolicy:
    def __init__(self, path, capabilities):
        self.path, self.capabilities = path, capabilities
        self.lock = threading.RLock()
        self.applying = threading.RLock()  # sync_privacy holds it from pending() to applied()
        self.permissions = None
        self.level = None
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
                permissions, level = read_consent(self.path(), capabilities)
            except (OSError, ValueError, TypeError):
                if self.readable:
                    self.epoch += 1
                    self.readable = False
                return dict.fromkeys(capabilities, False), self.epoch
            before = permissions if self.permissions is None else self.permissions
            if permissions != self.permissions or level != self.level or not self.readable:
                revoked = {k for k in before if before[k] and not permissions[k]} \
                    | ({"window_text"} if self.level == "window" and level != "window" else set())
                if revoked or self.permissions is None or not self.readable:
                    self.epoch += 1
                self.permissions = permissions
                self.level = level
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
        return set(json.loads(self.mark.read_text(encoding="utf-8"))) if self.mark is not None and self.mark.exists() else set()

    def pending(self):
        with self.lock:
            return set(self.revoked), {kind: self.revoked_at[kind] for kind in self.revoked}

    def applied(self, kinds, read):
        with self.lock:
            self.revoked -= {kind for kind in kinds if self.revoked_at.get(kind) == read.get(kind)}
            if self.mark is not None and not self.revoked:
                self.mark.unlink(missing_ok=True)

    def revoke(self, kinds):
        with self.lock:
            if kinds:
                self.epoch += 1
                self._revoke(kinds)
