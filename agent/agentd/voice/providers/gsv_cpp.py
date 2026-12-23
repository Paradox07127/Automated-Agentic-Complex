"""The local gsv.cpp engine: gsv_server asked by POST /tts with stream: true for each clause. Every character speaks
through the base model's one voice, <base>/voices/<variant>/manifest.json, prompted by a reference clip of her package."""
from collections import deque
import http.client
import json
from pathlib import PurePosixPath
import struct
import time
import wave

from character_library import PackageError
from fsutil import atomic_write_json
from infra.platform import plain_path
from voice.providers.base import AudioChunk, ClauseRequest, EngineError
from voice.providers.gsv_cpp_proc import server_ready
from voice.providers.local_engine import CHUNK, REASON_CHARS, STREAM_S, LocalEngine, LocalStream, refused
from voice.providers.local_proc import FAILED, READY, STOPPED
from voice.reasons_generated import BAD_STREAM, UNSUPPORTED_NO_REFERENCE
from voice.speech import CONNECT_S, auth_headers, connect, endpoint, get
from voice.tuning import INFERENCE

# Seconds after a whole stream for which its /metrics count stands in for the next stream's own ask: gsv_server's
# idle keep-alive (cpp-httplib's CPPHTTPLIB_KEEPALIVE_TIMEOUT_SECOND), so the kept connection is still open then.
KEEP_S = 5.0
WAV_HEADER = 44  # bytes a stream sends before its PCM (api.md:74-75)
SAMPLE_RATE = 48000  # the stream's PCM is 48 kHz mono s16le (api.md:68)
# The header's fmt chunk: its size, PCM, mono, the rate, byte rate, block align, 16 bits (gsv_server.cpp:1077-1084).
WAV_FMT = (16, 1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16)
SAMPLER_DEFAULTS = {"temperature": 1.0, "top_k": 15}  # gsv_server's when /tts names none (src/gsv_sampler.h:19-22)
# The base model's files by voice manifest key (svc_core.h:505-512), relative to <base>/voices/<voice>/
# (svc_core.h:497-503); the file names are gsv_engine's defaults (gsv_engine.cpp:190-244).
BASE_FILES = {"ar": "gsv-ar-q8.gguf", "cond": "gsv-cond-f16.gguf", "dit": "gsv-dit-f16all.gguf",
              "refcode": "gsv-refcode.gguf", "bert": "gsv-bert-f16.gguf", "hubert": "gsv-hubert-f16.gguf",
              "vocoder": "gsv-vocoder-f32.gguf", "filter": "resampy_kaiser_best.bin"}
# Each variant's base files: v5dev has its own cond, DiT and reference encoder (docs/usage.md:50-52).
VARIANT_FILES = {"v5turbo": BASE_FILES,
                 "v5dev": {**BASE_FILES, "cond": "gsv-v5dev-cond-f16.gguf", "dit": "gsv-v5dev-dit-f16all.gguf",
                           "refcode": "gsv-v5dev-refcode.gguf"}}
# warm's line by voice language; another language warms with the voice's reference text.
WARM_TEXTS = {"zh": "你好。", "ja": "こんにちは。"}


def reference_id(reference):
    """A package reference clip's id: its file name without .wav."""
    return PurePosixPath(reference["file"]).stem


def voice_clip(repository, package, language, reference=None, emotion=None):
    """(path, text) of the reference clip in language of the package whose id is package: its first whose emotions list
    emotion, else the one whose id is reference, else its first; None without one or in a library that keeps no unpacked
    entries."""
    if package is None or not repository.available(package):
        return None
    found = repository.package(package)
    clips = found.voice_references.get(language)
    if clips is None:
        return None
    clip = next((c for c in clips if emotion is not None and emotion in c.get("emotions", ())),
                next((c for c in clips if reference_id(c) == reference), clips[0]))
    try:
        return found.unpacked_path(clip), clip["text"]
    except PackageError:  # not_unpacked
        return None


