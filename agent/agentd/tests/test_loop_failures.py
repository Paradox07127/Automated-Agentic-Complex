import logging
import unittest

import support  # noqa: F401
from infra.loop_failures import LoopFailures

LOG = logging.getLogger("test_loop_failures")


def step(failures, site, fail):
    with failures(site):
        if fail:
            raise RuntimeError(site)


class LoopFailuresTest(unittest.TestCase):
    def test_a_site_logs_its_first_failure_then_none_until_it_succeeds(self):
        failures = LoopFailures(LOG)
        with self.assertLogs(LOG, logging.ERROR) as logged:
            for fail in (True, True, True, False, True):
                step(failures, "poll", fail)
            step(failures, "tick", True)
        self.assertEqual([record.getMessage() for record in logged.records],
                         ["poll failed; quiet until it succeeds"] * 2 + ["tick failed; quiet until it succeeds"])
        self.assertTrue(all(record.exc_info for record in logged.records))

    def test_a_success_logs_nothing(self):
        with self.assertNoLogs(LOG):
            step(LoopFailures(LOG), "poll", False)


if __name__ == "__main__":
    unittest.main()
