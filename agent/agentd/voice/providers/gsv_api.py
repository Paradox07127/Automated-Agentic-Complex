"""A GPT-SoVITS /tts service as a TTS engine: GPT-SoVITS's api_v2, gsv.cpp's gsv_server and gsv_mlx_server all take
POST <url>/tts. Each clause sets the character's weights when they changed, then streams a WAV whose PCM is passed on
as it comes; no timing marks, so the renderer moves her mouth by loudness."""
import http.client
import json
import struct
import threading
import time
from urllib.parse import quote

from infra.platform import interrupt_socket
from voice.providers.base import AudioChunk, ClauseStream, EngineError
from voice.providers.gsv_cpp import TUNING, WAV_HEADER
from voice.reasons_generated import BAD_STREAM, UNREACHABLE
from voice.speech import CUT_POLL, auth_headers, connect, read_capped

STREAM_S = 120  # seconds without a byte from the service before its stream counts as lost; a weights switch loads models
HEALTH_S = 3.0
CHUNK = 1 << 14
LANGUAGES = ("zh", "ja")  # the text languages /tts is asked for
RATES = range(8000, 192001)  # sample rates a header may name
REQUIRED = ("gpt_weights", "sovits_weights", "ref_audio_path")


def usable(record):
    """Whether a character's gsv_api voice record names the weights and the reference clip /tts needs."""
    return record is not None and all(record[key] for key in REQUIRED)


def pcm_chunks(response, rate):
    """response's body as AudioChunks of whole s16le mono samples at rate."""
    odd = b""
    while True:
        data = response.read1(CHUNK)
        if not data:
            if response.length:  # a Content-Length body that ended early
                raise http.client.IncompleteRead(b"", response.length)
            return
        data, odd = odd + data, b""
        if len(data) % 2:
            data, odd = data[:-1], data[-1:]
        if data:
            yield AudioChunk(data, rate)


def _status(conn, base, token, path):
    conn.request("GET", f"{base}{path}", headers=auth_headers(token))
    response = conn.getresponse()
    read_capped(response)
    return response.status


class GsvApiEngine:
    kind, provider, wire_provider = "remote", "gsv_api", "gsv-api"

    def __init__(self, endpoint, voice_of):
        """endpoint: the SpeechRelay, whose address, token and ensurer are read at each use; voice_of: a character id
        -> her gsv_api voice record, None without one."""
        self.endpoint, self.voice_of = endpoint, voice_of
        self.weights = {}  # "gpt" | "sovits" -> what the service was last set to; the service keeps them globally

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def health(self):
        """GET /control without a command, which api_v2 and gsv_server answer 400; gsv_mlx_server has no /control and
        answers 404, so then GET /health. Any check forgets the weights: a restarted service, which a new connection
        per request does not reveal, runs its own."""
        self.weights.clear()
        return self._health()

    def _health(self):
        endpoint = self.endpoint
        conn = connect(endpoint.scheme, endpoint.host, endpoint.port, HEALTH_S)
        try:
            status = _status(conn, endpoint.base, endpoint.token, "/control")
            if status == 404:
                status = _status(conn, endpoint.base, endpoint.token, "/health")
                return (True, None) if status == 200 else (False, f"http_{status}")
            return (True, None) if status in (200, 400) else (False, f"http_{status}")
        except OSError:
            return False, UNREACHABLE
        except http.client.HTTPException:
            return False, "bad_response"
        finally:
            conn.close()


