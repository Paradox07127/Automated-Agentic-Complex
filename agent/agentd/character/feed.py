"""Companion feed: numbered announce / line / request events for the shell."""
from collections import deque
import secrets
import threading


class Feed:
    def __init__(self, size=256):
        self.cv = threading.Condition()
        self.items = deque(maxlen=size)
        self.seq = 0
        self.stream_epoch = secrets.token_hex(4)  # names this buffer in `<stream_epoch>-<seq>` cursors

    def publish(self, event, data):
        """event None: the item is {seq, data} with data kept as given (C2 speech lines carry their own seq)."""
        with self.cv:
            self.seq += 1
            item = ({"seq": self.seq, "data": data} if event is None
                    else {"seq": self.seq, "event": event, "data": {"seq": self.seq, **data}})
            self.items.append(item)
            self.cv.notify_all()
            return item

    def reset(self):
        """Every item dropped under a new stream_epoch; seq keeps counting for the streams still open."""
        with self.cv:
            self.items.clear()
            self.stream_epoch = secrets.token_hex(4)

    def discard(self, matches):
        """Remove replay items owned by a deleted turn and invalidate old cursors."""
        with self.cv:
            kept = [item for item in self.items if not matches(item)]
            if len(kept) != len(self.items):
                self.items.clear()
                self.items.extend(kept)
                self.stream_epoch = secrets.token_hex(4)
                self.cv.notify_all()

    def redact(self, change):
        """Each replay item replaced by change(item), dropped where that is None, under the same stream_epoch: what
        stays keeps its seq, so a stream still open reads on, to the end of a line it is showing."""
        with self.cv:
            kept = [new for new in map(change, self.items) if new is not None]
            self.items.clear()
            self.items.extend(kept)

    def stream_state(self):
        """{stream_epoch, oldest_seq, latest_seq}; oldest_seq is latest_seq + 1 when nothing is held."""
        with self.cv:
            return {"stream_epoch": self.stream_epoch,
                    "oldest_seq": self.items[0]["seq"] if self.items else self.seq + 1, "latest_seq": self.seq}

    def since(self, seq):
        with self.cv:
            return [item for item in self.items if item["seq"] > seq]

    def wait(self, seq, timeout):
        """Until an item after seq is held, at most timeout: one a redact dropped is not one to read."""
        with self.cv:
            if not self.items or self.items[-1]["seq"] <= seq:
                self.cv.wait(timeout)
