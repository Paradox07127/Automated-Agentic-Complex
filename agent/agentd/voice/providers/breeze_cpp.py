"""The local Breeze engine: the breeze-server BreezeCppProcesses runs, asked by a multipart POST /v1/audio/speech for
each clause or group of clauses (SpeechRelay._group) in the voice of a reference clip that POST /v1/voices registered once per server run. The response streams
24 kHz s16le PCM in HTTP chunks; breeze-server drops the connection without the last chunk when generation fails, so a
stream that ends without it fails the clause.

A clause with no emotion, or calm, is a plain clone: an empty instruction and cfg 1. Another emotion takes the
character's instruction for it in the clause's text language, else the built-in one, at the character's emotion
strength, else EMOTION_STRENGTH."""
import http.client
import json
import os
from pathlib import Path
import secrets
import time
from urllib.parse import urlsplit

from infra.platform import plain_path
from voice.providers.base import AudioChunk, EngineError
from voice.providers.breeze_cpp_proc import FAILED, READY, STOPPED, BreezeCppStatus, _loaded
from voice.providers.local_engine import HEALTH_S, REASON_CHARS, LocalEngine, LocalStream, refused
from voice.reasons_generated import BAD_STREAM, UNREACHABLE, UNSUPPORTED_NO_REFERENCE
from voice.speech import CONNECT_S, auth_headers, connect, read_capped, with_ensurer
from voice.tuning import BREEZE_INSTRUCTIONS, breeze_clause_cfg

STREAM_S = 120  # seconds without a byte from breeze-server before its stream counts as lost
SAMPLE_RATE = 24000  # the stream's PCM is 24 kHz mono s16le
CHUNK = 1 << 14
CONFLICT_S = 1.5  # seconds a request breeze-server answers 409 is sent again
CONFLICT_POLL = 0.1  # seconds between those


def speech_fields(tuning, request):
    """The /v1/audio/speech form fields of request for a character with Breeze tuning. instruction is always sent:
    breeze-server adds one of its own when it is missing."""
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


def form(fields, files=None):
    """(body, content type) of a multipart/form-data request with fields {name: text} and files {name: (file name,
    bytes)}."""
    boundary = secrets.token_hex(16)
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode() + value.encode()
             + b"\r\n" for name, value in fields.items()]
    parts += [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
              "Content-Type: application/octet-stream\r\n\r\n".encode() + data + b"\r\n"
              for name, (filename, data) in (files or {}).items()]
    return b"".join(parts) + f"--{boundary}--\r\n".encode(), f"multipart/form-data; boundary={boundary}"


class BreezeCppEngine(LocalEngine):
    provider, wire_provider = "breeze_cpp", "local-breeze"

    def __init__(self, processes, tuning, reference):
        """processes: the BreezeCppProcesses of breeze-server, started ahead by the provider or by the first clause;
        tuning: the VoiceTuning whose Breeze parameters each character speaks with; reference: reference(character,
        package, language), the (wav path, text) of the clip to clone, None without one."""
        super().__init__(processes)
        self.tuning, self.reference = tuning, reference
        # _serial is held by a stream from its reference's registration, and by warm: breeze-server runs one request
        # at a time (--parallel 1) and answers another 409. _kept serves /v1/voices and /v1/audio/speech alike.
        self._voices = {}  # (clip path, its mtime, text) -> the voice id the server gave it

    def _forget(self):
        self._voices = {}

    @staticmethod
    def _answers(body):
        return _loaded(body)

    def _put_kept(self, conn):
        with self._lock:
            previous, self._kept = self._kept, conn
        if previous is not None and previous is not conn:
            previous.close()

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
        """Once the processes started ahead of a line are ready, registers the active character's current reference
        (including a custom uploaded reference or one bound without a package) so the first line need not; speaks
        nothing, as breeze-server warms up by itself. Starts nothing; returns when the processes stop or fail first."""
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
                stream._voice(urlsplit(status.url), status.token, *found)
        except (EngineError, OSError, http.client.HTTPException):
            pass
        finally:
            stream.close()


