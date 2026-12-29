import threading
import unittest

import support
from character.feed import Feed
from infra.shell_requests import ShellRequests


class ShellRequestsTest(unittest.TestCase):
    def test_a_long_wait_gets_its_receipt_after_many_that_nobody_answered(self):
        """The shell makes a dance for minutes; requests that run out meanwhile must not take its place."""
        feed, got = Feed(), []
        shell = ShellRequests(feed)
        waits = threading.Thread(target=lambda: got.append(shell.ask("dance", {}, 10)), daemon=True)
        waits.start()
        [asked] = support.until(self, lambda: list(feed.items))
        for _ in range(40):
            self.assertIsNone(shell.ask("looks", {}, 0))
        self.assertTrue(shell.receipt({"request_id": asked["data"]["request_id"], "ok": True}))
        waits.join(5)
        self.assertTrue(got[0]["ok"])
