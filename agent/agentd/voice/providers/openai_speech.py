"""An OpenAI-compatible speech service (Kokoro-FastAPI and the like) as a TTS engine: POST <url>/v1/audio/speech for
streamed raw PCM, passed on as it comes; no timing marks, so the renderer moves her mouth by loudness."""
import http.client
import json

from voice.providers.base import EngineError
from voice.providers.gsv_api import HttpStream, pcm_chunks
from voice.reasons_generated import BAD_STREAM, UNREACHABLE
from voice.speech import auth_headers, connect, endpoint as parse_endpoint, port

HEALTH_S = 3.0
LIST_S = 10.0  # seconds for GET /v1/audio/voices
LIST_BYTES = 1 << 20  # a longer voice list is taken as none
NOT_AUDIO = ("text/", "application/json")  # Content-Types of a page or an error in place of the speech
SAMPLE_RATE = 24000  # OpenAI's response_format pcm: 24 kHz s16le mono


def usable(record):
    """Whether a character's openai_speech voice record names a voice."""
    return record is not None and bool(record["voice"])


def voices(url, token):
    """The service's voice names, as GET <url>/v1/audio/voices answers them ({"voices": [...]}, Kokoro-FastAPI's
    shape); [] when that fails, answers another shape or more than LIST_BYTES."""
    try:
        parts = parse_endpoint(url)
        conn = connect(parts.scheme, parts.hostname, port(parts), LIST_S)
    except ValueError:
        return []
    try:
        conn.request("GET", f"{parts.path.rstrip('/')}/v1/audio/voices", headers=auth_headers(token))
        response = conn.getresponse()
        raw = response.read(LIST_BYTES + 1) if response.status == 200 else b""
        listed = json.loads(raw) if raw and len(raw) <= LIST_BYTES else None
    except (OSError, ValueError, http.client.HTTPException):
        return []
    finally:
        conn.close()
    names = listed.get("voices") if isinstance(listed, dict) else None
    return names if isinstance(names, list) and all(isinstance(name, str) for name in names) else []


class OpenAiSpeechEngine:
    kind, provider, wire_provider = "remote", "openai_speech", "openai-speech"

    def __init__(self, endpoint, voice_of):
        """endpoint: the SpeechRelay, whose address, token and ensurer are read at each use; voice_of: a character id
        -> her openai_speech voice record, None without one."""
        self.endpoint, self.voice_of = endpoint, voice_of

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def health(self):
        """GET /v1/models: (True, None) on 200, its body left unread."""
        endpoint = self.endpoint
        conn = connect(endpoint.scheme, endpoint.host, endpoint.port, HEALTH_S)
        try:
            conn.request("GET", f"{endpoint.base}/v1/models", headers=auth_headers(endpoint.token))
            response = conn.getresponse()
            return (True, None) if response.status == 200 else (False, f"http_{response.status}")
        except OSError:
            return False, UNREACHABLE
        except http.client.HTTPException:
            return False, "bad_response"
        finally:
            conn.close()


class _Stream(HttpStream):
    def __init__(self, engine, request):
        super().__init__(engine.endpoint, request.expires_at_ms)
        self.engine, self.request = engine, request

    def _exchange(self):
        request = self.request
        record = None if request.character is None else self.engine.voice_of(request.character)
        if not usable(record):
            raise EngineError("no_openai_voice")
        body = {"model": record["model"], "input": request.text, "voice": record["voice"], "response_format": "pcm",
                "stream": True}
        response = self._send("POST", "/v1/audio/speech", json.dumps(body).encode())
        if response is None:
            return iter(())
        if response.status != 200:
            raise EngineError(f"http_{response.status}")
        if (response.getheader("Content-Type") or "").startswith(NOT_AUDIO):
            raise EngineError(BAD_STREAM)
        return pcm_chunks(response, SAMPLE_RATE)
