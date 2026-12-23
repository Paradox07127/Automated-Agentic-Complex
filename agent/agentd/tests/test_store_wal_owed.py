from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra import store  # noqa: E402


class WalRetryExtraTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "agentd.db"

    def test_a_wal_a_run_left_with_deleted_text_is_truncated_after_the_next_open(self):
        marker = "relaunch-marker-" + "a1" * 20
        db = store.open_store(self.path)
        self.addCleanup(db.close)
        db.execute("PRAGMA busy_timeout=50")
        db.execute("INSERT INTO memory_settings VALUES ('note', ?)", (marker,))
        db.commit()
        reader = sqlite3.connect(self.path)
        reader.execute("BEGIN")
        reader.execute("SELECT COUNT(*) FROM memory_settings").fetchone()
        db.execute("DELETE FROM memory_settings")
        db.commit()
        self.assertFalse(store.checkpoint(types.SimpleNamespace(db=db, lock=db._idle_lock)))
        reader.close()
        # the run quits here, before the retry and without closing the store (daemon main never closes it)
        copy = Path(self.tmp.name) / "next" / "agentd.db"
        copy.parent.mkdir()
        for suffix in ("", "-wal"):
            shutil.copy(f"{self.path}{suffix}", f"{copy}{suffix}")
        self.assertIn(marker.encode(), Path(f"{copy}-wal").read_bytes())
        again = store.open_store(copy)
        self.addCleanup(again.close)
        again._idle_checkpoint()  # what the checkpoint thread runs 30 s after the next launch
        wal = Path(f"{copy}-wal")
        self.assertNotIn(marker.encode(), wal.read_bytes() if wal.exists() else b"", "left in the -wal after relaunch")

    def test_a_retry_a_reader_still_blocks_is_armed_again(self):
        db = store.open_store(self.path)
        self.addCleanup(db.close)
        db.execute("PRAGMA busy_timeout=50")
        db.execute("INSERT INTO memory_settings VALUES ('note', 'x')")
        db.commit()
        reader = sqlite3.connect(self.path)
        self.addCleanup(reader.close)
        reader.execute("BEGIN")
        reader.execute("SELECT COUNT(*) FROM memory_settings").fetchone()
        db.execute("DELETE FROM memory_settings")
        db.commit()
        self.assertFalse(db.truncate_wal())
        with mock.patch.object(store.checkpoints, "schedule") as schedule:
            db._idle_checkpoint()
        schedule.assert_called_once_with(db, 300)
        self.assertTrue(db._wal_owed)

    def test_a_close_whose_retry_fails_still_closes_without_raising(self):
        db = store.open_derived(Path(self.tmp.name) / "d.sqlite", 1)
        db._wal_owed = True
        with mock.patch.object(store.IdleConnection, "_checkpoint_wal", side_effect=sqlite3.OperationalError("disk I/O error")):
            db.close()
        with self.assertRaises(sqlite3.ProgrammingError):
            db.execute("SELECT 1")


if __name__ == "__main__":
    unittest.main()
