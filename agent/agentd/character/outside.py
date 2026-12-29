"""What programs that control her hear of her, and the one that holds her: she does nothing of her own while it stays connected."""
from collections import deque
from contextlib import contextmanager
import secrets
import threading

from character.feed import Feed


class Outside:
    def __init__(self):
        self.feed = Feed()  # carries no word of a chat, no window and no mood
        self._streams, self._holder = set(), None  # under feed.cv
        self.lock = threading.Lock()  # of the dance and the face
        self.dance = None  # the id of the dance a program asked for, until it is over
        self._over = deque(maxlen=8)  # the last dances whose end was told
        self._sent_at = None  # (her body_state as the dance was sent to play,), None before
        self.face = {}  # "expression" or "gaze" -> (what a program set, the time.monotonic() it is over)

    def held(self):
        return self._holder is not None

    @contextmanager
    def listening(self, hold, visible):
        """(why it may not hold her or None, the seq the stream starts after, whether it is over). visible: callable -> whether she is
        shown; hiding her says so before it calls release()."""
        stream = object()
        with self.feed.cv:
            refused = None if not hold else "hidden" if not visible() else "held_by_other" if self.held() else None
            if refused is None:
                self._streams.add(stream)
                if hold:
                    self._holder = stream
                    self.publish("held", on=True)
                seq = self.feed.seq
        if refused is not None:
            yield refused, None, None
            return
        try:
            yield None, seq, lambda: stream not in self._streams
        finally:
            self._drop({stream})

    def end(self):
        with self.feed.cv:
            self._drop(set(self._streams))
        self.publish("over")  # a stream looks whether it is over only once something comes; none is left to tell this

    def release(self):
        with self.feed.cv:
            self._drop({self._holder})

    def _drop(self, streams):
        with self.feed.cv:
            self._streams -= streams
            if self.held() and self._holder in streams:
                self._holder = None
                self.publish("held", on=False)

    def begin_dance(self, body_state):
        """The id of a dance that may now be made, or None while there is another. One whose end was never told is over once a report
        that came after it was sent shows her not dancing."""
        with self.lock:
            body = body_state.read()[0]
            over = self._sent_at is not None and body is not None and body is not self._sent_at[0] and not body["user_dances"]
            if self.dance is not None and not over:
                return None
            self.dance, self._sent_at = "d-" + secrets.token_hex(6), None
            return self.dance

    def send_dance(self, dance_id, body_state):
        """Whether it may still play."""
        with self.lock:
            if self.dance != dance_id:
                return False
            self._sent_at = body_state.read()[:1]
            return True

    def drop_dance(self):
        """The id of the dance there was, or None."""
        with self.lock:
            dance_id, self.dance = self.dance, None
            return dance_id

    def dance_told(self, dance_id, phase, reason=None):
        """An end is told once."""
        with self.lock:
            if phase != "running":
                if dance_id in self._over:
                    return
                self._over.append(dance_id)
                if self.dance == dance_id:
                    self.dance = None
        self.publish("danced", dance_id=dance_id, phase=phase, reason=reason)

    def publish(self, event, **data):
        self.feed.publish(event, data)
