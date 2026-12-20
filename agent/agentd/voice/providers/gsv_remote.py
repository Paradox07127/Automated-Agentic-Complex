"""The self-hosted GPT-SoVITS service as a TTS engine: POST <tts_url>/speech_stream, its C2 lines passed on as they come."""
import http.client
import json

from voice.packs import LANGUAGES as PACK_LANGUAGES
from voice.providers.base import C2Line, EngineError
from voice.providers.gsv_api import HttpStream
from voice.reasons_generated import BAD_STREAM
from voice.speech import auth_headers, probe

HEALTH_S = 3.0  # seconds for GET <tts_url>/health


class GsvRemoteEngine:
    kind, provider, wire_provider = "remote", "gsv_remote", "remote-ws"

    def __init__(self, endpoint):
        """endpoint: the SpeechRelay. Its scheme, host, port, base, token and ensurer are read at each use, as voice
        packs, tuning and the speech routes change them; connections come from its _connection()."""
        self.endpoint = endpoint
        self._registry = None  # (token, the voices the service lists as installed) until the next health()

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def health(self):
        """GET <tts_url>/health: (True, None) on 200, else (False, http_<status> | unreachable | bad_response). Any
        check forgets the voices the service listed, which a voice pack install changes."""
        self._registry = None
        return probe(self.endpoint, "/health", HEALTH_S)

    def registry(self, token):
        """The voices GET /health lists as installed, {} when it lists none; asked again only after health() or with
        another token."""
        cached = self._registry
        if cached is not None and cached[0] == token:
            return cached[1]
        endpoint = self.endpoint
        conn = endpoint._connection(endpoint.scheme, endpoint.host, endpoint.port)
        try:
            conn.request("GET", f"{endpoint.base}/health", headers=auth_headers(token))
            response = conn.getresponse()
            registry = json.loads(response.read()).get("registry") if response.status == 200 else None
        except (ValueError, AttributeError, http.client.HTTPException):
            return {}
        finally:
            conn.close()
        registry = registry if isinstance(registry, dict) else {}
        self._registry = token, registry
        return registry


class _Stream(HttpStream):
    def __init__(self, engine, request):
        super().__init__(engine.endpoint, request.expires_at_ms)
        self.engine = engine
        self.fields = {"character": request.voice, "language": request.language, "text": request.text,
                       "accelerated": True, **request.tuning, **request.ids, **(request.v2 or {}),
                       "expires_at_ms": request.expires_at_ms}
        # The service reads text in the voice's language and takes no other; a reply in another language a voice
        # pack can have asks for the voice in that one where the service has it.
        self.other = request.text_language \
            if request.text_language in PACK_LANGUAGES and request.text_language != request.language else None

    def _exchange(self):
        # Over ssh -L a stopped ws TTS shows up as a dropped connection after connect() succeeded.
        response = self._send("POST", "/speech_stream", self._body(self.endpoint.token))
        if response is None:
            return iter(())
        if response.status != 200:
            raise EngineError(f"http_{response.status}")
        return _lines(response)

    def _body(self, token):
        """The speech_stream body: in the reply's language when the service has the voice and profile in it, without
        the reference clip chosen in her own language; else in her own."""
        fields = self.fields
        if self.other is not None:
            profile = fields.get("model_profile")
            if f"{fields['character']}:{self.other}" + (f"@{profile}" if profile else "") in self.engine.registry(token):
                fields = {**{k: v for k, v in fields.items() if k != "reference_id"}, "language": self.other}
        return json.dumps(fields).encode()


def _lines(response):
    """The C2Lines of response's body, one JSON object a line; EngineError bad_stream for a line that is none."""
    for line in response:
        try:
            yield C2Line(json.loads(line))
        except ValueError as e:
            raise EngineError(BAD_STREAM) from e