def package_profile(repository, package, language, variant):
    """The voice tab's profile of package's voice on variant, its first reference clip the default; None without a
    voice_clip()."""
    if voice_clip(repository, package, language) is None:
        return None
    package = repository.package(package)
    references = []
    for reference in package.voice_references[language]:
        with package.resolve(reference).open("rb") as stream, wave.open(stream) as clip:
            duration = clip.getnframes() / clip.getframerate()
        references.append({"id": reference_id(reference), "duration_s": round(duration, 2), "text": reference["text"]})
    return {"id": "", "variant": variant, "postprocess": None,
            "defaults": {field: SAMPLER_DEFAULTS.get(field) for field in INFERENCE}, "default_reference_id": references[0]["id"],
            "references": references, "version": package.version}


def read_wav_header(response):
    """The fmt chunk's fields (WAV_FMT's) of the WAV header that response's body starts with; EngineError bad_stream
    when it is none."""
    header = b""
    while len(header) < WAV_HEADER:
        data = response.read1(WAV_HEADER - len(header))
        if not data:
            raise EngineError(BAD_STREAM)
        header += data
    if header[:4] != b"RIFF" or header[8:16] != b"WAVEfmt " or header[36:40] != b"data":
        raise EngineError(BAD_STREAM)
    return struct.unpack("<IHHIIHH", header[16:36])


def register(base_root, variant):
    """Writes the manifest of variant's voice, named variant, under base_root unless it is there as is."""
    path = base_root / "voices" / variant / "manifest.json"
    document = {"name": variant, "version": variant,
                **{kind: f"../../{file}" for kind, file in VARIANT_FILES[variant].items()}}
    try:
        if json.loads(path.read_bytes()) == document:
            return
    except (OSError, ValueError):
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(path, document, indent=2)


