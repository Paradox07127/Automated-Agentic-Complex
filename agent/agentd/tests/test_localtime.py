import os
import re
import sys
import time
import unittest
from pathlib import Path

import support  # noqa: F401
from infra.localtime import midnight, ms_between, wall

ROOT = Path(__file__).resolve().parents[1]
WALL = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$")
# error_record stamps UTC with Z; harness/transport.py still inlines wall().
OWN_FORMAT = {"infra/localtime.py", "daemon/error_record.py", "character_agent/harness/transport.py"}


class LocalTimeTest(unittest.TestCase):
    def zone(self, name):
        old = os.environ.get("TZ")

        def restore():
            if old is None:
                os.environ.pop("TZ", None)
            else:
                os.environ["TZ"] = old
            time.tzset()
        self.addCleanup(restore)
        os.environ["TZ"] = name
        time.tzset()

    def test_a_time_within_a_day_of_the_epoch_has_a_wall_time(self):
        self.assertRegex(wall(3600), WALL)

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_wall_is_local_iso_with_milliseconds_cut_and_the_offset(self):
        self.zone("Asia/Shanghai")
        self.assertEqual(wall(1760000000.25), "2025-10-09T16:53:20.250+08:00")
        self.assertEqual(wall(3600.9996), "1970-01-01T09:00:00.999+08:00")
        self.zone("America/New_York")
        self.assertEqual(wall(0), "1969-12-31T19:00:00.000-05:00")
        self.assertRegex(wall(), WALL)

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_midnight_takes_the_offset_in_force_at_midnight(self):
        self.zone("America/New_York")
        # Noon EDT on the day DST began; that midnight was EST.
        self.assertEqual(midnight(1772985600.0), 1772946000.0)
        self.zone("Asia/Shanghai")
        self.assertEqual(midnight(1760000000.25), 1759939200.0)

    def test_ms_between_rounds_and_never_goes_negative(self):
        self.assertEqual(ms_between(1.0, 1.2346), 235)
        self.assertEqual(ms_between(2.0, 1.0), 0)

    def test_agentd_formats_wall_times_only_through_infra_localtime(self):
        bad = [str(p.relative_to(ROOT)) for p in sorted(ROOT.rglob("*.py"))
               if "tests" not in p.parts and p.relative_to(ROOT).as_posix() not in OWN_FORMAT
               and 'isoformat(timespec="milliseconds")' in p.read_text(encoding="utf-8")]
        self.assertEqual(bad, [], "use infra.localtime.wall")


if __name__ == "__main__":
    unittest.main()
