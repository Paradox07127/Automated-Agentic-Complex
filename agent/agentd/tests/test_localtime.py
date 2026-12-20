import os
import sys
import time
import unittest

import support  # noqa: F401
from infra.localtime import midnight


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

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_midnight_takes_the_offset_in_force_at_midnight(self):
        self.zone("America/New_York")
        # Noon EDT on the day DST began; that midnight was EST.
        self.assertEqual(midnight(1772985600.0), 1772946000.0)
        self.zone("Asia/Shanghai")
        self.assertEqual(midnight(1760000000.25), 1759939200.0)


if __name__ == "__main__":
    unittest.main()
