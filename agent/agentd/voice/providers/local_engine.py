"""What the engines over a local server share: counting the streams under way, the server they last spoke to with the
connection kept to it, a health that asks a server that went silent again, and a stream's lifecycle: taking turns on the
server, waiting for the processes to be ready, being closed from another thread, and how a failed read ends."""
import http.client
import logging
import threading
import time
from urllib.parse import urlsplit

from brain.egress import redact
from infra.platform import interrupt_socket
from voice.providers.base import ClauseStream, EngineError
from voice.providers.local_proc import FAILED, READY, health
from voice.reasons_generated import BAD_STREAM, UNREACHABLE
from voice.speech import CUT_POLL

HEALTH_S = 3.0  # seconds for the server's GET /health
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

    def _stream_entered(self):
        with self._lock:
            self._active += 1
            cb = self.on_activity
        if cb is not None:
            cb(True)

    def _stream_exited(self):
        with self._lock:
            self._active -= 1
            active = self._active > 0
            cb = self.on_activity
        if cb is not None:
            cb(active)

    def health(self):
        """(True, None) once the processes are ready; else engine_<their state>. After a request to the ready server
        timed out, engine_unresponsive until its /health answers ready again."""
        status = self.processes.status()
        if status.state != READY:
            return False, f"engine_{status.state}"
        with self._lock:
            silent = self._silent == status.url
        if silent:
            if not self._answers(health(status.url, status.token, HEALTH_S)):
                return False, "engine_unresponsive"
            with self._lock:
                if self._silent == status.url:
                    self._silent = None
        return True, None

    def _timed_out(self, url):
        with self._lock:
            self._silent = url


class LocalStream(ClauseStream):
    """A subclass gives _open(), the response it reads after its requests, None when closed first, and _read(), the
    next AudioChunk of it, StopIteration once it ended."""

    def __init__(self, engine, request):
        self.engine, self.request = engine, request
        self._lock = threading.Lock()
        self._closed = False
        self._busy = False  # a next() is under way
        self._opened = False
        self._conn = None
        self._sock = None  # the connected socket close() shuts down; None while starting or connecting
        self._response = None  # what _open() returned; None when closed before it
        self._url = None  # the ready server's URL once known
        self._tracked = False
        self._serialized = False  # it holds the engine's _serial

    def __next__(self):
        with self._lock:
            if self._closed:
                raise StopIteration
            self._busy = True
        try:
            if not self._opened:
                self._response = self._open()
                self._opened = True
            return self._read()
        except OSError as e:
            self._end(failed=not self._closed)
            if self._closed:  # close() interrupted the read
                raise StopIteration from None
            if isinstance(e, TimeoutError) and self._url is not None:
                self.engine._timed_out(self._url)
            raise EngineError(UNREACHABLE) from e
        except http.client.HTTPException as e:
            self._end(failed=not self._closed)
            if self._closed:
                raise StopIteration from None
            raise EngineError(BAD_STREAM) from e
        except BaseException as e:
            self._end(failed=isinstance(e, EngineError))
            raise
        finally:
            with self._lock:
                self._busy = False
                closed = self._closed
            if closed:
                self._release()

    def _end(self, failed):
        """The stream is over, failed or not."""
        self._unserialize(failed=failed)
        self._exit_activity()

    def _enter_activity(self):
        with self._lock:
            enter, self._tracked = not self._tracked, True
        if enter:
            self.engine._stream_entered()

    def _exit_activity(self):
        with self._lock:
            tracked = self._tracked
            self._tracked = False
        if tracked:
            self.engine._stream_exited()

    def close(self):
        with self._lock:
            self._closed = True
            sock, busy = self._sock, self._busy
        if not busy:
            self._release()
        elif sock is not None:
            try:
                interrupt_socket(sock)  # unblocks the reading next() at once
            except OSError:
                pass
        return sock is not None

    def _close_conn(self):
        with self._lock:
            conn, self._conn, self._sock = self._conn, None, None
        if conn is not None:
            conn.close()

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
        """Gives the engine's _serial back, if this stream holds it, after _unserialized(failed); failed: the stream
        failed."""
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


def refused(server, method, path, status, body):
    """EngineError http_<status>, logged with the start of the reason server's body gives, on one line, credentials masked."""
    text = body[:4 * REASON_CHARS].decode("utf-8", "replace")
    if len(body) > 4 * REASON_CHARS:
        text = text.rsplit(None, 1)[0] if text.split() else ""  # a word the cut ends may be a key's first part, unmasked
    reason = " ".join(redact(text, contacts=False)[0].split())[:REASON_CHARS]
    logging.getLogger(__name__).warning("%s %s %s: http_%d %s", server, method, urlsplit(path).path, status, reason)
    return EngineError(f"http_{status}")
