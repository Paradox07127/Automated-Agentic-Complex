"""The companion feed (character.feed) as an open stream (api.handler's _pump) reads it."""
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from character.feed import Feed  # noqa: E402
import support  # noqa: E402

HEARTBEAT = b": heartbeat\n\n"


class Out:
    """A stream's socket: what the pump wrote, in order."""
    def __init__(self):
        self.lock, self.writes = threading.Lock(), []

    def write(self, data):
        with self.lock:
            self.writes.append(data)

    def flush(self):
        pass

    def text(self):
        with self.lock:
            return b"".join(self.writes).decode()

    def beats(self):
        with self.lock:
            return self.writes.count(HEARTBEAT)


class FeedTest(unittest.TestCase):
    def test_a_stream_whose_next_item_was_redacted_sleeps_and_then_gets_each_new_item_once(self):
        feed, stop = Feed(), threading.Event()
        feed.publish("line", {"text_delta": "已读"})
        feed.publish("line", {"text_delta": "清掉的"})
        feed.redact(lambda item: None if item["data"]["text_delta"] == "清掉的" else item)
        handler = Handler.__new__(Handler)
        handler.wfile = out = Out()
        thread = threading.Thread(target=handler._pump, args=(feed.since, feed.wait, 1, feed, stop.is_set), daemon=True)
        thread.start()
        self.addCleanup(thread.join, support.HANG)
        self.addCleanup(feed.publish, "line", {"text_delta": "醒"})
        self.addCleanup(stop.set)
        support.until(self, lambda: out.beats() >= 1)
        stop.wait(0.3)
        self.assertEqual(out.beats(), 1, "the stream spins on the redacted item instead of sleeping")
        feed.publish("line", {"text_delta": "新来的"})
        support.until(self, lambda: "新来的" in out.text())
        support.until(self, lambda: out.beats() >= 2)
        stop.wait(0.3)
        text = out.text()
        self.assertEqual((text.count("新来的"), "清掉的" in text, "已读" in text, out.beats()), (1, False, False, 2))


if __name__ == "__main__":
    unittest.main()