class BreezeApiEngine(BreezeCppEngine):
    """A Breeze server the user runs (an official breeze-server release, or the one another product ships) at the
    relay's address with its saved token: BreezeCppEngine's requests, with nothing started, loaded or unloaded here.
    That server forgets the voices it registered when it restarts and answers their ids 404."""
    kind, provider, wire_provider = "remote", "breeze_api", "breeze-api"

    def __init__(self, endpoint, tuning, reference):
        """endpoint: the SpeechRelay, whose address, token and ensurer are read at each use; tuning, reference: as
        BreezeCppEngine's."""
        super().__init__(_Service(endpoint), tuning, reference)
        self.endpoint = endpoint

    def synthesize_clause(self, request):
        return _ApiStream(self, request)

    def health(self):
        """GET /health: ready on a 200, unless its body says "loaded": false (an official release's says nothing of
        it); engine_unresponsive when it times out."""
        status = self.processes.status()
        server = urlsplit(status.url)
        conn = connect(server.scheme, server.hostname, server.port, HEALTH_S)
        try:
            conn.request("GET", f"{server.path}/health", headers=auth_headers(status.token))
            response = conn.getresponse()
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
        return BreezeCppStatus(READY, None, f"{endpoint.scheme}://{host}:{endpoint.port}{endpoint.base}", endpoint.token,
                               None, None, None)

    def wait_for(self, predicate, timeout):
        status = self.status()
        return status if predicate(status) else None


class _Stream(LocalStream):
    def __init__(self, engine, request):
        super().__init__(engine, request)
        # _response is the speech response, None too once read whole.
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
        self._unserialize()
        self._exit_activity()
        raise StopIteration

    def _end(self, failed):
        self._close_conn()
        super()._end(failed)

    def _keep(self, response):
        """Returns the idle HTTP/1.1 connection to the engine for the next request when the server keeps it open."""
        if response is None or response.will_close:
            return
        with self._lock:
            if self._closed or self._conn is None or self._conn.sock is None:
                return
            conn, self._conn, self._sock = self._conn, None, None
        self.engine._put_kept(conn)

    def _open(self):
        """The speech response, after the processes are ready and the reference is registered; None when closed
        first."""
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
        return self._speak(urlsplit(status.url), status.token, found)

    def _speak(self, server, token, found):
        """The speech response in the voice of found, the reference's (wav path, text), registered first unless it is;
        None when closed first. Called holding the engine's _serial."""
        voice = self._voice(server, token, *found)
        if voice is None:
            return None
        request = self.request
        body, content_type = form({**speech_fields(self.engine.tuning.breeze(request.character), request),
                                   "voice_id": voice})
        return self._post(server, token, "/v1/audio/speech", body, content_type)

    def _voice(self, server, token, path, text):
        """The voice id of the clip at path saying text, registered with the server unless it is already; None when
        closed first. Called holding the engine's _serial."""
        try:
            key = (plain_path(Path(path)), os.stat(path).st_mtime_ns, text)
            if key in self.engine._voices:
                return self.engine._voices[key]
            clip = Path(path).read_bytes()
        except OSError as e:
            raise EngineError(UNSUPPORTED_NO_REFERENCE) from e
        body, content_type = form({"ref_text": text}, {"ref_audio": ("reference.wav", clip)})
        response = self._post(server, token, "/v1/voices", body, content_type)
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

    def _post(self, server, token, path, body, content_type):
        """The 200 response to POST path on the engine's kept connection (reconnecting once if the idle connection was
        dropped), None when closed first; EngineError http_<status> for any other status. A 409 is asked again for
        CONFLICT_S: with --parallel 1 the server may still finish the clause a cut closed."""
        conflicted = time.monotonic() + CONFLICT_S
        headers = {**auth_headers(token), "Content-Type": content_type}
        while True:
            conn = self.engine._take_kept()
            reused = conn is not None and conn.sock is not None
            if not reused:
                if conn is not None:
                    conn.close()
                conn = connect(server.scheme, server.hostname, server.port, CONNECT_S)
            with self._lock:
                previous, self._conn = self._conn, conn
            if previous is not None:
                previous.close()
            if not reused:
                conn.connect()
                conn.sock.settimeout(STREAM_S)
            with self._lock:
                self._sock = conn.sock
                if self._closed:
                    return None
            try:
                conn.request("POST", f"{server.path.rstrip('/')}{path}", body, headers)
                response = conn.getresponse()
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

    def _speak(self, server, token, found):
        """_Stream's, registering the reference again once when the server answers 404: it restarted and forgot the
        voice ids it gave."""
        try:
            return super()._speak(server, token, found)
        except EngineError as e:
            if e.code != "http_404":
                raise
        self.engine._voices = {}
        return super()._speak(server, token, found)
