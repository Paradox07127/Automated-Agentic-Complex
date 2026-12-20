"""The local gsv.cpp engine: the gsv_server GsvCppProcesses runs from the base model, asked by POST /tts with
stream: true for each clause, in the voice of the package whose voice component carries a model. Each text segment it
streams gets the TTS service's `fix` (voice.postprocess) before its audio goes on.

A package voice is registered as <base>/voices/<character>-<language>-<key>/manifest.json: the package's AR by
absolute path, the other models the base model's files. gsv_server keeps every voice it scanned under its name and looks
under voices/ again only for a name it does not know (gsv_server.cpp:993-995, svc_core.h:681), so the name carries the
package version and the key, a digest of the AR's path: a library elsewhere registers its own voice, and a server that
scanned a since-deleted library's manifest is never asked for that name again."""
from collections import deque
from dataclasses import dataclass
import hashlib
import http.client
import json
from pathlib import Path, PurePosixPath
import struct
import time
from urllib.parse import quote, urlsplit
import wave

from character_library import PackageError
from fsutil import atomic_write_json
from infra.platform import plain_path
from voice.providers.base import AudioChunk, ClauseRequest, EngineError
from voice.providers.gsv_cpp_proc import FAILED, READY, STOPPED, server_ready
from voice.providers.local_engine import REASON_CHARS, LocalEngine, LocalStream, refused
from voice.reasons_generated import BAD_STREAM
from voice.speech import CONNECT_S, auth_headers, connect
from voice.tuning import INFERENCE

STREAM_S = 120  # seconds without a byte from gsv_server before its stream counts as lost; a voice switch loads models
# Seconds after a whole stream for which its /metrics count stands in for the next stream's own ask: gsv_server's
# idle keep-alive (cpp-httplib's CPPHTTPLIB_KEEPALIVE_TIMEOUT_SECOND), so the kept connection is still open then.
KEEP_S = 5.0
WAV_HEADER = 44  # bytes a stream sends before its PCM (api.md:74-75)
SAMPLE_RATE = 48000  # the stream's PCM is 48 kHz mono s16le (api.md:68)
# The header's fmt chunk: its size, PCM, mono, the rate, byte rate, block align, 16 bits (gsv_server.cpp:1077-1084).
WAV_FMT = (16, 1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16)
# The tuning's inference overrides /tts takes as they are (gsv_server.cpp:219-246); it has no model profile or
# postprocess, so those tuning fields are not applied. Its reference clip id picks the package clip /tts is sent.
TUNING = tuple(INFERENCE)
SAMPLER_DEFAULTS = {"temperature": 1.0, "top_k": 15}  # gsv_server's when /tts names none (src/gsv_sampler.h:19-22)
CHUNK = 1 << 14
# The base model's files by voice manifest key (svc_core.h:505-512), relative to <base>/voices/<voice>/
# (svc_core.h:497-503); the file names are gsv_engine's defaults (gsv_engine.cpp:190-244).
BASE_FILES = {"cond": "gsv-cond-f16.gguf", "dit": "gsv-dit-f16all.gguf", "refcode": "gsv-refcode.gguf",
              "bert": "gsv-bert-f16.gguf", "hubert": "gsv-hubert-f16.gguf", "vocoder": "gsv-vocoder-f32.gguf",
              "filter": "resampy_kaiser_best.bin"}
# Each variant's base files: v5dev has its own cond, DiT and reference encoder (docs/usage.md:50-52).
VARIANT_FILES = {"v5turbo": BASE_FILES,
                 "v5dev": {**BASE_FILES, "cond": "gsv-v5dev-cond-f16.gguf", "dit": "gsv-v5dev-dit-f16all.gguf",
                           "refcode": "gsv-v5dev-refcode.gguf"}}
# warm's line by voice language (character_library.VOICE_LANGUAGES); another language warms with the
# voice's reference text.
WARM_TEXTS = {"zh": "你好。", "ja": "こんにちは。"}


@dataclass(frozen=True)
class VoiceModel:
    character: str  # the package's id
    language: str
    package_version: str
    variant: str  # v5turbo | v5dev: the base model it runs on, which the gsv_variant setting picks
    ar: Path
    reference: Path  # the clip prompting the line: tagged with its emotion, else the chosen one, else the default
    reference_text: str

    @property
    def key(self):
        return hashlib.sha256(plain_path(self.ar).encode()).hexdigest()[:12]

    @property
    def name(self):
        return f"{self.character}-{self.language}-{self.variant}-{self.package_version}-{self.key}"


