"""character.desk_log: its rows across a restart, the running spans' heartbeat, retention and reset, and the edge parking
Spatial reports."""
from pathlib import Path
import tempfile
import unittest

import support  # noqa: F401
from character.desk_log import TICK, DeskLog
from infra.store import DataLifecycle, open_store


class DeskLogTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'agentd.sqlite'
        self.at = 1_000_000.0
        self.keep = None
        self.desk = self.open()

    def open(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        return DeskLog(db, clock=lambda: self.at, retention=lambda: self.keep)

    def rows(self):
        return self.desk.db.execute('SELECT kind,at,until FROM desk_log ORDER BY id').fetchall()

    def test_retention_and_reset_delete_the_rows(self):
        self.desk.count('wheel')
        self.at += 8 * 86400
        self.desk.count('pinch')
        self.assertEqual(len(self.rows()), 2)
        self.keep = 7 * 86400
        self.at += 3600
        self.desk.count('drag')
        self.assertEqual([row[0] for row in self.rows()], ['pinch', 'drag'])
        self.desk.span('edge', True)
        DataLifecycle([self.desk.db]).clear()
        self.assertEqual(self.rows(), [])
        self.at += TICK
        self.desk.tick()
        self.assertEqual(self.rows(), [('edge', self.at, self.at)])

    def test_a_span_running_through_a_reset_starts_again_a_tick_after_it(self):
        self.desk.span('visible', True)
        self.desk.span('edge', True)
        self.at += 1
        self.desk.reset(DataLifecycle([self.desk.db]).clear)
        self.assertEqual((self.rows(), self.desk.running()), ([], set()))
        self.desk.span('edge', False)
        self.desk.tick()
        self.assertEqual(self.rows(), [])
        self.at += TICK
        self.desk.tick()
        self.assertEqual(self.rows(), [('visible', self.at, self.at)])


if __name__ == '__main__':
    unittest.main()
