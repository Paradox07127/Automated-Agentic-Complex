"""What the engines over a local server share: counting the streams under way, the server they last spoke to with the
connection kept to it, a health that asks a server that went silent again, and a stream's lifecycle."""
import logging
import threading
import time
from urllib.parse import urlsplit

from brain.egress import redact
from voice.providers.base import EngineError, SocketStream
from voice.providers.local_proc import FAILED, READY, health
from voice.speech import CONNECT_S, CUT_POLL, connect

HEALTH_S = 3.0  # seconds for the server's GET /health
STREAM_S = 120  # seconds without a byte from the server before its stream counts as lost; a voice switch loads models
CHUNK = 1 << 14
REASON_CHARS = 200  # characters of a refusal's body logged


class LocalEngine:
    """A subclass gives _answers(body), whether the server's /health body (None without one) says it is ready, and
    _forget(), which drops what it knows of a server it no longer speaks to."""
    kind = "local"
    on_activity = None  # callable(bool): whether a stream is under way, called as one starts and as the last ends

    def __init__(self, processes):
        self.processes = processes
        self._lock = threading.Lock()
        self._silent = None  # the URL of the ready server a request to which timed out, until its /health answers
        self._active = 0
        # Held by a stream from its first request to its end, so streams take turns on the server. _server and what
        # _forget() drops are read and written only under it.
        self._serial = threading.Lock()
        self._server = None  # (url, token, pid) of the server the fields below are about
        self._kept = None  # the connection requests to it reuse

    def _attach(self, status):
        server = (status.url, status.token, status.server_pid)
        if server != self._server:
            self._drop()
            self._server = server
            self._forget()

    def _take_kept(self):
        with self._lock:
            kept, self._kept = self._kept, None
        return kept

    def _drop(self):
        kept = self._take_kept()
        if kept is not None:
            kept.close()

    def _streams(self, change):
        """change: 1 as a stream starts, -1 as it ends."""
        with self._lock:
            self._active += change
            active = self._active > 0
        if self.on_activity is not None:
            self.on_activity(active)

    def health(self):
        """(True, None) once the processes are ready; else engine_<their state>. After a request to the ready server
        timed out, engine_unresponsive until its /health answers ready again."""
        status = self.processes.status()
        if status.state != READY:
            return False, f"engine_{status.state}"
        if self._silent == status.url:
            if not self._answers(health(status.url, status.token, HEALTH_S)):
                return False, "engine_unresponsive"
            self._silent = None
        return True, None


class LocalStream(SocketStream):
    """A subclass gives _open(), the response it reads after its requests, None when closed first, and _read(), the
    next AudioChunk of it, StopIteration once it ended."""

    def __init__(self, engine, request):
        super().__init__()
        self.engine, self.request = engine, request
        self._opened = False
        self._response = None  # what _open() returned; None when closed before it
        self._url = None  # the ready server's URL once known
        self._tracked = False  # it counts among the engine's streams
        self._serialized = False  # it holds the engine's _serial

    def _next(self):
        if not self._opened:
            self._response = self._open()
            self._opened = True
        return self._read()

    def _end(self, error):
        if isinstance(error, TimeoutError) and not self._closed:
            self.engine._silent = self._url
        self._unserialize(failed=isinstance(error, EngineError)
                          or not (self._closed or isinstance(error, StopIteration)))
        self._exit_activity()

    def _enter_activity(self):
        if not self._tracked:  # a stream asked once more after an ensure counts once
            self._tracked = True
            self.engine._streams(1)

    def _exit_activity(self):
        with self._lock:
            tracked, self._tracked = self._tracked, False
        if tracked:
            self.engine._streams(-1)

    def _release(self):
        self._close_conn()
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
            self._unserialized(failed)
            self.engine._serial.release()

    def _unserialized(self, failed):
        """What the stream leaves on the engine as it gives _serial back."""

    def _ready(self):
        """The processes' status once they are ready, None when closed first; EngineError when they failed or the
        clause expired first."""
        processes = self.engine.processes
        processes.start()
        while True:
            status = processes.wait_for(lambda s: s.state in (READY, FAILED), CUT_POLL)
            if self._closed:
                return None
            if status is not None and status.state == FAILED:
                raise EngineError(f"engine_failed:{status.reason}")
            if status is not None:
                return status
            if time.time() * 1000 >= self.request.expires_at_ms:
                raise EngineError("engine_not_ready")

    def _connect(self, server):
        """A new connection to server as the stream's; False when closed first."""
        conn = connect(server, CONNECT_S)
        self._use(conn)
        conn.connect()
        conn.sock.settimeout(STREAM_S)
        return self._attach(conn.sock)


def refused(server, method, path, status, body):
    """EngineError http_<status>, logged with the start of the reason server's body gives, on one line, credentials masked."""
    text = body[:4 * REASON_CHARS].decode("utf-8", "replace")
    if len(body) > 4 * REASON_CHARS:
        text = text.rsplit(None, 1)[0] if text.split() else ""  # a word the cut ends may be a key's first part, unmasked
    reason = " ".join(redact(text, contacts=False)[0].split())[:REASON_CHARS]
    logging.getLogger(__name__).warning("%s %s %s: http_%d %s", server, method, urlsplit(path).path, status, reason)
    return EngineError(f"http_{status}")
