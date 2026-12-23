"""A GPT-SoVITS /tts service as a TTS engine: GPT-SoVITS's api_v2, gsv.cpp's gsv_server and gsv_mlx_server."""
import http.client
import json
from urllib.parse import quote

from voice.providers.base import AudioChunk, EngineError, SocketStream
from voice.providers.gsv_cpp import read_wav_header
from voice.providers.local_engine import CHUNK, HEALTH_S, STREAM_S
from voice.reasons_generated import BAD_STREAM, UNREACHABLE
from voice.speech import CONNECT_S, auth_headers, connect, get, read_capped, with_ensurer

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


class GsvApiEngine:
    kind, provider, wire_provider = "remote", "gsv_api", "gsv-api"

    def __init__(self, endpoint, voice_of):
        """endpoint: the SpeechRelay; voice_of: a character id -> her gsv_api voice record, None without one."""
        self.endpoint, self.voice_of = endpoint, voice_of
        self.weights = {}  # "gpt" | "sovits" -> what the service was last set to; the service keeps them globally

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def health(self):
        """GET /control without a command, which api_v2 and gsv_server answer 400; gsv_mlx_server has no /control, so
        then GET /health. Any check forgets the weights: a restarted service runs its own."""
        self.weights.clear()
        conn = connect(self.endpoint, HEALTH_S)
        try:
            response, healthy = get(conn, self.endpoint, "/control"), (200, 400)
            if response.status == 404:
                read_capped(response)
                response, healthy = get(conn, self.endpoint, "/health"), (200,)
            return (True, None) if response.status in healthy else (False, f"http_{response.status}")
        except OSError:
            return False, UNREACHABLE
        except http.client.HTTPException:
            return False, "bad_response"
        finally:
            conn.close()


class HttpStream(SocketStream):
    """One clause's requests to the relay's service, each on a new connection. _exchange() makes them and returns the
    clause's AudioChunks, None when closed first."""

    def __init__(self, endpoint, expires_at_ms):
        super().__init__()
        self.endpoint, self.expires_at_ms = endpoint, expires_at_ms
        self._response = None  # the last response, which holds the socket once the service ends its body by closing
        self._chunks = None  # the clause's AudioChunks once requested

    def _next(self):
        if self._chunks is None:
            # close() leaves an ensuring stream to the closed check after it.
            self._chunks = with_ensurer(self.endpoint.ensurer, self.expires_at_ms, lambda: self._closed,
                                        self._exchange, lambda: self._attach(None)) or iter(())
        return next(self._chunks)

    def _release(self):
        if self._response is not None:
            self._response.close()
        self._use(None)

    def _send(self, method, path, body=None):
        """The response to one request on a new connection, None when closed first; EngineError http_<status> for any
        status but 200."""
        conn = connect(self.endpoint, CONNECT_S)
        self._use(conn)
        conn.connect()
        conn.sock.settimeout(STREAM_S)
        if not self._attach(conn.sock):
            return None
        headers = auth_headers(self.endpoint.token)
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn.request(method, f"{self.endpoint.base}{path}", body, headers)
        self._response = response = conn.getresponse()
        if response.status != 200:
            raise EngineError(f"http_{response.status}")
        return response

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
                    return None
                read_capped(response)
                engine.weights[kind] = weights
            overrides = request.tuning.get("inference_overrides", {})
            # gsv.cpp and gsv_mlx_server stream on `stream`, api_v2 on `streaming_mode`; each ignores the other.
            body = {"text": request.text,
                    "text_lang": request.text_language if request.text_language in LANGUAGES else record["prompt_lang"],
                    "ref_audio_path": record["ref_audio_path"], "prompt_text": record["prompt_text"],
                    "prompt_lang": record["prompt_lang"], "media_type": "wav", "stream": True, "streaming_mode": True,
                    **overrides}
            response = self._send("POST", "/tts", json.dumps(body).encode())
        except (OSError, EngineError):
            engine.weights.clear()  # the service may have restarted with its own
            raise
        if response is None:
            return None
        # A streamed header's lengths are placeholders (api_v2 writes them for no frames), so only its format counts.
        _, pcm, channels, rate, _, _, bits = read_wav_header(response)
        if (pcm, channels, bits) != (1, 1, 16) or rate not in RATES:
            raise EngineError(BAD_STREAM)
        return pcm_chunks(response, rate)
