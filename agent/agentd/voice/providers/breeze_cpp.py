"""The Breeze engines: a breeze-server asked by a multipart POST /v1/audio/speech for each clause or group of clauses in
the voice of a reference clip that POST /v1/voices registered once per server run. breeze-server drops the connection
without the last HTTP chunk when generation fails, so a stream that ends without it fails the clause."""
import http.client
import json
import os
from pathlib import Path
import secrets
import time

from infra.platform import plain_path
from voice.providers.base import AudioChunk, EngineError
from voice.providers.breeze_cpp_proc import _loaded
from voice.providers.gsv_cpp_proc import GsvCppStatus
from voice.providers.local_engine import CHUNK, HEALTH_S, REASON_CHARS, LocalEngine, LocalStream, refused
from voice.providers.local_proc import FAILED, READY, STOPPED
from voice.reasons_generated import BAD_STREAM, UNREACHABLE, UNSUPPORTED_NO_REFERENCE
from voice.speech import auth_headers, connect, endpoint, get, read_capped, with_ensurer
from voice.tuning import BREEZE_INSTRUCTIONS, breeze_clause_cfg

SAMPLE_RATE = 24000  # the stream's PCM is 24 kHz mono s16le
CONFLICT_S = 1.5  # seconds a request breeze-server answers 409 is sent again
CONFLICT_POLL = 0.1  # seconds between those


def speech_fields(tuning, request):
    """The /v1/audio/speech form fields of request for a character with Breeze tuning. A clause with no emotion, or
    calm, is a plain clone: an empty instruction, always sent as breeze-server adds one of its own when it is
    missing."""
    if request.emotion in (None, "calm"):
        instruction = ""
    else:
        language = "zh" if (request.text_language or request.language or "").startswith("zh") else "en"
        instruction = ((tuning["instructions"] or {}).get(language) or {}).get(
            request.emotion, BREEZE_INSTRUCTIONS[language][request.emotion])
    cfg = breeze_clause_cfg(tuning, request.text, request.emotion)
    # breeze-server's own seed is a fixed 42, which would say each line alike.
    seed = secrets.randbelow(2**31) if tuning["seed"] is None else tuning["seed"]
    fields = {"text": request.text, "instruction": instruction, "cfg_scale": str(cfg), "seed": str(seed)}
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


class BreezeCppEngine(LocalEngine):
    provider, wire_provider = "breeze_cpp", "local-breeze"

    def __init__(self, processes, tuning, reference):
        """tuning: the VoiceTuning; reference: reference(character, package, language), the (wav path, text) of the
        clip to clone, None without one."""
        super().__init__(processes)
        self.tuning, self.reference = tuning, reference
        self._voices = {}  # (clip path, its mtime, text) -> the voice id the server gave it

    def _forget(self):
        self._voices = {}

    @staticmethod
    def _answers(body):
        return _loaded(body)

    def synthesize_clause(self, request):
        return _Stream(self, request)

    def voicing(self, request):
        """What besides request decides how its clause sounds: the character's Breeze tuning and her reference clip as
        (path, mtime, text), None without one."""
        found = self.reference(request.character, request.package, request.language)
        try:
            clip = None if found is None else (plain_path(Path(found[0])), os.stat(found[0]).st_mtime_ns, found[1])
        except OSError:
            clip = None
        return self.tuning.breeze(request.character), clip

    def warm(self, voice, language, package):
        """Once the processes started ahead of a line are ready, registers the active character's current reference so
        the first line need not. Starts nothing; returns when the processes stop or fail first."""
        status = self.processes.wait_for(lambda s: s.state in (READY, FAILED, STOPPED), None)
        if status.state != READY:
            return
        character = package if package is not None else voice
        found = self.reference(character, package, language)
        if found is None and voice is not None and voice != character:
            found = self.reference(voice, package, language)
        if found is None:
            return
        stream = _Stream(self, None)
        try:
            if stream._serialize():
                self._attach(status)
                stream._voice(endpoint(status.url, status.token), *found)
        except (EngineError, OSError, http.client.HTTPException):
            pass
        finally:
            stream.close()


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

    def start(self):
        pass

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
        self._odd = b""  # a sample's first byte, read without its second

    def _read(self):
        while self._response is not None:
            data = self._response.read1(CHUNK)
            if not data:  # http.client raises IncompleteRead instead when the last chunk is missing
                response, self._response = self._response, None
                if self._odd:
                    raise EngineError(BAD_STREAM)
                self._keep(response)
                break
            data, self._odd = self._odd + data, b""
            if len(data) % 2:
                data, self._odd = data[:-1], data[-1:]
            if data:
                return AudioChunk(data, SAMPLE_RATE)
        raise StopIteration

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

    def _open(self):
        self._enter_activity()
        request, engine = self.request, self.engine
        found = engine.reference(request.character, request.package, request.language)
        if found is None:
            raise EngineError(UNSUPPORTED_NO_REFERENCE)
        status = self._ready()
        if status is None:
            return None
        self._url = status.url
        if not self._serialize():
            return None
        engine._attach(status)
        return self._speak(endpoint(status.url, status.token), found)

    def _speak(self, server, found):
        """The speech response in the voice of found, the reference's (wav path, text); None when closed first."""
        voice = self._voice(server, *found)
        if voice is None:
            return None
        request = self.request
        body, content_type = form({**speech_fields(self.engine.tuning.breeze(request.character), request),
                                   "voice_id": voice})
        return self._post(server, "/v1/audio/speech", body, content_type)

    def _voice(self, server, path, text):
        """The voice id of the clip at path saying text, registered with the server unless it is; None when closed
        first."""
        try:
            key = (plain_path(Path(path)), os.stat(path).st_mtime_ns, text)
            if key in self.engine._voices:
                return self.engine._voices[key]
            clip = Path(path).read_bytes()
        except OSError as e:
            raise EngineError(UNSUPPORTED_NO_REFERENCE) from e
        response = self._post(server, "/v1/voices", *form({"ref_text": text}, clip))
        if response is None:
            return None
        raw = response.read()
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
                if self._closed or not reused or isinstance(e, TimeoutError):
                    raise
                continue
            if response.status == 200:
                return response
            reason = response.read(4 * REASON_CHARS)
            self._close_conn()
            if response.status != 409 or time.monotonic() + CONFLICT_POLL > conflicted:
                raise refused("breeze-server", "POST", path, response.status, reason)
            time.sleep(CONFLICT_POLL)


class _ApiStream(_Stream):
    def _open(self):
        """_Stream's, except that a server it cannot reach is started through the relay's ensurer and asked once
        more."""
        return with_ensurer(self.engine.endpoint.ensurer, self.request.expires_at_ms, lambda: self._closed,
                            super()._open, lambda: (self._close_conn(), self._unserialize()))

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
