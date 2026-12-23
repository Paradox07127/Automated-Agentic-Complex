"""An OpenAI-compatible speech service (Kokoro-FastAPI and the like) as a TTS engine."""
import http.client
import json

from voice.providers.base import EngineError
from voice.providers.gsv_api import HttpStream, pcm_chunks
from voice.providers.local_engine import HEALTH_S
from voice.reasons_generated import BAD_STREAM, UNSUPPORTED_NO_OPENAI_VOICE
from voice.speech import connect, get, probe, read_capped

LIST_S = 10.0  # seconds for GET /v1/audio/voices
NOT_AUDIO = ("text/", "application/json")  # Content-Types of a page or an error in place of the speech
SAMPLE_RATE = 24000  # OpenAI's response_format pcm: 24 kHz s16le mono


def usable(record):
    """Whether a character's openai_speech voice record names a voice."""
    return record is not None and bool(record["voice"])


def voices(at):
    """The voice names of the service at the Endpoint or relay at, as GET /v1/audio/voices answers them ({"voices":
    [...]}, Kokoro-FastAPI's shape); [] when that fails or answers another shape."""
    conn = connect(at, LIST_S)
    try:
        response = get(conn, at, "/v1/audio/voices")
        listed = json.loads(read_capped(response)) if response.status == 200 else None
    except (OSError, ValueError, http.client.HTTPException):
        return []
    finally:
        conn.close()
    names = listed.get("voices") if isinstance(listed, dict) else None
    return names if isinstance(names, list) and all(isinstance(name, str) for name in names) else []


class OpenAiSpeechEngine:
    kind, provider, wire_provider = "remote", "openai_speech", "openai-speech"

    def __init__(self, endpoint, voice_of):
        """endpoint: the SpeechRelay; voice_of: a character id -> her openai_speech voice record, None without one."""
        self.endpoint, self.voice_of = endpoint, voice_of

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def health(self):
        return probe(self.endpoint, "/v1/models", HEALTH_S)


class _Stream(HttpStream):
    def __init__(self, engine, request):
        super().__init__(engine.endpoint, request.expires_at_ms)
        self.engine, self.request = engine, request

    def _exchange(self):
        request = self.request
        record = None if request.character is None else self.engine.voice_of(request.character)
        if not usable(record):
            raise EngineError(UNSUPPORTED_NO_OPENAI_VOICE)
        body = {"model": record["model"], "input": request.text, "voice": record["voice"], "response_format": "pcm",
                "stream": True}
        response = self._send("POST", "/v1/audio/speech", json.dumps(body).encode())
        if response is None:
            return None
        if (response.getheader("Content-Type") or "").startswith(NOT_AUDIO):
            raise EngineError(BAD_STREAM)
        return pcm_chunks(response, SAMPLE_RATE)
