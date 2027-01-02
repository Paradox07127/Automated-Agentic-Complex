"""What the engines over a local server share: the server they last spoke to with the connection kept to it, the restart of one that hangs, and a stream's lifecycle."""
import logging
import threading
import time
from urllib.parse import urlsplit

from brain.egress import redact
from voice.providers.base import EngineError, SocketStream
from voice.providers.local_proc import FAILED, READY
from voice.reasons_generated import ENGINE_BROKE, ENGINE_NOT_READY
from voice.speech import CONNECT_S, CUT_POLL, connect

HEALTH_S = 3.0  # seconds for the server's GET /health
STREAM_S = 120  # seconds without a byte from the server before its stream counts as lost; a voice switch loads models
REASON_CHARS = 200  # characters of a refusal's body logged


class LocalEngine:
    """A subclass gives _forget(), which drops what it knows of a server it no longer speaks to."""
    kind = "local"

    def __init__(self, processes):
        self.processes = processes
        self._lock = threading.Lock()
        # Held by a stream from its first request to its end, so streams take turns on the server. _server and what
        # _forget() drops are read and written only under it.
        self._serial = threading.Lock()
        self._server = None  # (url, token, pid) of the server the fields below are about
        self._kept = None  # the connection requests to it reuse
        self._silent = 0.0  # seconds its streams waited in vain for audio since the last came, the cut ones too
        self._refused = None  # time.monotonic() of its first 409 since it last took a request

    def _attach(self, status):
        server = (status.url, status.token, status.server_pid)
        if server != self._server:
            self._drop()
            self._server = server
            self._silent, self._refused = 0.0, None
            self._forget()

    def _take_kept(self):
        with self._lock:
            kept, self._kept = self._kept, None
        return kept

    def _drop(self):
        kept = self._take_kept()
        if kept is not None:
            kept.close()

    def prepare(self, speaker, speaking):
        """Has the server that starts or runs do ahead what the first clause of speaker(), a ClauseRequest, would wait for, and
        while speaking() is false what later ones would."""

    def health(self):
        """(True, None) once the processes are ready; else engine_<their state>."""
        state = self.processes.status().state
        return (True, None) if state == READY else (False, f"engine_{state}")


class LocalStream(SocketStream):
    """A subclass gives _open(), the response it reads after its requests, None when closed first, and _read(), the
    next AudioChunk of it, StopIteration once it ended."""
    LOST = ENGINE_BROKE

    def __init__(self, engine, request):
        super().__init__()
        self.engine, self.request = engine, request
        self._opened = False
        self._tracked = False  # it counts among the engine's streams
        self._serialized = False  # it holds the engine's _serial
        self._waits = None  # time.monotonic() since which it waits for audio

    def _next(self):
        if not self._opened:
            self._response = self._open()
            self._opened = True
        chunk = self._read()
        self.engine.processes.heard = True
        return chunk

    def _end(self, error):
        if isinstance(error, TimeoutError) and self._serialized and not self._closed:
            # /health is not asked: both servers answer it ready while their synthesis stands still.
            self._hangs()
        self._unserialize(failed=isinstance(error, EngineError)
                          or not (self._closed or isinstance(error, StopIteration)))
        self._exit_activity()

    def _hangs(self):
        self.engine.processes.restart(self.engine._server[0])

    def _enter_activity(self):
        self._tracked = True
        self.engine.processes.stream(1)

    def _exit_activity(self):
        with self._lock:
            tracked, self._tracked = self._tracked, False
        if tracked:
            self.engine.processes.stream(-1)

    def _release(self):
        try:
            super()._release()
        finally:
            self._unserialize()
            self._exit_activity()

    def _serialize(self):
        """Takes the engine's _serial; False when closed first."""
        while not self.engine._serial.acquire(timeout=CUT_POLL):
            if self._closed:
                return False
        with self._lock:
            self._serialized = True
        return not self._closed

    def _unserialize(self, failed=False):
        """Gives the engine's _serial back, if this stream holds it, after _unserialized(failed)."""
        with self._lock:
            held, self._serialized = self._serialized, False
        if held:
            if (waits := self._waits) is not None:
                self.engine._silent += time.monotonic() - waits
            self._unserialized(failed)
            self.engine._serial.release()

    def _unserialized(self, failed):
        """What the stream leaves on the engine as it gives _serial back."""

    def _ready(self):
        """The processes' status once they are ready, None when closed first; EngineError when they failed or the
        clause expired first."""
        while True:
            status = self.engine.processes.wait_for(lambda s: s.state in (READY, FAILED), CUT_POLL)
            if self._closed:
                return None
            if status is not None and status.state == FAILED:
                raise EngineError(f"engine_failed:{status.reason}")
            if status is not None:
                return status
            if time.time() * 1000 >= self.request.expires_at_ms:
                raise EngineError(ENGINE_NOT_READY)

    def _connect(self, server):
        """A new connection to server as the stream's; False when closed first."""
        conn = connect(server, CONNECT_S)
        self._use(conn)
        conn.connect()
        # What the streams before waited in vain counts, or a hang would last while each line cuts the one before.
        conn.sock.settimeout(max(1.0, STREAM_S - self.engine._silent))
        return self._attach(conn.sock)

    def _heard(self):
        """Audio came."""
        if self.engine._silent:
            self.engine._silent = 0.0
            self._sock.settimeout(STREAM_S)

    def _refuses(self):
        """The server answered 409. One that has taken nothing for STREAM_S hangs in a stream that was cut."""
        now = time.monotonic()
        if self.engine._refused is None:
            self.engine._refused = now
        elif now - self.engine._refused >= STREAM_S:
            self._hangs()


def refused(server, method, path, status, body):
    """EngineError http_<status>, logged with the start of the reason server's body gives, on one line, credentials masked."""
    text = body[:4 * REASON_CHARS].decode("utf-8", "replace")
    if len(body) > 4 * REASON_CHARS:
        text = text.rsplit(None, 1)[0] if text.split() else ""  # a word the cut ends may be a key's first part, unmasked
    reason = " ".join(redact(text, contacts=False)[0].split())[:REASON_CHARS]
    logging.getLogger(__name__).warning("%s %s %s: http_%d %s", server, method, urlsplit(path).path, status, reason)
    return EngineError(f"http_{status}")
