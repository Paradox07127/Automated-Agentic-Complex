"""The Breeze engines: a breeze-server asked by a multipart POST /v1/audio/speech for each clause or group of clauses in
the voice of a reference clip that POST /v1/voices registered once per server run, ahead of the clause when there was time.
breeze-server drops the connection without the last HTTP chunk when generation fails, so a stream that ends without it fails
the clause."""
from dataclasses import replace
import http.client
import io
import json
import logging
import math
import os
from pathlib import Path
import secrets
import threading
import time
import wave

from infra.platform import plain_path
from voice.pacing import QUIET
from voice.providers.base import AudioChunk, EngineError, pcm_chunks
from voice.providers.gsv_cpp_proc import GsvCppStatus
from voice.providers.local_engine import HEALTH_S, REASON_CHARS, LocalEngine, LocalStream, refused
from voice.providers.local_proc import READY
from voice.reasons_generated import BAD_STREAM, ENGINE_NOT_READY, UNREACHABLE, UNSUPPORTED_NO_REFERENCE
from voice.speech import auth_headers, connect, endpoint, get, read_capped
from voice.spoken import broken
from voice.tuning import BREEZE_INSTRUCTIONS, breeze_clause_cfg

SAMPLE_RATE = 24000  # the stream's PCM is 24 kHz mono s16le
CONFLICT_S = 1.5  # seconds a request breeze-server answers 409 is sent again
CONFLICT_POLL = 0.1  # seconds between those
REFERENCE_DB = -16.9  # dB of full scale the speech in a reference clip is brought to: about -18 LUFS
SPEAKING_POLL = 0.1  # seconds between looks whether a line is still on its way or spoken
FRAME = SAMPLE_RATE // 100
SPEECH_DB = -18.0  # dB of full scale Even brings speech to: what the model gives on average for a clip at REFERENCE_DB
EVEN_DB = 3.0  # the most it turns speech up or down
EVEN_RATE = 2.0  # dB a second it does so by
EVEN_AFTER_S = 0.4  # seconds of speech it hears first, counted by FADE: about 0.47 s of sound
FADE = 0.5 ** (1 / 100)  # a frame of speech counts half as much once 1 s more was heard
ONSET_DB = -60.0  # what the first frame rises from: the model may start in the middle of a sound, which would click
KNEE = 0.9 * 32768  # samples above it are bent to stay below full scale


def speech_fields(tuning, request):
    """The /v1/audio/speech form fields of request for a character with Breeze tuning. A clause with no emotion, or
    calm, is a plain clone: an empty instruction, always sent as breeze-server adds one of its own when it is
    missing."""
    if request.emotion in (None, "calm"):
        instruction = ""
    else:
        language = "zh" if (request.text_language or request.language or "").startswith("zh") else "en"
        instruction = BREEZE_INSTRUCTIONS[language][request.emotion]
    cfg = breeze_clause_cfg(tuning, request.text, request.emotion)
    # breeze-server's own seed is a fixed 42, which would say each line alike.
    seed = secrets.randbelow(2**31) if tuning["seed"] is None else tuning["seed"]
    # Without the line break the model often stops while the last sound is still going.
    fields = {"text": broken(request.text) + "\n", "instruction": instruction, "cfg_scale": str(cfg), "seed": str(seed)}
    fields.update({name: str(tuning[name]) for name in ("temperature", "top_k") if tuning[name] is not None})
    return fields


def form(fields, clip=None):
    """(body, content type) of a multipart/form-data request with fields {name: text} and the WAV bytes clip as its
    ref_audio."""
    boundary = secrets.token_hex(16)
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode() + value.encode()
             + b"\r\n" for name, value in fields.items()]
    if clip is not None:
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="ref_audio"; filename="reference.wav"\r\n'
                     "Content-Type: application/octet-stream\r\n\r\n".encode() + clip + b"\r\n")
    return b"".join(parts) + f"--{boundary}--\r\n".encode(), f"multipart/form-data; boundary={boundary}"


