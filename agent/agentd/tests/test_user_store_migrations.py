"""agentd.sqlite's PRAGMA user_version: open_store creates, adopts, migrates forward and refuses a newer store."""
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra import store  # noqa: E402
from infra.errors_generated import ERRORS  # noqa: E402
from infra.store import open_store  # noqa: E402


def user_version(path):
    with closing(sqlite3.connect(path)) as db:
        return db.execute("PRAGMA user_version").fetchone()[0]


class UserStoreMigrationsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "agentd.sqlite"

    def test_a_new_store_is_at_version_1(self):
        open_store(self.path).close()
        self.assertEqual(user_version(self.path), 1)

    def test_a_store_from_before_versions_is_recorded_as_1_with_its_rows(self):
        # What a build before user_version left: today's tables, user_version 0.
        with closing(sqlite3.connect(self.path)) as db, db:
            for statement in store.SCHEMA:
                db.execute(statement)
            db.execute("INSERT INTO memory_settings VALUES ('kept', 'yes')")
        self.assertEqual(user_version(self.path), 0)
        with closing(open_store(self.path)) as db:
            self.assertEqual(db.execute("SELECT value FROM memory_settings WHERE key='kept'").fetchall(), [("yes",)])
        self.assertEqual(user_version(self.path), 1)

    def test_a_store_at_version_1_runs_a_later_migration(self):
        with closing(open_store(self.path)) as db, db:
            db.execute("INSERT INTO memory_settings VALUES ('kept', 'yes')")

        def to_2(db):
            db.execute("ALTER TABLE memory_settings ADD COLUMN note TEXT NOT NULL DEFAULT 'migrated'")

        with patch.object(store, "MIGRATIONS", (to_2,)), patch.object(store, "USER_VERSION", 2):
            with closing(open_store(self.path)) as db:
                self.assertEqual(db.execute("SELECT value, note FROM memory_settings").fetchall(), [("yes", "migrated")])
        self.assertEqual(user_version(self.path), 2)

    def test_a_store_from_a_newer_version_is_refused_untouched(self):
        open_store(self.path).close()
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("PRAGMA user_version = 2")
        before = self.path.read_bytes()
        with self.assertRaises(store.NewerStoreError) as raised:
            open_store(self.path)
        self.assertIn(raised.exception.code, ERRORS)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(user_version(self.path), 2)


if __name__ == "__main__":
    unittest.main()
