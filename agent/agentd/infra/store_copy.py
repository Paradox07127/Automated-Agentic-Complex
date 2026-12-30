"""The daily copy of agentd.sqlite, which takes the place of a damaged one at the start. What takes words out of the store takes
the copy with it, and so does what the user sets (infra.store.FORGETS and WISHES); the next tick makes a new one."""
from contextlib import closing, suppress
import logging
import os
import shutil
import sqlite3
import threading
import time

from fsutil import replace
from infra import paths
from infra.set_aside import move_aside
from infra.store import SUFFIXES, USER_VERSION, StoreConnection, drop_copies, journal, sound, stale, unfinished

LOG = logging.getLogger(__name__)
RESTORED = "restored_from"  # in memory_settings: when the copy that took the store's place was made, until the user is told
EVERY = 86400  # seconds
RETRY = 3600  # seconds after a copy that was not made
PAGES = 512  # of a step, for which the live connection's other users wait
PAUSE = .002  # seconds between steps, for them to go on
ROOM = 64 << 20  # bytes a copy leaves free on the disk


class Stopped(Exception):
    pass


def _drop(names):
    """What cannot go now stays for the next time."""
    for name in names:
        with suppress(OSError):
            name.unlink(missing_ok=True)


class StoreCopy:
    def __init__(self, db, record):
        """record: ErrorLog.record."""
        self.db, self.record, self.copy = db, record, paths.daily_copy(db.path.parent)
        self.retry_at = 0.0  # time.monotonic()
        self.stopping, self.thread = threading.Event(), None

    def tick(self):
        if self.thread is not None and self.thread.is_alive():
            return
        if stale(self.copy).exists():
            with self.db.lock:
                if drop_copies(self.db.path):  # a new copy would go with the next try
                    return
        try:
            age = time.time() - self.copy.stat().st_mtime
        except FileNotFoundError:
            age = EVERY
        if not 0 <= age < EVERY and time.monotonic() >= self.retry_at:
            self.thread = threading.Thread(target=self._run, name="store-copy", daemon=True)
            self.thread.start()

    def close(self, timeout):
        self.stopping.set()
        if self.thread is not None:
            self.thread.join(timeout)

    def _run(self):
        with self.db.lock:
            if self.db.in_transaction:  # it may be taking words out: the next tick
                return
            forgot = self.db.forgot
        try:
            self._make(forgot)
        except Stopped:
            pass
        except (sqlite3.Error, OSError) as error:
            if self.db.forgot != forgot:  # which took the unfinished copy: the next tick
                return
            self.retry_at = time.monotonic() + RETRY
            LOG.warning("no copy of agentd.sqlite was made: %s", error)
            self.record("store_copy_failed", f"no copy of agentd.sqlite: {error}", error=error)
        finally:
            _drop(unfinished(self.copy))

    def _go_on(self, *_):
        if self.stopping.wait(PAUSE):
            raise Stopped

    def _make(self, forgot):
        """forgot: db.forgot from before anything was read."""
        db, new = self.db, unfinished(self.copy)[0]
        size = sum(os.path.getsize(name) for name in (db.path, f"{db.path}-wal") if os.path.exists(name))
        if shutil.disk_usage(new.parent).free < size + ROOM:
            raise OSError("the disk has no room for it")
        _drop(unfinished(self.copy))
        os.close(os.open(new, os.O_CREAT | os.O_WRONLY, 0o600))  # sqlite keeps the mode of an empty file
        with closing(sqlite3.connect(new)) as made:
            # From the live connection, whose writes reach the copy too: one from any other would begin it again.
            db.backup(made, pages=PAGES, progress=self._go_on, sleep=.05)
            made.execute("PRAGMA journal_mode=DELETE")  # one file, without a -wal beside it
        if not sound(new):
            raise sqlite3.DatabaseError("agentd.sqlite is damaged")
        with db.lock:
            if db.forgot == forgot:
                replace(new, self.copy)
                db.copies_gone = db.damaged = False


def restore(state_dir, settle):
    """Puts the daily copy in the place of an agentd.sqlite that is damaged or gone: when that copy was made, None for nothing done.
    settle(db) changes the copy first. An end in between is taken up by the next start."""
    store, copy = paths.agentd_db(state_dir), paths.daily_copy(state_dir)
    _drop(unfinished(copy))
    if stale(copy).exists():
        drop_copies(store)
    if copy.exists() and journal(copy).exists():
        with suppress(sqlite3.DatabaseError), closing(sqlite3.connect(copy)) as db:  # usable() opens it read-only, which cannot roll it back
            db.execute("PRAGMA schema_version").fetchone()
    if not copy.exists() or store.exists() and store.stat().st_size and sound(store) or not usable(copy):
        return None
    with closing(sqlite3.connect(copy, factory=StoreConnection)) as db:
        with db:  # before settle, whose writes change the file's time; a start cut off after this one finds it here
            db.execute("INSERT OR IGNORE INTO memory_settings (key, value) VALUES (?, ?)", (RESTORED, repr(copy.stat().st_mtime)))
        made = float(db.execute("SELECT value FROM memory_settings WHERE key = ?", (RESTORED,)).fetchone()[0])
        settle(db)
    for suffix in SUFFIXES:  # the -wal too, which SQLite would read into the copy
        left = store.with_name(store.name + suffix)
        if left.exists():
            os.utime(move_aside(left))  # its days begin now
    replace(copy, store)
    LOG.warning("agentd.sqlite was damaged; it was set aside and the copy of %s took its place", time.strftime("%Y-%m-%d %H:%M", time.localtime(made)))
    return made


def usable(copy):
    """Whether there is a whole copy that this version reads, without words deleted since."""
    if not copy.exists() or stale(copy).exists() or not sound(copy):
        return False
    with closing(sqlite3.connect(copy)) as db:
        return 0 < db.execute("PRAGMA user_version").fetchone()[0] <= USER_VERSION