def reference_id(reference):
    """A package reference clip's id: its file name without .wav."""
    return PurePosixPath(reference["file"]).stem


def voice_model(repository, package, language, variant, reference=None, emotion=None):
    """The VoiceModel on the variant's base model of the voice model in language of the available package whose id is
    package, whatever its voice is named, prompted by its first reference clip whose emotions list emotion, else its
    clip whose id is reference, else its first; None for package None, without such a model, with one of an unknown
    variant or in a library that keeps no unpacked entries.
    Both variants run one AR (their base models extract the same semantic tokens), so the package's own variant does
    not pick the base model."""
    if package is None or not repository.available(package):
        return None
    found = repository.package(package)
    if not found.voice_model_usable:
        return None
    entry = found.components["voice"]["model"]["languages"].get(language)
    if entry is None:
        return None
    references = entry["references"]
    clip = next((r for r in references if emotion is not None and emotion in r.get("emotions", ())),
                next((r for r in references if reference_id(r) == reference), references[0]))
    try:
        ar, clip_path = found.unpacked_path(entry["ar"]), found.unpacked_path(clip)
    except PackageError:  # not_unpacked
        return None
    return VoiceModel(found.id, language, found.version, variant, ar, clip_path, clip["text"])


def package_profile(repository, package, language, variant):
    """The voice tab's profile of package's model voice_model() finds in language on variant: the variant, the
    inference values this engine runs it with, and the model's reference clips in language, the first the default;
    None without such a model."""
    model = voice_model(repository, package, language, variant)
    if model is None:
        return None
    package = repository.package(model.character)
    references = []
    for reference in package.components["voice"]["model"]["languages"][language]["references"]:
        with package.resolve(reference).open("rb") as stream, wave.open(stream) as clip:
            duration = clip.getnframes() / clip.getframerate()
        references.append({"id": reference_id(reference), "duration_s": round(duration, 2), "text": reference["text"]})
    return {"id": "", "variant": model.variant, "postprocess": None,
            "defaults": {field: SAMPLER_DEFAULTS.get(field) for field in INFERENCE}, "default_reference_id": references[0]["id"],
            "references": references, "version": model.package_version}


def read_wav_header(response):
    """The fmt chunk's fields (its size, format, channels, rate, byte rate, block align, bits) of the WAV header that
    response's body starts with; EngineError bad_stream when it is none."""
    header = b""
    while len(header) < WAV_HEADER:
        data = response.read1(WAV_HEADER - len(header))
        if not data:
            raise EngineError(BAD_STREAM)
        header += data
    if header[:4] != b"RIFF" or header[8:16] != b"WAVEfmt " or header[36:40] != b"data":
        raise EngineError(BAD_STREAM)
    return struct.unpack("<IHHIIHH", header[16:36])


def register(base_root, model):
    """Writes model's voice manifest under base_root unless it is there as is; the voice's name."""
    path = Path(base_root) / "voices" / f"{model.character}-{model.language}-{model.key}" / "manifest.json"
    document = {"name": model.name, "version": model.variant, "ar": plain_path(model.ar),
                **{key: f"../../{name}" for key, name in VARIANT_FILES[model.variant].items()}}
    try:
        if json.loads(path.read_bytes()) == document:
            return model.name
    except (OSError, ValueError):
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(path, document, indent=2)
    return model.name