class HttpStream(ClauseStream):
    """One clause's requests to the relay's service, each on a new connection; a service that cannot be reached is
    started through the relay's ensurer and asked once more. _exchange() makes the requests and returns the clause's
    AudioChunks, an empty iterator when closed first."""

    def __init__(self, endpoint, expires_at_ms):
        self.endpoint, self.expires_at_ms = endpoint, expires_at_ms
        self._lock = threading.Lock()
        self._closed = False
        self._busy = False  # a next() is under way
        self._conn = None
        self._response = None  # the last response, which holds the socket once the service ends its body by closing
        self._sock = None  # the connected socket close() shuts down
        self._chunks = None  # the clause's AudioChunks once requested

    def __next__(self):
        with self._lock:
            if self._closed:
                raise StopIteration
            self._busy = True
        try:
            if self._chunks is None:
                self._chunks = self._ensured()
            return next(self._chunks)
        except (OSError, http.client.HTTPException) as e:
            if self._closed:  # close() interrupted the read; a chunked body then ends incomplete
                raise StopIteration from None
            raise EngineError(UNREACHABLE if isinstance(e, OSError) else BAD_STREAM) from e
        finally:
            with self._lock:
                self._busy = False
                closed = self._closed
            if closed:
                self._release()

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

    def _release(self):
        with self._lock:
            conn, self._conn = self._conn, None
            response, self._response = self._response, None
        if response is not None:
            response.close()
        if conn is not None:
            conn.close()

    def _attach(self, sock):
        """The socket close() shuts down from now on: False once closed."""
        with self._lock:
            self._sock = sock
            return not self._closed

    def _send(self, method, path, body=None):
        """The response to one request on a new connection, None when closed first."""
        endpoint = self.endpoint
        conn = endpoint._connection(endpoint.scheme, endpoint.host, endpoint.port)
        with self._lock:
            if self._closed:
                return None
            previous, self._conn = self._conn, conn
        if previous is not None:
            previous.close()
        conn.connect()
        conn.sock.settimeout(STREAM_S)
        if not self._attach(conn.sock):
            return None
        headers = auth_headers(endpoint.token)
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn.request(method, f"{endpoint.base}{path}", body, headers)
        response = conn.getresponse()
        with self._lock:
            self._response = response
        return response

    def _ensured(self):
        ensurer = self.endpoint.ensurer
        for retried in (False, True):
            try:
                return self._exchange()
            except OSError:
                if retried or ensurer is None or self._closed:
                    raise
                self._attach(None)  # close() leaves an ensuring stream to the closed check after it
                ensurer.request()
                deadline = time.monotonic() + min(60.0, self.expires_at_ms / 1000 - time.time())
                while True:
                    step = min(CUT_POLL, max(0.0, deadline - time.monotonic()))
                    waited = time.monotonic()
                    ready = ensurer.wait_ready(step)
                    if self._closed:
                        return iter(())
                    if ready:
                        break
                    # wait_ready answers False before its timeout only once the ensure ended without ready.
                    if time.monotonic() >= deadline or time.monotonic() - waited < step / 2:
                        raise

    def _exchange(self):
        raise NotImplementedError


class _Stream(HttpStream):
    def __init__(self, engine, request):
        super().__init__(engine.endpoint, request.expires_at_ms)
        self.engine, self.request = engine, request

    def _exchange(self):
        request, engine = self.request, self.engine
        record = None if request.character is None else engine.voice_of(request.character)
        if not usable(record):
            raise EngineError("no_api_voice")
        try:
            for kind in ("gpt", "sovits"):
                weights = record[f"{kind}_weights"]
                if engine.weights.get(kind) == weights:
                    continue
                response = self._send("GET", f"/set_{kind}_weights?weights_path={quote(weights, safe='')}")
                if response is None:
                    return iter(())
                read_capped(response)
                if response.status != 200:
                    raise EngineError(f"http_{response.status}")
                engine.weights[kind] = weights
            overrides = request.tuning.get("inference_overrides", {})
            # gsv.cpp and gsv_mlx_server stream on `stream`, api_v2 on `streaming_mode`; each ignores the other.
            body = {"text": request.text,
                    "text_lang": request.text_language if request.text_language in LANGUAGES else record["prompt_lang"],
                    "ref_audio_path": record["ref_audio_path"], "prompt_text": record["prompt_text"],
                    "prompt_lang": record["prompt_lang"], "media_type": "wav", "stream": True, "streaming_mode": True,
                    **{key: overrides[key] for key in TUNING if key in overrides}}
            response = self._send("POST", "/tts", json.dumps(body).encode())
        except OSError:
            engine.weights.clear()  # a service that comes back has loaded its own weights
            raise
        if response is None:
            return iter(())
        if response.status != 200:
            engine.weights.clear()  # the service may have restarted with its own
            raise EngineError(f"http_{response.status}")
        header = b""
        while len(header) < WAV_HEADER:
            data = response.read1(WAV_HEADER - len(header))
            if not data:
                raise EngineError(BAD_STREAM)
            header += data
        # A streamed header's lengths are placeholders (api_v2 writes them for no frames), so only its format counts.
        _, pcm, channels, rate, _, _, bits = struct.unpack("<IHHIIHH", header[16:36])
        if header[:4] != b"RIFF" or header[8:16] != b"WAVEfmt " or header[36:40] != b"data" \
                or (pcm, channels, bits) != (1, 1, 16) or rate not in RATES:
            raise EngineError(BAD_STREAM)
        return pcm_chunks(response, rate)
