import datetime
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.reminder_offer import offer  # noqa: E402
from personal.commitments import parse_reminder  # noqa: E402

NOW = datetime.datetime(2026, 11, 2, 12).timestamp()


class ReminderOfferTest(unittest.TestCase):
    def test_daily_round_trip_before_and_after_nine(self):
        for hour, due_day in ((8, 2), (9, 3), (18, 3)):
            with self.subTest(hour=hour):
                now = datetime.datetime(2026, 11, 2, hour).timestamp()
                _, reply = offer('整理日报', '', now, repeat='daily')
                self.assertEqual(parse_reminder(reply, now),
                                 (datetime.datetime(2026, 11, due_day, 9).timestamp(), '整理日报', 'daily'))
