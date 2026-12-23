"""Poll-based incremental reader of the JSONL files under a set of roots.

A file present at the first scan, or put in place of one, is read from its end; one that appears later is read from its
start. A directory that cannot be listed keeps what was known under it."""
import fnmatch
import os
import time

from infra.platform import open_private_file

TICK_S = 1.0
DISCOVER_S = 15.0


class _File:
    __slots__ = ("ident", "size", "mtime", "offset", "pending", "active", "changed_at")

    def __init__(self, info, active, now, offset):
        self.ident = (info.st_dev, info.st_ino)
        self.size, self.mtime = info.st_size, info.st_mtime_ns
        self.offset = offset
        self.pending = b""
        self.active = active
        self.changed_at = now


class Tailer:
    """Calls on_line(path, line) for every complete line (bytes, without its b"\\n") appended to a file under roots.

    pattern is matched against file names at any depth; no symlink below a root is followed. Every tick stats the files
    changed within active_window_s; the others only the scan every DISCOVER_S. A file is open only while it is read (an
    open handle on Windows keeps the CLI from renaming or deleting its log). One that shrinks is read again from 0."""

    def __init__(self, roots, pattern, active_window_s, on_line, clock=time.monotonic, stat=os.stat):
        self._roots = list(roots)
        self._pattern = pattern
        self._window = active_window_s
        self._on_line = on_line
        self._clock = clock
        self._stat = stat
        self._files = {}
        self._listed = set()  # directories listed at the last scan, or kept from an earlier one
        self._known = set()  # paths seen under them
        self._discover_at = None

    def stop(self):
        self._files = {}
        self._listed, self._known = set(), set()
        self._discover_at = None

    def poll_once(self):
        now = self._clock()
        seen = set()
        if self._discover_at is None or now >= self._discover_at:
            self._discover(now, seen)
            self._discover_at = now + DISCOVER_S
        for path, entry in list(self._files.items()):
            if entry.active and path not in seen:
                self._check(path, entry, now)

    def _discover(self, now, seen):
        found, listed, failed = {}, set(), set()  # found: path -> whether it appeared after an earlier scan
        for root in self._roots:
            self._scan(os.path.realpath(os.path.expanduser(root)), False, found, listed, failed)
        kept = lambda path: any(path == d or path.startswith(d + os.sep) for d in failed)  # noqa: E731
        self._listed = listed | {d for d in self._listed if kept(d)}
        self._known = set(found) | listed | failed | {p for p in self._known if kept(p)}
        for path in set(self._files) - set(found):
            if not kept(path):
                del self._files[path]
        for path, fresh in sorted(found.items()):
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
            self._files[path] = _File(info, active=fresh, now=now, offset=0 if fresh else info.st_size)

    def _appeared(self, directory, path):
        return directory in self._listed and path not in self._known

    def _scan(self, directory, fresh, found, listed, failed):
        try:
            entries = list(os.scandir(directory))
        except FileNotFoundError:  # listed and empty: what appears there later is new
            listed.add(directory)
            return
        except OSError:
            failed.add(directory)
            return
        listed.add(directory)
        for item in entries:
            if item.is_symlink() or item.is_junction():  # a Windows junction is no symlink to DirEntry
                continue
            appeared = fresh or self._appeared(directory, item.path)
            if item.is_dir(follow_symlinks=False):
                self._scan(item.path, appeared, found, listed, failed)
            elif item.is_file(follow_symlinks=False) and fnmatch.fnmatch(item.name, self._pattern):
                found[item.path] = appeared

    def _check(self, path, entry, now):
        try:
            info = self._stat(path)
        except OSError:
            del self._files[path]
            return
        if (info.st_dev, info.st_ino) != entry.ident:
            self._files[path] = _File(info, active=True, now=now, offset=info.st_size)
            return
        if info.st_size < entry.offset:
            entry.offset, entry.pending = 0, b""
        if (info.st_size, info.st_mtime_ns) != (entry.size, entry.mtime):
            entry.size, entry.mtime = info.st_size, info.st_mtime_ns
            entry.active, entry.changed_at = True, now
        elif entry.active and now - entry.changed_at >= self._window:
            entry.active = False
        if entry.active and info.st_size > entry.offset:
            self._read(path, entry, info.st_size)

    def _read(self, path, entry, size):
        try:
            handle = os.fdopen(open_private_file(path, os.O_RDONLY), "rb")
        except OSError:
            return
        with handle:
            opened = os.fstat(handle.fileno())
            if (opened.st_dev, opened.st_ino) != entry.ident:
                return
            handle.seek(entry.offset)
            data = handle.read(size - entry.offset)
        entry.offset += len(data)
        *lines, entry.pending = (entry.pending + data).split(b"\n")
        for line in lines:
            self._on_line(path, line)
