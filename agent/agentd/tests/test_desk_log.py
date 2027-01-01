"""character.desk_log: its rows across a restart, the running span's heartbeat, retention and reset."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import support  # noqa: F401 - the import path
from character.desk_log import TICK, DeskLog
from infra import plugins
from infra.store import DataLifecycle, open_store


class DeskLogTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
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
        self.desk.count('pat')
        self.at += 8 * 86400
        self.desk.count('pinch')
        self.assertEqual(len(self.rows()), 2)
        self.keep = 7 * 86400
        self.at += 3600
        self.desk.count('drag')
        self.assertEqual([row[0] for row in self.rows()], ['pinch', 'drag'])
        self.desk.visible(True)
        DataLifecycle([self.desk.db]).clear()
        self.assertEqual(self.rows(), [])
        self.at += TICK
        self.desk.tick()
        self.assertEqual(self.rows(), [('visible', self.at, self.at)])

    def test_a_touch_after_the_running_span_is_deleted_is_not_taken_for_it(self):
        for deleted in ('by age', 'by a reset'):
            with self.subTest(deleted=deleted):
                self.keep, self.desk = 7 * 86400, self.open()
                self.desk.visible(True)
                self.at += 8 * 86400
                if deleted == 'by a reset':
                    DataLifecycle([self.desk.db]).clear()
                self.desk.count('pat')
                touched = self.at
                self.at += TICK
                self.desk.tick()
                self.assertEqual(self.rows(), [('pat', touched, None), ('visible', self.at, self.at)])
                DataLifecycle([self.desk.db]).clear()

    def test_with_the_daily_brief_off_the_rows_are_kept_until_their_retention(self):
        began = self.at
        with patch.dict(plugins.resolved, daily_brief=False):
            self.desk.count('pat')
            self.desk.visible(True)
            self.at += TICK
            self.desk.tick()
            self.assertEqual(self.rows(), [('pat', began, None), ('visible', began, self.at)])
            self.desk.visible(False)
            self.keep = 7 * 86400
            self.at += 8 * 86400
            self.desk.tick()
            self.assertEqual(self.rows(), [])
