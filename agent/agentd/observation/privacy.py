"""Live consent shared by collection, cached context and model dispatch.

The saved native configuration can narrow startup capabilities, never silently grant new ones.
Unreadable or concurrently replaced files fail closed. Revocations remain queued until applied.
"""
import json
import os
from pathlib import Path
import threading
import time

PAUSE_MAX = 1440  # minutes the user's observation pause may last
_PARSED = {}  # path -> ((st_ino, st_mtime_ns, st_size), body) of its last good read; callers only read the body
_PARSED_LOCK = threading.Lock()


def _saved(path):
    path = Path(path)
    key_path = str(path)
    current = path.stat()
    key = (current.st_ino, current.st_mtime_ns, current.st_size)
    with _PARSED_LOCK:
        cached = _PARSED.get(key_path)
    if cached is not None and cached[0] == key:
        return cached[1]
    for attempt in range(4):
        with path.open(encoding="utf-8") as source:
            body = json.load(source)
            read = os.fstat(source.fileno())
        current = path.stat()
        if (read.st_ino, read.st_mtime_ns) == (current.st_ino, current.st_mtime_ns):
            if not isinstance(body, dict):
                raise ValueError("changing policy")
            with _PARSED_LOCK:
                _PARSED[key_path] = ((read.st_ino, read.st_mtime_ns, read.st_size), body)
            return body
        if attempt < 3:
            time.sleep(0.01)
    with _PARSED_LOCK:
        cached = _PARSED.get(key_path)
    if cached is not None:
        return cached[1]
    raise ValueError("changing policy")


def saved_value(path, key, default):
    """The saved value of key, default when the file lacks it; None when the file is unreadable."""
    try:
        return _saved(path).get(key, default)
    except (OSError, ValueError, TypeError):
        return None


def saved_switch(path, key, *, default=False):
    """Whether the saved key is true; unreadable files always fail closed."""
    return saved_value(path, key, default) is True


def saved_consent(path, capabilities):
    if path is None:
        return dict(capabilities), "focused"
    try:
        body = _saved(path)
        return {"window_text": bool(capabilities["window_text"] and body.get("share_window_text") is True
                                    and body.get("screen_context_level", "focused") in ("focused", "window")),
                "page_text": bool(capabilities["page_text"] and body.get("share_page_text") is True),
                "screenshots": bool(capabilities["screenshots"] and body.get("share_screenshots") is True),
                "typed_text": bool(capabilities["typed_text"] and body.get("share_typed_text") is True),
                "agent_sessions": bool(capabilities.get("agent_sessions", False) and body.get("share_agent_sessions", True) is True)}, body.get("screen_context_level", "focused")
    except (OSError, ValueError, TypeError):
        return dict.fromkeys(capabilities, False), "status"


class ConsentPolicy:
    def __init__(self, path, capabilities):
        self.path, self.capabilities = path, capabilities
        self.lock = threading.RLock()
        self.applying = threading.RLock()  # sync_privacy holds it from pending() to applied()
        self.permissions = None
        self.level = None
        self.epoch = 0
        self.revoked = set()
        self.revoked_at = {}  # kind -> how many times it has been revoked; applied() settles only the revocations pending() read

    def snapshot(self):
        # Read under the lock: a slower old read cannot overwrite a newer revocation.
        with self.lock:
            capabilities = self.capabilities()
            permissions, level = saved_consent(self.path(), capabilities)
            before = capabilities if self.permissions is None else self.permissions
            if permissions != self.permissions or level != self.level:
                self.epoch += 1
                self._revoke({k for k in before if before[k] and not permissions[k]}
                             | ({"window_text"} if self.level == "window" and level != "window" else set()))
                self.permissions = permissions
                self.level = level
            return dict(permissions), self.epoch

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