def read_clip(clip):
    """(wave parameters, samples, RMS of its speech) of the 16-bit WAV bytes clip; wave.Error for one shorter than 10 ms."""
    import numpy as np  # not at module level: it slows agentd's start
    with wave.open(io.BytesIO(clip)) as wav:
        if wav.getsampwidth() != 2:
            raise wave.Error("not 16-bit")
        params, data = wav.getparams(), wav.readframes(wav.getnframes())
    pcm = np.frombuffer(data[:len(data) // 2 * 2], "<i2").astype(float)  # a file cut off may end in half a sample
    frame = params.framerate * params.nchannels // 100
    if not 0 < frame <= len(pcm):
        raise wave.Error("no sound")
    power = np.mean(pcm[:len(pcm) // frame * frame].reshape(-1, frame) ** 2, axis=1)
    return params, pcm, np.sqrt(np.mean(power[power >= np.percentile(power, 95) / 100]))  # frames within 20 dB


def as_loud(clip):
    """The 16-bit WAV bytes clip with its speech at REFERENCE_DB, short of clipping: the model speaks as loud as its
    reference. Without speech, or in another format, clip as it is: the server tells what it cannot use."""
    try:
        params, pcm, level = read_clip(clip)
    except (wave.Error, EOFError, RuntimeError):  # RuntimeError: a chunk longer than the file
        return clip
    if not level:
        return clip
    gain = min(32768 * 10 ** (REFERENCE_DB / 20) / level, 32767 / abs(pcm).max())
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setparams(params)
        wav.writeframes((pcm * gain).astype("<i2").tobytes())
    return out.getvalue()


class Even:
    """Brings the speech of one request to SPEECH_DB as it streams. A sample's gain follows from the frames before its own:
    no audio is held back, and the pieces it comes in make no difference."""

    def __init__(self):
        self.tail = b""  # the end of the audio so far that does not fill a frame
        self.gains = [ONSET_DB, 0.0]  # dB where that frame begins and where it ends
        self.power = self.frames = 0.0  # sums over the frames of speech heard, each times its FADE

    def feed(self, pcm):
        import numpy as np  # not at module level: it slows agentd's start
        audio = self.tail + pcm
        samples = np.frombuffer(audio, "<i2").astype(float)
        whole = len(samples) // FRAME
        for power in np.mean(samples[:whole * FRAME].reshape(-1, FRAME) ** 2, axis=1).tolist():
            self.gains.append(self._next(power))
        at = np.arange(len(self.tail) // 2, len(samples))
        out = samples[at] * 10 ** (np.interp(at, np.arange(len(self.gains)) * FRAME, self.gains) / 20)
        self.tail, self.gains = audio[2 * whole * FRAME:], self.gains[whole:]
        over = abs(out) > KNEE
        room = 32767 - KNEE
        out[over] = np.sign(out[over]) * (KNEE + room * np.tanh((abs(out[over]) - KNEE) / room))
        return np.rint(out).astype("<i2").tobytes()

    def _next(self, power):
        """The gain a frame ends with when the one before it has power."""
        if power > QUIET ** 2:
            self.power, self.frames = self.power * FADE + power, self.frames * FADE + 1
        gain = self.gains[-1]
        if self.frames * FRAME < EVEN_AFTER_S * SAMPLE_RATE:
            return gain
        off = SPEECH_DB - 10 * math.log10(self.power / self.frames / 32768 ** 2)
        step = EVEN_RATE * FRAME / SAMPLE_RATE
        return min(gain + step, max(gain - step, min(EVEN_DB, max(-EVEN_DB, off))))


class BreezeCppEngine(LocalEngine):
    provider, wire_provider = "breeze_cpp", "local-breeze"

    def __init__(self, processes, tuning, reference):
        """tuning: the VoiceTuning; reference: reference(character, package, language, emotion), the (wav path, text)
        of the clip to clone, None without one."""
        super().__init__(processes)
        self.tuning, self.reference = tuning, reference
        self._preparing = None  # what the last prepare() goes by
        self._ahead = threading.Lock()  # held by the thread of a prepare(): one registers at a time
        self._voices = {}  # (clip path, its mtime, text) -> the voice id the server gave it

    def _forget(self):
        self._voices = {}

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def prepare(self, speaker, speaking):
        """Registers, on a thread, the clip of a line without an emotion and, once speaking() is false, those of the emotions.
        A clause that is under way goes first."""
        self._preparing = mine = object()
        threading.Thread(target=self._prepare, args=(speaker, speaking, mine), name="breeze-voices", daemon=True).start()

    def _prepare(self, speaker, speaking, mine):
        with self._ahead:
            try:
                for emotion in (None, *BREEZE_INSTRUCTIONS["zh"]):
                    while emotion is not None and self._preparing is mine and speaking():
                        time.sleep(SPEAKING_POLL)
                    if self._preparing is not mine:
                        return
                    list(_Registration(self, replace(speaker(), emotion=emotion)))
            except EngineError as error:  # the clause spoken in the clip sends it again and tells what fails
                logging.getLogger(__name__).info("reference clips not sent ahead: %s", error.code)

    def voicing(self, request):
        """What besides request decides how its clause sounds: the character's Breeze tuning and her reference clip as
        (path, mtime, text), None without one."""
        try:
            found = self.reference(request.character, request.package, request.language, request.emotion)
            clip = None if found is None else (plain_path(Path(found[0])), os.stat(found[0]).st_mtime_ns, found[1])
        except OSError:
            clip = None
        return self.tuning.breeze(request.character), clip


class BreezeApiEngine(BreezeCppEngine):
    """A Breeze server the user runs, at the relay's address with its saved token. It forgets the voices it registered
    when it restarts and answers their ids 404."""
    kind, provider, wire_provider = "remote", "breeze_api", "breeze-api"

    def __init__(self, endpoint, tuning, reference):
        super().__init__(_Service(endpoint), tuning, reference)

    @property
    def endpoint(self):
        return self.processes.endpoint

    @endpoint.setter
    def endpoint(self, endpoint):
        self.processes = _Service(endpoint)

    def synthesize_clause(self, request):
        return _ApiStream(self, request)

    def health(self):
        """GET /health: ready on a 200, unless its body says "loaded": false (an official release's says nothing of
        it); engine_unresponsive when it times out."""
        conn = connect(self.endpoint, HEALTH_S)
        try:
            response = get(conn, self.endpoint, "/health")
            raw = read_capped(response)
        except TimeoutError:
            return False, "engine_unresponsive"
        except OSError:
            return False, UNREACHABLE
        except http.client.HTTPException:
            return False, "bad_response"
        finally:
            conn.close()
        if response.status != 200:
            return False, f"http_{response.status}"
        try:
            body = json.loads(raw)
        except ValueError:
            body = None
        return (False, "engine_starting") if isinstance(body, dict) and body.get("loaded") is False else (True, None)


class _Service:
    """Stands in for BreezeCppProcesses: the relay's service, taken as ready."""

    def __init__(self, endpoint):
        self.endpoint = endpoint

    def stream(self, change):
        pass

    def restart(self, url):
        """The server is the user's: nothing here restarts it."""

    def status(self):
        endpoint = self.endpoint
        host = f"[{endpoint.host}]" if ":" in endpoint.host else endpoint.host
        return GsvCppStatus(READY, None, f"{endpoint.scheme}://{host}:{endpoint.port}{endpoint.base}", endpoint.token,
                            None, None, None)

    def wait_for(self, predicate, timeout):
        status = self.status()
        return status if predicate(status) else None


class _Stream(LocalStream):
    def __init__(self, engine, request):
        super().__init__(engine, request)
        self._chunks = None
        self._even = Even()

    def _read(self):
        if self._response is None:
            raise StopIteration
        if self._chunks is None:
            self._chunks = pcm_chunks(self._response, SAMPLE_RATE)
        try:
            pcm = next(self._chunks).pcm
            # The server sends each piece it made as one HTTP chunk, more than one read when long: a reader that places
            # clause boundaries by the audio at hand needs all of it.
            while self._response.chunked and self._response.chunk_left:
                pcm += next(self._chunks).pcm
            return AudioChunk(self._even.feed(pcm), SAMPLE_RATE)
        except StopIteration:
            self._keep(self._response)
            self._response = None
            raise

    def _end(self, error):
        self._close_conn()
        super()._end(error)

    def _keep(self, response):
        """Returns the idle HTTP/1.1 connection to the engine for the next request when the server keeps it open."""
        if response.will_close:
            return
        with self._lock:
            if self._closed or self._conn is None or self._conn.sock is None:
                return
            conn, self._conn, self._sock = self._conn, None, None
        with self.engine._lock:
            self.engine._kept = conn  # taken by this stream's request, so none is there

    def _found(self):
        """The engine's reference for the request."""
        request = self.request
        try:
            found = self.engine.reference(request.character, request.package, request.language, request.emotion)
        except OSError:  # her package could not be read
            found = None
        if found is None:
            raise EngineError(UNSUPPORTED_NO_REFERENCE)
        return found

    def _open(self):
        engine, found = self.engine, self._found()
        self._enter_activity()
        status = self._ready() if self._serialize() else None
        if status is None:
            return None
        engine._attach(status)
        return self._speak(endpoint(status.url, status.token), found)

    def _speak(self, server, found):
        """The speech response in the voice of found, the engine's reference; None when closed first."""
        voice = self._voice(server, *found)
        if voice is None:
            return None
        request = self.request
        body, content_type = form({**speech_fields(self.engine.tuning.breeze(request.character), request),
                                   "voice_id": voice})
        response = self._post(server, "/v1/audio/speech", body, content_type)
        if response is not None:
            self.engine._refused = None
        return response

    def _voice(self, server, path, text):
        """The voice id of the clip at path saying text, registered with the server unless it is; None when closed first."""
        try:
            key = (plain_path(Path(path)), os.stat(path).st_mtime_ns, text)
            if key in self.engine._voices:
                return self.engine._voices[key]
            clip = as_loud(Path(path).read_bytes())
        except OSError as e:
            raise EngineError(UNSUPPORTED_NO_REFERENCE) from e
        response = self._post(server, "/v1/voices", *form({"ref_text": text}, clip))
        if response is None:
            return None
        raw = read_capped(response)
        self._keep(response)
        try:
            voice = json.loads(raw)["id"]
        except (ValueError, KeyError, TypeError) as e:
            raise EngineError(BAD_STREAM) from e
        if not isinstance(voice, str):
            raise EngineError(BAD_STREAM)
        self.engine._voices[key] = voice
        return voice

    def _post(self, server, path, body, content_type):
        """The 200 response to POST path, None when closed first. A 409 is asked again for CONFLICT_S: with --parallel 1
        the server may still finish the clause a cut closed."""
        conflicted = time.monotonic() + CONFLICT_S
        headers = {**auth_headers(server.token), "Content-Type": content_type}
        while True:
            conn = self.engine._take_kept()
            reused = conn is not None and conn.sock is not None  # a copy of this engine may have closed it
            if reused:
                self._use(conn)
            if not (self._attach(conn.sock) if reused else self._connect(server)):
                return None
            try:
                self._conn.request("POST", f"{server.base}{path}", body, headers)
                response = self._conn.getresponse()
            except (OSError, http.client.HTTPException) as e:
                self._close_conn()
                if self._closed:  # it had taken the request: a 409 comes at once
                    self.engine._refused = None
                if self._closed or not reused or isinstance(e, TimeoutError):
                    raise
                continue
            if response.status == 200:
                return response
            reason = response.read(4 * REASON_CHARS + 1)
            self._close_conn()
            if response.status != 409 or time.monotonic() + CONFLICT_POLL > conflicted:
                if response.status == 409:
                    self._refuses()
                raise refused("breeze-server", "POST", path, response.status, reason)
            time.sleep(CONFLICT_POLL)


class _Registration(_Stream):
    """Registers the clip request is spoken in, and speaks nothing."""

    def _open(self):
        engine, found = self.engine, self._found()
        while True:
            status = engine.processes.wait_free()
            if status.state != READY:
                raise EngineError(ENGINE_NOT_READY)
            if engine._serial.acquire(blocking=False):  # else a clause began meanwhile, and wait_free() waits for it
                break
        self._serialized = True
        engine._attach(status)
        self._voice(endpoint(status.url, status.token), *found)


class _ApiStream(_Stream):
    LOST = UNREACHABLE

    def _speak(self, server, found):
        """_Stream's, registering the reference again once when the server answers 404: it restarted and forgot the
        voice ids it gave."""
        try:
            return super()._speak(server, found)
        except EngineError as e:
            if e.code != "http_404":
                raise
        self.engine._voices = {}
        return super()._speak(server, found)
