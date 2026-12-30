"""The TTS engine interface: SpeechRelay asks an engine for each clause and relays what its stream yields. An engine has
synthesize_clause(ClauseRequest) -> ClauseStream and health() -> (ok, the failure code when not ok).

Threads, not asyncio: the relay runs one worker thread per utterance and cuts a stream by closing it."""
from dataclasses import dataclass
import http.client
import threading
from typing import Iterator

from infra.platform import interrupt_socket
from voice.reasons_generated import BAD_STREAM, UNREACHABLE

CHUNK = 1 << 14


@dataclass(frozen=True)
class EngineInfo:
    """What the code around a provider's engine asks of it."""
    local: bool = False  # runs as a process on this machine, so it may synthesize ahead of the reply
    model: str | None = None  # the model store it runs from: "gsv_base", "breeze_models" or None
    languages: tuple[str, ...] | None = None  # the languages it speaks, of a voice and of a text; None: any
    breeze: bool = False  # Breeze: speaks from the user's reference clips, takes grouped clauses
    reads_english: bool = False  # reads English words in a Chinese line itself; else they are rewritten in Chinese


ENGINE_INFO = {
    "gsv_cpp": EngineInfo(local=True, model="gsv_base", languages=("zh", "en", "ja")),
    "breeze_cpp": EngineInfo(local=True, model="breeze_models", languages=("zh", "en"), breeze=True,
                             reads_english=True),
    "breeze_api": EngineInfo(languages=("zh", "en"), breeze=True, reads_english=True),
    "gsv_api": EngineInfo(),
    "openai_speech": EngineInfo(reads_english=True),
    "recorded": EngineInfo(local=True),  # voice.own_sounds: clauses whose audio is at hand
}


@dataclass(frozen=True)
class ClauseRequest:
    text: str
    voice: str | None  # the TTS voice of the character on screen
    language: str | None
    ids: dict  # session_epoch, turn_id, speech_id
    v2: dict  # the clause fields of speech.begin (utterance_id, clause_id, ...); empty for a test, which no renderer reads
    expires_at_ms: int  # until then the engine may get ready
    tuning: dict  # the character's voice tuning request fields
    text_language: str | None = None  # the language the text is written in; None is the voice's
    character: str | None = None  # the id of the character it is spoken for, whose interface voice record an engine reads
    package: str | None = None  # the id of the package whose voice model speaks it; None for a user's voice
    emotion: str | None = None  # the clause's emotion marker (brain.markers.EMOTIONS); None for none


@dataclass(frozen=True)
class AudioChunk:
    pcm: bytes  # s16le mono
    sample_rate: int


class EngineError(Exception):
    """The clause failed; code is the speech.failed reason (unreachable, bad_stream, http_<status>)."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def audio_block(response):
    data = response.read1(CHUNK)
    if not data and response.length:  # read1 does not report a short Content-Length body
        raise http.client.IncompleteRead(b"", response.length)
    return data


def pcm_chunks(response, rate):
    """Whole s16le mono samples, even when a read ends between the two bytes of one."""
    kind = (response.getheader("Content-Type") or "").partition(";")[0].strip().lower()
    if kind.startswith("text/") or kind == "application/json" or kind.endswith("+json"):
        raise EngineError(BAD_STREAM)
    odd = b""
    while data := audio_block(response):
        data = odd + data
        end = len(data) & ~1
        odd = data[end:]
        if end:
            yield AudioChunk(data[:end], rate)
    if odd:
        raise EngineError(BAD_STREAM)


class ClauseStream(Iterator[AudioChunk]):
    """One clause's output; next() raises EngineError when the clause fails."""

    def close(self):
        """Thread-safe; a next() blocked on the engine then returns at once and the stream yields no more.
        True when the stream had begun, False when it had not: its thread then sees the close at its next check."""
        raise NotImplementedError


class SocketStream(ClauseStream):
    """A clause read from a socket, which close() shuts down from another thread. A subclass gives _next(), the next
    item, and _end(error), called when it raised; both run on the reading thread."""
    LOST = UNREACHABLE  # the reason when the connection fails

    def __init__(self):
        self._lock = threading.Lock()
        self._closed = False
        self._busy = False  # a next() is under way
        self._conn = None
        self._response = None  # owns the socket for a body ended by closing the connection
        self._sock = None  # the connected socket close() shuts down; None while starting or connecting

    def __next__(self):
        with self._lock:
            if self._closed:
                raise StopIteration
            self._busy = True
        try:
            return self._next()
        except (OSError, http.client.HTTPException) as e:
            self._end(e)
            if self._closed:  # close() interrupted the read
                raise StopIteration from None
            raise EngineError(self.LOST if isinstance(e, OSError) else BAD_STREAM) from e
        except BaseException as e:
            self._end(e)
            raise
        finally:
            with self._lock:
                self._busy = False
                closed = self._closed
            if closed:
                self._release()

    def _end(self, error):
        pass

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

    def _attach(self, sock):
        """The socket close() shuts down from now on; False once closed."""
        with self._lock:
            self._sock = sock
            return not self._closed

    def _use(self, conn):
        """conn is the stream's connection from now on; the one before is closed."""
        with self._lock:
            previous, self._conn = self._conn, conn
        if previous is not None:
            previous.close()

    def _close_conn(self):
        self._attach(None)
        self._use(None)

    def _release(self):
        try:
            if self._response is not None:
                self._response.close()
        finally:
            self._close_conn()
