"""Poll-based incremental reader of the JSONL files under a set of roots; hands each complete new line to a callback.

A file present at the first scan, or put in place of one, is read from its end, so lines written before the Tailer started
are never read; a file that appears later is read from its start.
Offsets live in memory only: after stop() or a restart every file starts at its end again."""
import fnmatch
import logging
import os
import threading
import time

from infra.platform import open_private_file

log = logging.getLogger(__name__)

TICK_S = 1.0
DISCOVER_S = 15.0


class _File:
    __slots__ = ("ident", "size", "mtime", "offset", "pending", "handle", "active", "changed_at")

    def __init__(self, info, active, now, offset):
        self.ident = (info.st_dev, info.st_ino)
        self.size, self.mtime = info.st_size, info.st_mtime_ns
        self.offset = offset
        self.pending = b""
        self.handle = None
        self.active = active
        self.changed_at = now

    def close(self):
        if self.handle is not None:
            self.handle.close()
            self.handle = None


class Tailer:
    """Calls on_line(path, line) for every complete line (bytes, without its b"\\n") appended to a file under roots.

    pattern is matched against file names at any depth; no symlink below a root is followed. Every tick stats each
    active file (one changed within active_window_s) once; files that are not active are only stat'ed by the
    directory scan every DISCOVER_S, and only active files are opened. A file that keeps its (dev, inode) but shrinks
    is read again from 0; one whose (dev, inode) changed is read from its new end."""

    def __init__(self, roots, pattern, active_window_s, on_line, clock=time.monotonic, stat=os.stat):
        self._roots = list(roots)
        self._pattern = pattern
        self._window = active_window_s
        self._on_line = on_line
        self._clock = clock
        self._stat = stat
        self._files = {}
        self._discover_at = None
        self._stop = threading.Event()
        self._thread = None

    def start(self):
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="session-tail", daemon=True)
        self._thread.start()

    def stop(self):
        """Ends the polling thread, closes every handle and forgets every offset."""
        self._stop.set()
        if self._thread is not None:
            self._thread.join()
            self._thread = None
        for entry in self._files.values():
            entry.close()
        self._files = {}
        self._discover_at = None

    def _run(self):
        while not self._stop.is_set():
            try:
                self.poll_once()
            except Exception:
                log.exception("session tail poll failed")
            self._stop.wait(TICK_S)

    def poll_once(self):
        now = self._clock()
        seen = set()
        if self._discover_at is None or now >= self._discover_at:
            self._discover(now, seen, first=self._discover_at is None)
            self._discover_at = now + DISCOVER_S
        for path, entry in list(self._files.items()):
            if entry.active and path not in seen:
                self._check(path, entry, now)

    def _discover(self, now, seen, first):
        found = set()
        for root in self._roots:
            self._scan(os.path.realpath(os.path.expanduser(root)), found)
        for path in set(self._files) - found:
            self._files.pop(path).close()
        for path in sorted(found):
            entry = self._files.get(path)
            if entry is not None and entry.active:
                continue
            seen.add(path)
            if entry is not None:
                self._check(path, entry, now)
                continue
            try:
                info = self._stat(path)
            except OSError:
                continue
            # Files present at the first scan wait for a change before they count as active.
            self._files[path] = _File(info, active=not first, now=now, offset=info.st_size if first else 0)

    def _scan(self, directory, found):
        try:
            entries = list(os.scandir(directory))
        except OSError:
            return
        for item in entries:
            if item.is_symlink():
                continue
            if item.is_dir(follow_symlinks=False):
                self._scan(item.path, found)
            elif item.is_file(follow_symlinks=False) and fnmatch.fnmatch(item.name, self._pattern):
                found.add(item.path)

    def _check(self, path, entry, now):
        """Stats path once and brings entry up to date: identity, truncation, activity, then new lines."""
        try:
            info = self._stat(path)
        except OSError:
            self._files.pop(path).close()
            return
        if (info.st_dev, info.st_ino) != entry.ident:
            entry.close()
            self._files[path] = _File(info, active=True, now=now, offset=info.st_size)
            return
        if info.st_size < entry.offset:
            entry.offset, entry.pending = 0, b""
        if (info.st_size, info.st_mtime_ns) != (entry.size, entry.mtime):
            entry.size, entry.mtime = info.st_size, info.st_mtime_ns
            entry.active, entry.changed_at = True, now
        elif entry.active and now - entry.changed_at >= self._window:
            entry.active = False
            entry.close()
        if entry.active and info.st_size > entry.offset:
            self._read(path, entry, info.st_size)

    def _read(self, path, entry, size):
        if entry.handle is None:
            try:
                handle = os.fdopen(open_private_file(path, os.O_RDONLY), "rb")
            except OSError:
                return
            opened = os.fstat(handle.fileno())
            if (opened.st_dev, opened.st_ino) != entry.ident:
                handle.close()
                return
            entry.handle = handle
        entry.handle.seek(entry.offset)
        data = entry.handle.read(size - entry.offset)
        entry.offset += len(data)
        *lines, entry.pending = (entry.pending + data).split(b"\n")
        for line in lines:
            self._on_line(path, line)
