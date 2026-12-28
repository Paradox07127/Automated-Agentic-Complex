"""live/desktop.py and live/intent.py on text as long as a page or a paste may be; what an act may do is in test_character_agent_interactions."""
import time
import unittest

import support  # noqa: F401
from live import desktop, intent


class LongTextTest(unittest.TestCase):
    def test_every_reading_of_a_request_or_a_window_stays_linear_on_a_long_text(self):
        n = 50000
        for text in ("Click Cancel " * (n // 13), "点" * n, "a" * n, "x" + " " * n + "x", "，" * n, '"' + "x " * (n // 2), "等等，" * (n // 3), "don't look at the " * (n // 18), "不" * n):
            view = desktop.View(tree="0 window App\n\t1 button " + text, elements=[dict(element_id="0", role="AXWindow"), dict(element_id="1", role="AXButton")])
            for name, read in (("no_view", lambda: intent.no_view(text)), ("stops", lambda: intent.stops(text)),
                               ("described", lambda: desktop.described(view, dict(action="press", element_id="1")))):
                start = time.process_time()
                read()
                self.assertLess(time.process_time() - start, 1, (name, text[:20]))


if __name__ == "__main__":
    unittest.main()
