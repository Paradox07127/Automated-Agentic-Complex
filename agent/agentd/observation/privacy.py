"""Live consent shared by collection, cached context and model dispatch.

The saved native configuration can narrow startup capabilities, never silently grant new ones.
Unreadable or concurrently replaced files fail closed. Revocations remain queued until applied.
"""
import functools
import itertools
import json
import os
from pathlib import Path
import threading
import time
from infra.canonical_json import digest
from infra.settings_generated import SETTINGS

SPECS = {entry["key"]: entry for entry in SETTINGS}
_KINDS = ("window_text", "page_text", "screenshots", "typed_text", "agent_sessions")
SIGNED_KINDS = (_KINDS, (*_KINDS, "background_screenshots"))  # the kinds earlier versions signed, each with its true or false
PAUSE_MAX = 1440  # minutes the user's observation pause may last
_PARSED = {}  # path -> (bytes, body) of its last good read; callers only read the body
_PARSED_LOCK = threading.Lock()


def _saved(path):
    path = Path(path)
    key_path = str(path)
    for attempt in range(4):
        with path.open("rb") as source:
            data = source.read()
            read = os.fstat(source.fileno())
        current = path.stat()
        if (read.st_ino, read.st_mtime_ns) == (current.st_ino, current.st_mtime_ns):
            # Keyed by the bytes: a same-size rewrite within one clock tick (15.6 ms on Windows) keeps inode and mtime.
            with _PARSED_LOCK:
                cached = _PARSED.get(key_path)
            if cached is not None and cached[0] == data:
                return cached[1]
            body = json.loads(data.decode("utf-8"))
            if not isinstance(body, dict):
                raise ValueError("changing policy")
            with _PARSED_LOCK:
                _PARSED[key_path] = (data, body)
            return body
        if attempt < 3:
            time.sleep(0.01)
    raise ValueError("changing policy")


def setting(body, key):
    """config.json body's value of key, the table's default when it lacks the key or holds one its control cannot take."""
    spec, value = SPECS[key], body.get(key)
    # Unknown explicit provider names must fail in the provider registry. Substituting the
    # default here would send media to a different model and potentially change billing.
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


def saved_value(path, key):
    """The saved setting of key; None when the file is unreadable."""
    try:
        return saved_settings(path, (key,))[key]
    except (OSError, ValueError, TypeError):
        return None


def saved_switch(path, key):
    """Whether the saved setting of key is on; unreadable files always fail closed."""
    return saved_value(path, key) is True


def read_consent(path, capabilities):
    """The saved (permissions, level) within capabilities; OSError, ValueError or TypeError when the file is unreadable."""
    if path is None:
        return dict(capabilities), "focused"
    body = _saved(path)
    level = setting(body, "screen_context_level")
    return {"window_text": bool(capabilities["window_text"] and setting(body, "share_window_text")
                                and level in ("focused", "window")),
            "page_text": bool(capabilities["page_text"] and setting(body, "share_page_text")),
            "screenshots": bool(capabilities["screenshots"] and setting(body, "share_screenshots")),
            "background_screenshots": bool(capabilities["background_screenshots"] and setting(body, "share_background_screenshots")),
            "typed_text": bool(capabilities["typed_text"] and setting(body, "share_typed_text")),
            "agent_sessions": bool(capabilities["agent_sessions"] and setting(body, "share_agent_sessions"))}, level


def saved_consent(path, capabilities):
    try:
        return read_consent(path, capabilities)
    except (OSError, ValueError, TypeError):
        return dict.fromkeys(capabilities, False), "status"


def delete_stored(db):
    """Every stored observation and what was read from it; the caller holds the store's lock and commits."""
    for table in ("observation_frames", "observation_content", "observation_analyses", "observation_work_events",
                  "observation_processed", "observation_input_identity", "observation_aliases"):
        db.execute("DELETE FROM " + table)


def delete_stored_since(db, cutoff):
    """The stored observations from cutoff on and what was read from them; the caller holds the store's lock and
    commits."""
    db.execute("DELETE FROM observation_processed WHERE analysis_id IN"
               " (SELECT id FROM observation_analyses WHERE at>=?)", (cutoff,))
    for table in ("observation_work_events", "observation_analyses", "observation_frames"):
        db.execute("DELETE FROM " + table + " WHERE at>=?", (cutoff,))


def scope_signature(permissions, level):
    """What stored observations are kept under, in memory_settings' `observation_permission_signature`."""
    return digest([sorted(kind for kind, on in permissions.items() if on), level])


