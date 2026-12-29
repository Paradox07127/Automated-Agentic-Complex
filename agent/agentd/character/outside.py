"""What programs that control her hear of her, and the one that holds her: she does nothing of her own while it stays connected."""
from contextlib import contextmanager

from character.feed import Feed


class Outside:
    def __init__(self):
        self.feed = Feed()  # carries no word of a chat, no window and no mood
        self._streams, self._holder = set(), None  # under feed.cv
        self.dance = None  # the id of the dance a program asked for, until it is over

    def held(self):
        return self._holder is not None

    @contextmanager
    def listening(self, hold):
        """(the seq the stream starts after, whether it is over), or None when another program holds her."""
        stream = object()
        with self.feed.cv:
            taken = hold and self.held()
            if not taken:
                self._streams.add(stream)
                if hold:
                    self._holder = stream
                    self.publish("held", on=True)
                seq = self.feed.seq
        if taken:
            yield None
            return
        try:
            yield seq, lambda: stream not in self._streams
        finally:
            self._drop({stream})

    def end(self):
        with self.feed.cv:
            streams = set(self._streams)
        self._drop(streams)
        self.publish("over")  # a stream looks whether it is over only once something comes; none is left to tell this

    def release(self):
        self._drop({self._holder})

    def _drop(self, streams):
        with self.feed.cv:
            self._streams -= streams
            freed = self.held() and self._holder in streams
            if freed:
                self._holder = None
        if freed:
            self.publish("held", on=False)

    def dance_told(self, dance_id, phase, reason=None):
        if phase != "running" and self.dance == dance_id:
            self.dance = None
        self.publish("danced", dance_id=dance_id, phase=phase, reason=reason)

    def publish(self, event, **data):
        self.feed.publish(event, data)
