from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import types
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra import store  # noqa: E402


class WalRetryExtraTest(unittest.TestCase):
    def test_a_wal_a_run_left_with_deleted_text_is_truncated_after_the_next_open(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        path = folder / "agentd.db"
        marker = "relaunch-marker-" + "a1" * 20
        db = store.open_store(path)
        self.addCleanup(db.close)
        db.execute("PRAGMA busy_timeout=50")
        db.execute("INSERT INTO memory_settings VALUES ('note', ?)", (marker,))
        db.commit()
        reader = sqlite3.connect(path)
        reader.execute("BEGIN")
        reader.execute("SELECT COUNT(*) FROM memory_settings").fetchone()
        db.execute("DELETE FROM memory_settings")
        db.commit()
        self.assertFalse(store.checkpoint(types.SimpleNamespace(db=db, lock=db._idle_lock)))
        reader.close()
        # the run quits here, before the retry and without closing the store (daemon main never closes it)
        copy = folder / "next" / "agentd.db"
        copy.parent.mkdir()
        for suffix in ("", "-wal"):
            shutil.copy(f"{path}{suffix}", f"{copy}{suffix}")
        self.assertIn(marker.encode(), Path(f"{copy}-wal").read_bytes())
        again = store.open_store(copy)
        self.addCleanup(again.close)
        again._idle_checkpoint()  # what the checkpoint thread runs 30 s after the next launch
        wal = Path(f"{copy}-wal")
        self.assertNotIn(marker.encode(), wal.read_bytes() if wal.exists() else b"", "left in the -wal after relaunch")



if __name__ == "__main__":
    unittest.main()
