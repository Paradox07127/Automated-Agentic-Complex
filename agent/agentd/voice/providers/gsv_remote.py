"""The self-hosted GPT-SoVITS service as a TTS engine: POST <tts_url>/speech_stream, its C2 lines passed on as they come."""
import http.client
import json
import threading
import time

from infra.platform import interrupt_socket
from voice.packs import LANGUAGES as PACK_LANGUAGES
from voice.providers.base import C2Line, ClauseStream, EngineError
from voice.reasons_generated import BAD_STREAM, UNREACHABLE
from voice.speech import CUT_POLL, auth_headers, connect, health, request_stream

# Seconds without a byte from a connected TTS before its stream counts as lost.
STREAM_S = 120
HEALTH_S = 3.0  # seconds for GET <tts_url>/health


class GsvRemoteEngine:
    kind, provider, wire_provider = "remote", "gsv_remote", "remote-ws"

    def __init__(self, endpoint):
        """endpoint: the SpeechRelay. Its scheme, host, port, base, token and ensurer are read at each use, as voice
        packs, tuning and the speech routes change them; connections come from its _connection()."""
        self.endpoint = endpoint

    def synthesize_clause(self, request):
        return _Stream(self.endpoint, request)

    def health(self):
        """GET <tts_url>/health: (True, None) on 200, else (False, http_<status> | unreachable | bad_response)."""
        endpoint = self.endpoint
        conn = connect(endpoint.scheme, endpoint.host, endpoint.port, HEALTH_S)
        try:
            status = health(conn, endpoint.base, endpoint.token)
            return (True, None) if status == 200 else (False, f"http_{status}")
        except OSError:
            return False, UNREACHABLE
        except http.client.HTTPException:
            return False, "bad_response"
        finally:
            conn.close()


class _Stream(ClauseStream):
    def __init__(self, endpoint, request):
        self.endpoint = endpoint
        self.fields = {"character": request.voice, "language": request.language, "text": request.text,
                       "accelerated": True, **request.tuning, **request.ids, **(request.v2 or {}),
                       "expires_at_ms": request.expires_at_ms}
        # The service reads text in the voice's language and takes no other; a reply in another language a voice
        # pack can have asks for the voice in that one where the service has it.
        self.other = request.text_language \
            if request.text_language in PACK_LANGUAGES and request.text_language != request.language else None
        self.expires_at_ms = request.expires_at_ms
        self._lock = threading.Lock()
        self._closed = False
        self._busy = False  # a next() is under way
        self._conn = None
        self._sock = None  # the connected socket close() shuts down; None while connecting or ensuring
        self._lines = None  # the response's lines once posted

    def __next__(self):
        with self._lock:
            if self._closed:
                raise StopIteration
            self._busy = True
        try:
            if self._lines is None:
                self._lines = self._open()
            return C2Line(json.loads(next(self._lines)))
        except OSError as e:
            if self._closed:  # close() interrupted the read
                raise StopIteration from None
            raise EngineError(UNREACHABLE) from e
        except (ValueError, http.client.HTTPException) as e:
            raise EngineError(BAD_STREAM) from e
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
        if conn is not None:
            conn.close()

    def _connection(self):
        endpoint = self.endpoint
        conn = endpoint._connection(endpoint.scheme, endpoint.host, endpoint.port)
        with self._lock:
            self._conn = conn
        return conn

    def _attach(self, sock):
        """The socket close() shuts down from now on: False once closed."""
        with self._lock:
            self._sock = sock
            return not self._closed

    def _open(self):
        endpoint, token = self.endpoint, self.endpoint.token
        conn = self._connection()
        for retried in (False, True):
            try:
                body = self._body(token)
                conn.connect()
                conn.sock.settimeout(STREAM_S)
                if not self._attach(conn.sock):
                    return iter(())
                response = request_stream(conn, endpoint.base, token, body)
                break
            except OSError:
                # Over ssh -L a stopped ws TTS shows up here, after connect() succeeded, as a dropped connection.
                if retried or endpoint.ensurer is None or self._closed:
                    raise
                self._attach(None)  # close() leaves an ensuring stream to the closed check after it
                endpoint.ensurer.request()
                deadline = time.monotonic() + min(60.0, self.expires_at_ms / 1000 - time.time())
                while True:
                    step = min(CUT_POLL, max(0.0, deadline - time.monotonic()))
                    waited = time.monotonic()
                    ready = endpoint.ensurer.wait_ready(step)
                    if self._closed:
                        return iter(())
                    if ready:
                        break
                    # wait_ready answers False before its timeout only once the ensure ended without ready;
                    # half a step leaves room for timer slack.
                    if time.monotonic() >= deadline or time.monotonic() - waited < step / 2:
                        raise
                conn.close()
                conn = self._connection()
        if response.status != 200:
            raise EngineError(f"http_{response.status}")
        return iter(response)

    def _body(self, token):
        """The speech_stream body: in the reply's language when the service has the voice and profile in it, without
        the reference clip chosen in her own language; else in her own."""
        fields = self.fields
        if self.other is not None:
            profile = fields.get("model_profile")
            if f"{fields['character']}:{self.other}" + (f"@{profile}" if profile else "") in self._registry(token):
                fields = {**{k: v for k, v in fields.items() if k != "reference_id"}, "language": self.other}
        return json.dumps(fields).encode()

    def _registry(self, token):
        """The voices GET /health lists as installed; {} when it lists none."""
        endpoint = self.endpoint
        conn = endpoint._connection(endpoint.scheme, endpoint.host, endpoint.port)
        try:
            conn.request("GET", f"{endpoint.base}/health", headers=auth_headers(token))
            response = conn.getresponse()
            registry = json.loads(response.read()).get("registry") if response.status == 200 else None
        except (ValueError, AttributeError, http.client.HTTPException):
            registry = None
        finally:
            conn.close()
        return registry if isinstance(registry, dict) else {}