class GsvCppEngine(LocalEngine):
    provider, wire_provider = "gsv_cpp", "local-gsv"

    def __init__(self, base, processes, repository, variant):
        """base: the BaseModel gsv_server runs from; processes: its GsvCppProcesses, started ahead by the provider
        or by the first clause;
        repository: the character packages whose voice models it speaks; variant: the base model's v5turbo or v5dev
        every voice runs on."""
        super().__init__(processes)
        self.base, self.repository, self.variant = base, repository, variant
        # _serial is held from a stream's voice switch, so warm, voice_test and the relay take turns: gsv_server
        # synthesizes in whichever voice is current when it computes, after /tts answered (svc_core.h:1427-1520).
        self._voice = None  # the voice it last switched to for this engine
        self._counted = None  # (its /metrics errors after this engine's last whole stream, time.monotonic() then)

    def _forget(self):
        self._voice, self._counted = None, None

    @staticmethod
    def _answers(body):
        return body is not None and server_ready(body)

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def warm(self, voice, language, package):
        """Once the processes started ahead of a line are ready, one short line in voice and language of package's
        voice model whose audio is dropped, so the first real line finds the voice loaded, its reference encoded and
        the GPU pipelines built. Starts nothing; returns when the processes stop or fail first, or the line fails, and
        speaks nothing when a clause already waits for them, which warms the engine itself and would share it."""
        status = self.processes.wait_for(lambda s: s.state in (READY, FAILED, STOPPED), None)
        if status.state != READY:
            return
        with self._lock:
            if self._active:
                return
        model = voice_model(self.repository, package, language, self.variant)
        if model is None:
            return
        text = WARM_TEXTS.get(language, model.reference_text)
        stream = _Stream(self, ClauseRequest(text, voice, language, {}, None, int(time.time() * 1000), {},
                                             package=package), status)
        try:
            for _ in stream:
                pass
        except EngineError:
            pass
        finally:
            stream.close()

    def health(self):
        """base_not_ready until the base model is ready, then LocalEngine's."""
        if self.base.state().name != "ready":
            return False, "base_not_ready"
        return super().health()


