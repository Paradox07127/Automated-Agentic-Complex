"""agentd.sqlite's PRAGMA user_version: open_store creates, adopts and refuses a newer store."""
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra import store  # noqa: E402
from infra.errors_generated import ERRORS  # noqa: E402
from infra.store import open_store  # noqa: E402


# The two tables version 2 changed, as version 1 created them.
V1_COMMITMENTS = ("CREATE TABLE commitments (id TEXT PRIMARY KEY, text TEXT NOT NULL, due_at REAL,"
                  " state TEXT NOT NULL, created_at REAL NOT NULL, created_line TEXT, delivered_line TEXT,"
                  " updated_at REAL NOT NULL, revision INTEGER NOT NULL DEFAULT 1, repeat TEXT, trigger TEXT, seen_at REAL,"
                  " series_at REAL)")
V1_MODEL_USAGE = ("CREATE TABLE model_usage (id INTEGER PRIMARY KEY, day TEXT NOT NULL, model TEXT NOT NULL,"
                  " call TEXT NOT NULL, calls INTEGER NOT NULL, input_tokens INTEGER NOT NULL,"
                  " cache_creation_input_tokens INTEGER NOT NULL, cache_read_input_tokens INTEGER NOT NULL,"
                  " output_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, incomplete INTEGER NOT NULL DEFAULT 0,"
                  " failed INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0, local INTEGER NOT NULL DEFAULT 0,"
                  " channel_json TEXT NOT NULL DEFAULT '{}', UNIQUE(day, model, call))")


def columns(db, table):
    return {row[1] for row in db.execute(f"PRAGMA table_info({table})")}


def user_version(path):
    with closing(sqlite3.connect(path)) as db:
        return db.execute("PRAGMA user_version").fetchone()[0]


class UserStoreMigrationsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "agentd.sqlite"

    def test_the_user_store_syncs_every_commit_and_a_derived_store_does_not(self):
        with closing(open_store(self.path)) as db:
            self.assertEqual(db.execute("PRAGMA synchronous").fetchone()[0], 2)
        with closing(store.open_derived(Path(self.tmp.name) / "derived.sqlite", 1)) as db:
            self.assertEqual(db.execute("PRAGMA synchronous").fetchone()[0], 1)

    def test_a_store_from_before_versions_moves_up_with_its_rows(self):
        # What a build before user_version left: version 1's tables, user_version 0.
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(V1_COMMITMENTS)
            db.execute(V1_MODEL_USAGE)
            db.execute("CREATE TABLE memory_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execute("INSERT INTO memory_settings VALUES ('kept', 'yes')")
        self.assertEqual(user_version(self.path), 0)
        with closing(open_store(self.path)) as db:
            self.assertEqual(db.execute("SELECT value FROM memory_settings WHERE key='kept'").fetchall(), [("yes",)])
            self.assertIn("handled_at", columns(db, "commitments"))
        self.assertEqual(user_version(self.path), store.USER_VERSION)

    def test_a_version_1_store_gains_the_handled_mark_and_loses_the_unread_usage_columns(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(V1_COMMITMENTS)
            db.execute(V1_MODEL_USAGE)
            db.execute("INSERT INTO commitments (id, text, due_at, state, created_at, updated_at)"
                       " VALUES ('c1', '喝水', 1.0, 'fulfilled', 1.0, 2.0)")
            db.execute("INSERT INTO model_usage (day, model, call, calls, input_tokens, cache_creation_input_tokens,"
                       " cache_read_input_tokens, output_tokens, cost_usd, failed, local)"
                       " VALUES ('2026-12-11', 'm', 'mouth', 3, 1, 0, 0, 2, 0.5, 1, 0)")
            db.execute("PRAGMA user_version = 1")
        with closing(open_store(self.path)) as db:
            self.assertEqual(db.execute("SELECT state, handled_at FROM commitments").fetchall(), [("fulfilled", None)])
            self.assertEqual(db.execute("SELECT calls, cost_usd FROM model_usage").fetchall(), [(3, 0.5)])
            self.assertFalse({"incomplete", "failed", "cancelled", "local"} & columns(db, "model_usage"))
        self.assertEqual(user_version(self.path), 2)

    def test_a_store_from_a_newer_version_is_refused_untouched(self):
        open_store(self.path).close()
        with closing(sqlite3.connect(self.path)) as db:
            db.execute(f"PRAGMA user_version = {store.USER_VERSION + 1}")
        before = self.path.read_bytes()
        with self.assertRaises(store.NewerStoreError) as raised:
            open_store(self.path)
        self.assertIn(raised.exception.code, ERRORS)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(user_version(self.path), store.USER_VERSION + 1)

    def test_open_derived_opens_a_corrupt_or_cut_file_whole_and_caps_wal(self):
        """A file cut at every page and its log cut at every frame, as a kill or a full disk can leave them, or not a
        database at all: what opens reads clean and holds whole commits only, or starts over empty."""
        written = Path(self.tmp.name) / "written.sqlite"
        db = store.open_derived(written, 3)
        db.execute("CREATE TABLE probe (x TEXT)")
        commits = [0]
        for n, rows in enumerate((40, 1, 25, 60, 3)):
            with db:
                db.executemany("INSERT INTO probe VALUES (?)", [(f"{n}-{i}" * 30,) for i in range(rows)])
            commits.append(commits[-1] + rows)
            if n == 1:
                db.execute("PRAGMA wal_checkpoint(TRUNCATE)")  # the rest stays in the log
        page = db.execute("PRAGMA page_size").fetchone()[0]
        files = written.read_bytes(), Path(f"{written}-wal").read_bytes()  # as they are while agentd runs
        db.close()
        frame = 24 + page
        cases = [("not a database", b"not a sqlite database at all" * 100, b"stale wal")]
        cases += [(f"file cut at {n}", files[0][:n], files[1]) for n in (*range(0, len(files[0]), page), 99, page + 7)]
        cases += [(f"log cut at {n}", files[0], files[1][:n])
                  for n in (*range(32, len(files[1]) + 1, frame), 0, 20, 32 + frame + 100)]
        for name, data, wal in cases:
            with self.subTest(name, cases=len(cases)):
                derived = Path(self.tmp.name) / f"{name}.sqlite"
                derived.write_bytes(data)
                Path(f"{derived}-wal").write_bytes(wal)
                Path(f"{derived}-shm").write_bytes(b"stale shm")
                with closing(store.open_derived(derived, 3)) as db:
                    self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0], "ok")
                    self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 3)
                    self.assertEqual(db.execute("PRAGMA journal_size_limit").fetchone()[0], 67108864)
                    db.execute("CREATE TABLE IF NOT EXISTS probe (x TEXT)")
                    self.assertIn(db.execute("SELECT COUNT(*) FROM probe").fetchone()[0], commits)
                    db.execute("INSERT INTO probe VALUES ('next')")
                    db.commit()

    def test_idle_checkpoint_handles_sqlite_full_without_raising(self):
        from unittest import mock
        with closing(open_store(self.path)) as db:
            db._written_at = 0.0
            db._checkpoint_at = None
            err = sqlite3.OperationalError("database or disk is full")
            err.sqlite_errorcode = sqlite3.SQLITE_FULL
            with mock.patch.object(db, "_checkpoint_wal", side_effect=err), \
                    mock.patch.object(db, "_schedule_checkpoint") as sched:
                db._idle_checkpoint()
                sched.assert_called_once_with(300)

    def test_a_checkpoint_a_reader_blocks_is_retried_until_the_deleted_text_is_off_disk(self):
        marker = "wal-marker-" + "5e17c0" * 8
        wal = Path(f"{self.path}-wal")
        for retry in ("idle", "close"):
            with self.subTest(retry=retry):
                db = open_store(self.path)
                db.execute("PRAGMA busy_timeout=50")
                db.execute("INSERT INTO memory_settings VALUES ('note', ?)", (marker,))
                db.commit()
                reader = sqlite3.connect(self.path)
                reader.execute("BEGIN")
                reader.execute("SELECT COUNT(*) FROM memory_settings").fetchone()  # its snapshot holds the marker
                db.execute("DELETE FROM memory_settings")
                db.commit()
                self.assertFalse(store.checkpoint(types.SimpleNamespace(db=db, lock=db._idle_lock)))
                self.assertTrue(marker.encode() in wal.read_bytes(), "the reader did not block the checkpoint")
                reader.close()
                if retry == "idle":
                    db._idle_checkpoint()  # what the checkpoint thread runs once the retry falls due
                    other = None
                else:
                    other = sqlite3.connect(self.path)  # db is not the last connection, so SQLite keeps the -wal
                    other.execute("SELECT 1").fetchone()
                    db.close()
                self.assertFalse(marker.encode() in (wal.read_bytes() if wal.exists() else b""), "left in the -wal")
                self.assertFalse(marker.encode() in self.path.read_bytes(), "left in the main file")
                for connection in (db, other):
                    if connection is not None:
                        connection.close()

    def test_open_derived_leaves_a_locked_or_unreadable_file_as_it_is(self):
        path = Path(self.tmp.name) / "derived.sqlite"
        with closing(store.open_derived(path, 1)) as db:
            db.execute("CREATE TABLE kept (x TEXT)")
            db.execute("INSERT INTO kept VALUES ('昨天的记录')")
            db.commit()
        connect = sqlite3.connect
        locker = connect(path)
        locker.execute("PRAGMA locking_mode=EXCLUSIVE")
        locker.execute("BEGIN EXCLUSIVE")
        with mock.patch.object(store.sqlite3, "connect", lambda *a, **k: connect(*a, **{**k, "timeout": 0.05})):
            with self.assertRaises(sqlite3.OperationalError):
                store.open_derived(path, 1)
        locker.close()
        io_error = sqlite3.OperationalError("disk I/O error")
        io_error.sqlite_errorcode = sqlite3.SQLITE_IOERR_READ
        with mock.patch.object(store.sqlite3, "connect", side_effect=io_error):
            with self.assertRaises(sqlite3.OperationalError):
                store.open_derived(path, 1)
        with closing(store.open_derived(path, 1)) as db:
            self.assertEqual(db.execute("SELECT x FROM kept").fetchall(), [("昨天的记录",)])


if __name__ == "__main__":
    unittest.main()