@functools.cache
def _signed_scopes():
    """{signature: (granted kinds, level)} of every scope, in today's form and in each earlier version's."""
    scopes = {}
    for level, *on in itertools.product(SPECS["screen_context_level"]["options"], *((False, True),) * len(SIGNED_KINDS[1])):
        granted = frozenset(kind for kind, kept in zip(SIGNED_KINDS[1], on) if kept)
        scopes[scope_signature(dict.fromkeys(granted, True), level)] = granted, level
        scopes.update((digest([{kind: kind in granted for kind in kinds}, level]), (granted, level))
                      for kinds in SIGNED_KINDS if granted <= set(kinds))
    return scopes


def stored_grants(stored):
    """(granted kinds, level) of the signature `stored`; (None, None) for a damaged or missing record."""
    return _signed_scopes().get(stored, (None, None)) if isinstance(stored, str) else (None, None)


def same_scope(stored, permissions, level):
    """Whether what was kept under the signature `stored` is still allowed by these grants and level: going from its
    scope to them revokes no kind and does not leave the window level, as ConsentPolicy.snapshot counts a revocation."""
    granted, kept_level = _signed_scopes().get(stored, (None, None)) if isinstance(stored, str) else (None, None)  # a damaged record
    return granted is not None and all(permissions.get(kind) for kind in granted) \
        and not (kept_level == "window" and level != "window")


def forget_rescoped(memory, scope):
    """Stored observations go when they were kept under another scope than `scope`, (permissions, level); None: whatever
    the scope."""
    if scope is not None:
        stored = memory.setting("observation_permission_signature")
        if stored is None or same_scope(stored, *scope):
            return
    with memory.lock:
        delete_stored(memory.db)
        memory.db.commit()


class ConsentPolicy:
    def __init__(self, path, capabilities):
        self.path, self.capabilities = path, capabilities
        self.lock = threading.RLock()
        self.applying = threading.RLock()  # sync_privacy holds it from pending() to applied()
        self.permissions = None
        self.level = None
        self.readable = True  # whether the last read of the file succeeded
        self.unread_at_start = False  # set at startup: config.json was absent, unreadable or the shell's defaults for one
        self.startup_owed = False  # startup_privacy's own read failed: the first sync that reads deletes what it would have
        self.epoch = 0
        self.revoked = set()
        self.revoked_at = {}  # kind -> how many times it has been revoked; applied() settles only the revocations pending() read

    def snapshot(self):
        # Read under the lock: a slower old read cannot overwrite a newer revocation.
        with self.lock:
            capabilities = self.capabilities()
            try:
                permissions, level = read_consent(self.path(), capabilities)
            except (OSError, ValueError, TypeError):
                # Nothing is shared while the file is unreadable, and nothing revoked: the next good read compares
                # with the last one.
                if self.readable:
                    self.epoch += 1
                    self.readable = False
                return dict.fromkeys(capabilities, False), self.epoch
            # The first read revokes nothing: startup_privacy covers what was turned off while agentd was stopped.
            before = permissions if self.permissions is None else self.permissions
            if permissions != self.permissions or level != self.level or not self.readable:
                revoked = {k for k in before if before[k] and not permissions[k]} \
                    | ({"window_text"} if self.level == "window" and level != "window" else set())
                # Sharing more keeps the epoch, so what is stored stays readable; only a narrowing hides it.
                if revoked or self.permissions is None or not self.readable:
                    self.epoch += 1
                self._revoke(revoked)
                self.permissions = permissions
                self.level = level
                self.readable = True
            return dict(permissions), self.epoch

    def known(self):
        """Whether the last snapshot gave the user's own switches: the file read then, and at startup it read and was no
        default the shell put in place of an unreadable one. Take it with the snapshot under the lock."""
        with self.lock:
            return self.readable and not self.unread_at_start

    def _revoke(self, kinds):
        for kind in kinds:
            self.revoked.add(kind)
            self.revoked_at[kind] = self.revoked_at.get(kind, 0) + 1

    def pending(self):
        """The queued revocations and the revocation count of each when read; they stay queued until applied, so a
        sync_privacy that waited on applying while another applied them sees what is still queued."""
        with self.lock:
            return set(self.revoked), {kind: self.revoked_at[kind] for kind in self.revoked}

    def applied(self, kinds, read):
        """Each of kinds leaves the queue unless it was revoked again since pending read it: then it applies again."""
        with self.lock:
            self.revoked -= {kind for kind in kinds if self.revoked_at.get(kind) == read.get(kind)}

    def revoke(self, kinds):
        """A native save tombstone survives a quick off/on that a file poll could otherwise miss."""
        with self.lock:
            if kinds:
                self.epoch += 1
                self._revoke(kinds)