class _Stream(LocalStream):
    def __init__(self, engine, request, ready=None):
        """ready: the processes' ready status to use as is; None starts them and waits until they are ready."""
        super().__init__(engine, request)
        self._given = ready
        # _response is the /tts response past its WAV header.
        self._ended = False  # the response's end was read
        self._part = bytearray()  # the HTTP chunk being read
        self._held = None  # the last text segment read whole, until the next chunk or the end tells whether it is last
        self._out = deque()  # post-processed PCM not yet returned, at most CHUNK bytes each
        self._token = None  # the ready gsv_server's token once known
        self._errors = None  # its count of failed syntheses before this stream's /tts
        self._counted = None  # the engine's _counted once the stream ended whole

    def _read(self):
        while self._response is not None:
            if self._out:
                return AudioChunk(self._out.popleft(), SAMPLE_RATE)
            data = b"" if self._ended else self._response.read1(CHUNK)
            if data:
                # Any subsequent byte proves the held segment is not the clause's last, so flush it at once
                # without waiting for the rest of the next HTTP chunk to finish arriving.
                if self._held is not None:
                    self._post(last=False)
                self._part += data
                # http.client's bytes left in the current HTTP chunk; gsv_server writes each text segment and
                # each gap after one as one chunk (svc_core.h:1526-1536).
                if self._response.chunk_left == 0:
                    whole = len(self._part) & ~1  # a split sample's first byte waits for the next chunk
                    if whole:
                        self._received(bytes(self._part[:whole]))
                        del self._part[:whole]
                continue
            if not self._ended:
                self._ended = True
                if self._part:  # a response that is not chunked, or a split sample's lone byte
                    self._received(bytes(self._part))
                self._post(last=True)
                continue
            if not self._closed:
                errors = self._server_errors(urlsplit(self._url), self._token)
                if errors is not None and errors != self._errors:
                    raise EngineError("synthesis_failed")
                if errors is not None:
                    self._counted = (errors, time.monotonic())
            self._response = None
            self._unserialize()
            break
        self._exit_activity()
        raise StopIteration

    def _received(self, pcm):
        """Takes one whole HTTP chunk: a gap of zeros passes as it is, a text segment is held. Either way the segment
        held before it was not the clause's last."""
        if len(pcm) % 2:
            raise EngineError(BAD_STREAM)
        self._post(last=False)
        if pcm.strip(b"\0"):
            self._held = pcm
        else:
            self._queue(pcm)

    def _post(self, last):
        """Queues the held segment after the TTS service's `fix`: its tail trimmed too when last."""
        held, self._held = self._held, None
        if held is not None:
            # Not at module level: numpy slows agentd's start; main() imports it ahead once a voice is on.
            import numpy as np
            from voice import postprocess
            self._queue(postprocess.segment(np.frombuffer(held, "<i2"), SAMPLE_RATE, last).astype("<i2").tobytes())

    def _queue(self, pcm):
        self._out.extend(pcm[i:i + CHUNK] for i in range(0, len(pcm), CHUNK))

    def _unserialized(self, failed):
        """The engine's _counted after a whole stream, else None; a failed stream leaves the server's voice no longer
        taken as known."""
        engine = self.engine
        engine._counted = self._counted
        if failed:
            engine._voice = None

    def _open(self):
        """The /tts stream past its WAV header, after the voice is registered, the processes are ready and gsv_server
        has switched to the voice; None when closed first."""
        self._enter_activity()
        request, engine = self.request, self.engine
        model = voice_model(engine.repository, request.package, request.language, engine.variant,
                            request.tuning.get("reference_id"), request.emotion)
        if model is None:
            raise EngineError("no_voice_model")
        name = register(engine.base.root, model)
        status = self._given or self._ready()
        if status is None:
            return None
        self._url, self._token = status.url, status.token
        server = urlsplit(status.url)
        if not self._serialize():
            return None
        engine._attach(status)
        if engine._voice != name:
            engine._voice = None  # the server may switch even when its answer never arrives
            # An unknown name makes gsv_server scan voices/ again (gsv_server.cpp:987-1006); /tts would not.
            if self._small(server, status.token, f"/set_gpt_weights?weights_path={quote(name, safe='')}") is None:
                return None
            engine._voice = name
        counted = engine._counted
        if counted is not None and time.monotonic() - counted[1] < KEEP_S:
            self._errors = counted[0]
        else:
            self._errors = self._server_errors(server, status.token)
            if self._errors is None:
                return None
        # Request fields: gsv_server.cpp:213-218 (parse_params), stream at :1166.
        overrides = request.tuning.get("inference_overrides", {})
        body = json.dumps({"text": request.text, "text_lang": request.text_language or request.language, "voice": name,
                           "ref_audio_path": plain_path(model.reference), "prompt_text": model.reference_text,
                           "prompt_lang": request.language, "stream": True,
                           **{key: overrides[key] for key in TUNING if key in overrides}}).encode()
        response = self._tts(server, status.token, body)
        if response is None:
            return None
        if read_wav_header(response) != WAV_FMT:
            raise EngineError(BAD_STREAM)
        return response

    def _server_errors(self, server, token):
        """gsv_server's count of failed syntheses (GET /metrics), None when closed first. A stream whose synthesis
        fails counts it and then ends as a whole one does (gsv_server.cpp:1150-1157)."""
        body = self._small(server, token, "/metrics")
        if body is None:
            return None
        try:
            errors = json.loads(body).get("errors")
        except (ValueError, AttributeError) as e:
            raise EngineError(BAD_STREAM) from e
        if type(errors) is not int:
            raise EngineError(BAD_STREAM)
        return errors

    def _small(self, server, token, path):
        """The body of the 200 response to GET path on the engine's kept connection, on a new one once when the kept
        one fails; None when closed first; EngineError http_<status> for any other status."""
        engine = self.engine
        reused = engine._kept is not None
        while True:
            if engine._kept is None:
                conn = connect(server.scheme, server.hostname, server.port, CONNECT_S)
                conn.connect()
                conn.sock.settimeout(STREAM_S)
                engine._kept = conn
            conn = engine._kept
            with self._lock:
                self._sock = conn.sock
                if self._closed:
                    return None
            try:
                conn.request("GET", path, headers=auth_headers(token))
                response = conn.getresponse()
                body = response.read()
            except (OSError, http.client.HTTPException) as e:
                engine._drop()
                if self._closed or not reused or isinstance(e, TimeoutError):
                    raise
                reused = False
                continue
            finally:
                with self._lock:
                    self._sock = None
            if response.status != 200:
                raise refused("gsv_server", "GET", path, response.status, body)
            return body

    def _tts(self, server, token, body):
        """The 200 response to POST /tts with the JSON body on a new connection, None when closed first; EngineError
        http_<status> for any other status."""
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
        conn.request("POST", "/tts", body, {**auth_headers(token), "Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise refused("gsv_server", "POST", "/tts", response.status, response.read(4 * REASON_CHARS))
        return response
