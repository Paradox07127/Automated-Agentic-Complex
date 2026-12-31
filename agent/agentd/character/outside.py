"""What programs that control her hear of her, and the one that holds her: she does nothing of her own while it stays connected."""
from collections import deque
from contextlib import contextmanager
import secrets
import threading

from character.feed import Feed


class Outside:
    def __init__(self):
        self.feed = Feed()  # carries no word of a chat, no window and no mood
        self._sockets, self._holder = set(), None  # under feed.cv
        self.changed = lambda: None  # called once a program begins or ends to hold her, outside feed.cv
        self.lock = threading.Lock()  # of the dance and the face
        self.dance = None  # the id of the dance a program asked for, until it is over
        self._over = deque(maxlen=8)  # the last dances whose end was told
        self._sent_at = None  # (her body_state as the dance was sent to play,), None before
        self.face = {}  # "expression" or "gaze" -> (what a program set, the time.monotonic() it is over)

    def held(self):
        return self._holder is not None

    @contextmanager
    def connected(self, socket):
        """The seq its events start after. It holds her no more once this ends."""
        with self.feed.cv:
            self._sockets.add(socket)
            seq = self.feed.seq
        try:
            yield seq
        finally:
            with self.feed.cv:
                self._sockets.discard(socket)
            self.release(socket)

    def open(self, socket):
        return socket in self._sockets

    def hold(self, holder, visible):
        """Why it may not hold her, or None. visible: callable -> whether she is shown; hiding her says so before it calls release()."""
        with self.feed.cv:
            refused = "hidden" if not visible() else "held_by_other" if self._holder not in (None, holder) else None
            took = refused is None and self._holder is None
            if took:
                self._holder = holder
                self.publish("held", on=True)
        if took:
            self.changed()
        return refused

    def release(self, holder=None):
        """holder: only this one lets go; None: whoever holds her."""
        with self.feed.cv:
            let_go = self.held() and holder in (None, self._holder)
            if let_go:
                self._holder = None
                self.publish("held", on=False)
        if let_go:
            self.changed()

    def end(self):
        with self.feed.cv:
            self._sockets.clear()
        self.release()
        self.publish("over")  # a socket looks whether it is open only once something comes; none is left to tell this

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