class GsvCppEngine(LocalEngine):
    provider, wire_provider = "gsv_cpp", "local-gsv"

    def __init__(self, base, processes, repository, variant):
        super().__init__(processes)
        self.base, self.repository, self.variant = base, repository, variant
        # _serial makes warm, voice_test and the relay take turns, so a change of the server's error count is the
        # stream's own.
        self._loaded = False  # whether the server switched to the variant's voice
        self._counted = None  # (its /metrics errors after this engine's last whole stream, time.monotonic() then)

    def _forget(self):
        self._loaded, self._counted = False, None

    @staticmethod
    def _answers(body):
        return body is not None and server_ready(body)

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def warm(self, voice, language, package):
        """Once the processes are ready, one short line whose audio is dropped, so the first real line finds the voice
        loaded; starts nothing."""
        status = self.processes.wait_for(lambda s: s.state in (READY, FAILED, STOPPED), None)
        if status.state != READY or self._active:  # a clause that waits already warms the engine itself
            return
        found = voice_clip(self.repository, package, language)
        if found is None:
            return
        text = WARM_TEXTS.get(language, found[1])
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
        self._ended = False  # the response's end was read
        self._part = bytearray()  # the HTTP chunk being read
        self._held = None  # the last text segment read whole, until the next chunk or the end tells whether it is last
        self._out = deque()  # post-processed PCM not yet returned, at most CHUNK bytes each
        self._server = None  # the ready gsv_server's Endpoint once known
        self._errors = None  # its count of failed syntheses before this stream's /tts
        self._counted = None  # the engine's _counted once the stream ended whole

    def _read(self):
        while self._response is not None:
            if self._out:
                return AudioChunk(self._out.popleft(), SAMPLE_RATE)
            data = b"" if self._ended else self._response.read1(CHUNK)
            if data:
                self._post(last=False)  # any further byte proves the held segment is not the clause's last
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
                errors = self._server_errors()
                if errors is not None and errors != self._errors:
                    raise EngineError("synthesis_failed")
                if errors is not None:
                    self._counted = (errors, time.monotonic())
            self._response = None
        raise StopIteration

    def _received(self, pcm):
        """Takes one whole HTTP chunk: a gap of zeros passes as it is, a text segment is held."""
        if len(pcm) % 2:
            raise EngineError(BAD_STREAM)
        if pcm.strip(b"\0"):
            self._held = pcm
        else:
            self._queue(pcm)

    def _post(self, last):
        """Queues the held segment after the TTS service's `fix`: its tail trimmed too when last."""
        held, self._held = self._held, None
        if held is not None:
            import numpy as np  # not at module level: it slows agentd's start
            from voice import postprocess
            self._queue(postprocess.segment(np.frombuffer(held, "<i2"), SAMPLE_RATE, last).astype("<i2").tobytes())

    def _queue(self, pcm):
        self._out.extend(pcm[i:i + CHUNK] for i in range(0, len(pcm), CHUNK))

    def _unserialized(self, failed):
        self.engine._counted = self._counted
        if failed:
            self.engine._loaded = False

    def _open(self):
        """The /tts stream past its WAV header, once the processes are ready and gsv_server has switched to the
        variant's voice; None when closed first."""
        self._enter_activity()
        request, engine = self.request, self.engine
        found = voice_clip(engine.repository, request.package, request.language, request.tuning.get("reference_id"),
                           request.emotion)
        if found is None:
            raise EngineError(UNSUPPORTED_NO_REFERENCE)
        clip, clip_text = found
        status = self._given or self._ready()
        if status is None:
            return None
        self._url, self._server = status.url, endpoint(status.url, status.token)
        if not self._serialize():
            return None
        engine._attach(status)
        if not engine._loaded:
            register(engine.base.root, engine.variant)
            # An unknown name makes gsv_server scan voices/ again (gsv_server.cpp:987-1006); /tts would not.
            if self._small(f"/set_gpt_weights?weights_path={engine.variant}") is None:
                return None
            engine._loaded = True
        counted = engine._counted
        if counted is not None and time.monotonic() - counted[1] < KEEP_S:
            self._errors = counted[0]
        else:
            self._errors = self._server_errors()
            if self._errors is None:
                return None
        # Request fields: gsv_server.cpp:213-218 (parse_params), stream at :1166.
        overrides = request.tuning.get("inference_overrides", {})
        body = json.dumps({"text": request.text, "text_lang": request.text_language or request.language,
                           "voice": engine.variant, "ref_audio_path": plain_path(clip), "prompt_text": clip_text,
                           "prompt_lang": request.language, "stream": True, **overrides}).encode()
        if not self._connect(self._server):
            return None
        self._conn.request("POST", "/tts", body,
                           {**auth_headers(status.token), "Content-Type": "application/json"})
        response = self._conn.getresponse()
        if response.status != 200:
            raise refused("gsv_server", "POST", "/tts", response.status, response.read(4 * REASON_CHARS))
        if read_wav_header(response) != WAV_FMT:
            raise EngineError(BAD_STREAM)
        return response

    def _server_errors(self):
        """gsv_server's count of failed syntheses (GET /metrics), None when closed first. A stream whose synthesis
        fails counts it and then ends as a whole one does (gsv_server.cpp:1150-1157)."""
        body = self._small("/metrics")
        if body is None:
            return None
        try:
            errors = json.loads(body).get("errors")
        except (ValueError, AttributeError) as e:
            raise EngineError(BAD_STREAM) from e
        if type(errors) is not int:
            raise EngineError(BAD_STREAM)
        return errors

    def _small(self, path):
        """The body of the 200 response to GET path on the engine's kept connection, on a new one once when the kept
        one fails; None when closed first; EngineError http_<status> for any other status."""
        engine = self.engine
        reused = engine._kept is not None
        while True:
            if engine._kept is None:
                conn = connect(self._server, CONNECT_S)
                conn.connect()
                conn.sock.settimeout(STREAM_S)
                engine._kept = conn
            if not self._attach(engine._kept.sock):
                return None
            try:
                response = get(engine._kept, self._server, path)
                body = response.read()
            except (OSError, http.client.HTTPException) as e:
                engine._drop()
                if self._closed or not reused or isinstance(e, TimeoutError):
                    raise
                reused = False
                continue
            finally:
                self._attach(None)
            if response.status != 200:
                raise refused("gsv_server", "GET", path, response.status, body)
            return body
