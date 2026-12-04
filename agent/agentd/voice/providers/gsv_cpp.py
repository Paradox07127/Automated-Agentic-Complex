"""The local gsv.cpp engine: the gsv_server GsvCppProcesses runs from the base model, asked by POST /tts with
stream: true for each clause, in the voice of the package whose voice component carries a model.

A package voice is registered as <base>/voices/<character>-<language>/manifest.json: the package's AR by absolute
path, the other models the base model's files. gsv_server keeps a voice it loaded under its name and looks under
voices/ again only for a name it does not know (gsv_server.cpp:993-995, svc_core.h:681), so the name carries the
package version."""
from dataclasses import dataclass
import http.client
import json
from pathlib import Path
import threading
import time
from urllib.parse import quote, urlsplit

from fsutil import atomic_write_json
from infra.platform import interrupt_socket, plain_path
from voice.providers.base import AudioChunk, ClauseStream, EngineError
from voice.providers.gsv_cpp_proc import FAILED, READY
from voice.speech import CONNECT_S, CUT_POLL, auth_headers, connect

STREAM_S = 120  # seconds without a byte from gsv_server before its stream counts as lost; a voice switch loads models
WAV_HEADER = 44  # bytes a stream sends before its PCM (api.md:74-75)
SAMPLE_RATE = 48000  # the stream's PCM is 48 kHz mono s16le (api.md:68)
CHUNK = 1 << 14
# The base model's files by voice manifest key (svc_core.h:505-512), relative to <base>/voices/<voice>/
# (svc_core.h:497-503); the file names are gsv_engine's defaults (gsv_engine.cpp:190-244).
BASE_FILES = {"cond": "gsv-cond-f16.gguf", "dit": "gsv-dit-f16all.gguf", "refcode": "gsv-refcode.gguf",
              "bert": "gsv-bert-f16.gguf", "hubert": "gsv-hubert-f16.gguf", "vocoder": "gsv-vocoder-f32.gguf",
              "filter": "resampy_kaiser_best.bin"}


@dataclass(frozen=True)
class VoiceModel:
    character: str  # the package's id
    language: str
    package_version: str
    variant: str  # v5turbo | v5dev
    ar: Path
    reference: Path
    reference_text: str

    @property
    def name(self):
        return f"{self.character}-{self.language}-{self.package_version}"


def voice_model(repository, voice, language):
    """The VoiceModel of the package whose voice component speaks as voice with a model in language; None when no
    available package does."""
    for cid in repository.ids():
        if not repository.available(cid):
            continue
        package = repository.package(cid)
        component = package.components.get("voice")
        if not component or component["character"] != voice or "model" not in component:
            continue
        entry = component["model"]["languages"].get(language)
        if entry is not None:
            return VoiceModel(package.id, language, package.version, component["model"]["variant"],
                              package.resolve(entry["ar"]), package.resolve(entry["reference"]),
                              entry["reference"]["text"])
    return None


def register(base_root, model):
    """Writes model's voice manifest under base_root unless it is there as is; the voice's name."""
    path = Path(base_root) / "voices" / f"{model.character}-{model.language}" / "manifest.json"
    document = {"name": model.name, "version": model.variant, "ar": plain_path(model.ar),
                **{key: f"../../{name}" for key, name in BASE_FILES.items()}}
    try:
        if json.loads(path.read_bytes()) == document:
            return model.name
    except (OSError, ValueError):
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(path, document, indent=2)
    return model.name


class GsvCppEngine:
    kind, provider = "local", "gsv_cpp"
    needs_base = True

    def __init__(self, base, processes, repository):
        """base: the BaseModel gsv_server runs from; processes: its GsvCppProcesses, started by the first clause;
        repository: the character packages whose voice models it speaks."""
        self.base, self.processes, self.repository = base, processes, repository

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def health(self):
        """(True, None) once the base model is ready and both processes are; else base_not_ready or
        engine_<their state>."""
        if self.base.state().name != "ready":
            return False, "base_not_ready"
        state = self.processes.status().state
        return (True, None) if state == READY else (False, f"engine_{state}")


class _Stream(ClauseStream):
    def __init__(self, engine, request):
        self.engine, self.request = engine, request
        self._lock = threading.Lock()
        self._closed = False
        self._busy = False  # a next() is under way
        self._opened = False
        self._conn = None
        self._sock = None  # the connected socket close() shuts down; None while starting or connecting
        self._response = None  # the /tts response past its WAV header; None when closed before it
        self._odd = b""  # the first byte of a sample a read split

    def __next__(self):
        with self._lock:
            if self._closed and self._opened:
                raise StopIteration
            self._busy = True
        try:
            if not self._opened:
                self._response = self._open()
                self._opened = True
            while self._response is not None:
                data = self._response.read1(CHUNK)
                if not data:
                    break
                pcm = self._odd + data
                cut = len(pcm) - len(pcm) % 2
                pcm, self._odd = pcm[:cut], pcm[cut:]
                if pcm:
                    return AudioChunk(pcm, SAMPLE_RATE)
            raise StopIteration
        except OSError as e:
            if self._closed:  # close() interrupted the read
                raise StopIteration from None
            raise EngineError("unreachable") from e
        except http.client.HTTPException as e:
            if self._closed:
                raise StopIteration from None
            raise EngineError("bad_stream") from e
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

    def _open(self):
        """The /tts stream past its WAV header, after the voice is registered, the processes are ready and gsv_server
        has switched to the voice; None when closed first."""
        request, engine = self.request, self.engine
        model = voice_model(engine.repository, request.voice, request.language)
        if model is None:
            raise EngineError("no_voice_model")
        name = register(engine.base.root, model)
        status = self._ready()
        if status is None:
            return None
        server = urlsplit(status.url)
        # An unknown name makes gsv_server scan voices/ again (gsv_server.cpp:987-1006); /tts would not.
        response = self._send(server, status.token, "GET", f"/set_gpt_weights?weights_path={quote(name, safe='')}")
        if response is None:
            return None
        response.read()
        # Request fields: gsv_server.cpp:213-218 (parse_params), stream at :1166.
        body = json.dumps({"text": request.text, "text_lang": request.language, "voice": name,
                           "ref_audio_path": plain_path(model.reference), "prompt_text": model.reference_text,
                           "prompt_lang": request.language, "stream": True}).encode()
        response = self._send(server, status.token, "POST", "/tts", body)
        if response is None:
            return None
        header = b""
        while len(header) < WAV_HEADER:
            data = response.read1(WAV_HEADER - len(header))
            if not data:
                raise EngineError("bad_stream")
            header += data
        return response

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

    def _send(self, server, token, method, path, body=None):
        """The 200 response to one request on a new connection, None when closed first; EngineError http_<status>
        for any other status."""
        conn = connect(server.scheme, server.hostname, server.port, CONNECT_S)
        with self._lock:
            previous, self._conn = self._conn, conn
        if previous is not None:
            previous.close()
        conn.connect()
        conn.sock.settimeout(STREAM_S)
        with self._lock:
            self._sock = conn.sock
            if self._closed:
                return None
        headers = auth_headers(token)
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        if response.status != 200:
            raise EngineError(f"http_{response.status}")
        return response
