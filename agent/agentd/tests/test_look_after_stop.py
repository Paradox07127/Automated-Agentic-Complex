"""A stop takes back the picture its line asked for, wherever the stop lands: no upload after it is accepted."""
from pathlib import Path
import threading
import unittest
from unittest.mock import patch

from support import budget_store, wait_for
import test_capture
import test_guide


class LookAfterStopTest(test_guide.GuideTurnTest):
    def capture(self):
        blacklist = test_guide.Blacklist(test_guide.deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.server.capture = test_guide.CaptureManager(self.server.feed, blacklist, lambda: {**test_capture.CODE, "pid": 7},
                                                        None, budget_store(self), vision=test_capture.FakeVision())
        return self.server.capture

    def upload(self, capture, request_id):
        return capture.image(request_id, capture.observation(request_id)["window_id"], test_capture.png())[0]

    def test_a_stop_that_lands_while_an_asked_look_is_requested_withdraws_it(self):
        server, capture, asked, stops = self.server, self.capture(), [], []
        server._controls_target = lambda window: None
        real = capture.look

        def look(*args, **options):
            status, looked = real(*args, **options)
            stop = threading.Thread(target=server.cancel_turn, args=("stop",))
            stop.start()
            stops.append(stop)
            stop.join(0.05)  # the stop waits for the turn lock the request is made under
            asked.append(looked.get("request_id"))
            return status, looked

        with patch.object(capture, "look", look):
            self.assertEqual(self.request("POST", "/say", {"text": "这个怎么弄", "look": True})[0], 202)
            self.assertTrue(wait_for(lambda: asked, 5))
            for stop in stops:
                stop.join(5)
            self.assertTrue(wait_for(lambda: not server._live_lines, 5))
        self.assertEqual(self.upload(capture, asked[0]), 404)


def load_tests(loader, tests, pattern):  # the case here, not the ones GuideTurnTest brings along
    return unittest.TestSuite(LookAfterStopTest(name) for name in loader.getTestCaseNames(LookAfterStopTest)
                              if name not in loader.getTestCaseNames(test_guide.GuideTurnTest))
