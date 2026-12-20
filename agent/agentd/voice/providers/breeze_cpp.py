"""The local Breeze engine: the breeze-server BreezeCppProcesses runs, asked by a multipart POST /v1/audio/speech for
each clause in the voice of a reference clip that POST /v1/voices registered once per server run. The response streams
24 kHz s16le PCM in HTTP chunks; breeze-server drops the connection without the last chunk when generation fails, so a
stream that ends without it fails the clause.

A clause with no emotion, or calm, is a plain clone: an empty instruction and cfg 1. Another emotion takes the
character's instruction for it in the clause's text language, else the built-in one, at the character's emotion
strength, else EMOTION_STRENGTH."""
import http.client
import json
import logging
import os
from pathlib import Path
import secrets
import threading
import time
from urllib.parse import urlsplit

from infra.platform import interrupt_socket, plain_path
from voice.providers.base import AudioChunk, ClauseStream, EngineError
from voice.providers.breeze_cpp_proc import FAILED, READY, STOPPED, BreezeCppStatus
from voice.reasons_generated import BAD_STREAM, UNREACHABLE, UNSUPPORTED_NO_REFERENCE
from voice.speech import CONNECT_S, CUT_POLL, auth_headers, connect, read_capped
from voice.tuning import BREEZE_INSTRUCTIONS, EMOTION_STRENGTH

STREAM_S = 120  # seconds without a byte from breeze-server before its stream counts as lost
HEALTH_S = 3.0  # seconds for breeze-server's GET /health
REASON_CHARS = 200  # characters of a refusal's body logged
SAMPLE_RATE = 24000  # the stream's PCM is 24 kHz mono s16le
CHUNK = 1 << 14
CONFLICT_S = 1.5  # seconds a request breeze-server answers 409 is sent again
CONFLICT_POLL = 0.1  # seconds between those


def speech_fields(tuning, request):
    """The /v1/audio/speech form fields of request for a character with Breeze tuning. instruction is always sent:
    breeze-server adds one of its own when it is missing."""
    if request.emotion in (None, "calm"):
        instruction, cfg = "", 1
    else:
        language = "zh" if (request.text_language or request.language or "").startswith("zh") else "en"
        instruction = ((tuning["instructions"] or {}).get(language) or {}).get(
            request.emotion, BREEZE_INSTRUCTIONS[language][request.emotion])
        cfg = EMOTION_STRENGTH if tuning["emotion_strength"] is None else tuning["emotion_strength"]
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


class BreezeCppEngine:
    kind, provider, wire_provider = "local", "breeze_cpp", "local-breeze"
    on_activity = None  # callable(bool): whether a stream is under way, called as one starts and as the last ends

    def __init__(self, processes, tuning, reference):
        """processes: the BreezeCppProcesses of breeze-server, started ahead by the provider or by the first clause;
        tuning: the VoiceTuning whose Breeze parameters each character speaks with; reference: reference(character,
        package, language), the (wav path, text) of the clip to clone, None without one."""
        self.processes, self.tuning, self.reference = processes, tuning, reference
        self._lock = threading.Lock()
        self._silent = None  # the URL of the ready server a request to which timed out, until its /health answers
        self._active = 0
        # Held by a stream from its reference's registration to its end, and by warm: breeze-server runs one request
        # at a time (--parallel 1) and answers another 409. The fields below are read and written only under it.
        self._serial = threading.Lock()
        self._server = None  # (url, token, pid) of the server the voices below are registered with
        self._voices = {}  # (clip path, its mtime, text) -> the voice id the server gave it
        self._kept = None  # persistent HTTP/1.1 connection reused across /v1/voices and /v1/audio/speech

    def _attach(self, status):
        server = (status.url, status.token, status.server_pid)
        if server != self._server:
            self._drop()
            self._server, self._voices = server, {}

    def _take_kept(self):
        with self._lock:
            kept, self._kept = self._kept, None
        return kept

    def _put_kept(self, conn):
        with self._lock:
            previous, self._kept = self._kept, conn
        if previous is not None and previous is not conn:
            previous.close()

    def _drop(self):
        kept = self._take_kept()
        if kept is not None:
            kept.close()

    def close(self):
        """Closes any kept idle HTTP connection to breeze-server."""
        self._drop()

    def __del__(self):
        try:
            self._drop()
        except Exception:
            pass

    def _stream_entered(self):
        with self._lock:
            self._active += 1
            cb = self.on_activity
        if cb is not None:
            cb(True)

    def _stream_exited(self):
        with self._lock:
            self._active -= 1
            active = self._active > 0
            cb = self.on_activity
        if cb is not None:
            cb(active)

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

    def health(self):
        """(True, None) once the processes are ready; else engine_<their state>. After a request to the ready server
        timed out, engine_unresponsive until its /health answers loaded again."""
        status = self.processes.status()
        if status.state != READY:
            return False, f"engine_{status.state}"
        with self._lock:
            silent = self._silent == status.url
        if silent:
            if not _answers(status):
                return False, "engine_unresponsive"
            with self._lock:
                if self._silent == status.url:
                    self._silent = None
        return True, None

    def _timed_out(self, url):
        with self._lock:
            self._silent = url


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


def _answers(status):
    """True when the server at status.url answers GET /health with its model loaded."""
    server = urlsplit(status.url)
    conn = connect(server.scheme, server.hostname, server.port, HEALTH_S)
    try:
        conn.request("GET", "/health", headers=auth_headers(status.token))
        response = conn.getresponse()
        body = json.loads(response.read()) if response.status == 200 else None
    except (OSError, http.client.HTTPException, ValueError):
        return False
    finally:
        conn.close()
    return isinstance(body, dict) and body.get("loaded") is True


class _Stream(ClauseStream):
    def __init__(self, engine, request):
        self.engine, self.request = engine, request
        self._lock = threading.Lock()
        self._closed = False
        self._busy = False  # a next() is under way
        self._opened = False
        self._conn = None
        self._sock = None  # the connected socket close() shuts down; None while starting or connecting
        self._response = None  # the speech response; None when closed before it or once read whole
        self._odd = b""  # a sample's first byte, read without its second
        self._url = None  # the ready server's URL once known
        self._tracked = False
        self._serialized = False  # it holds the engine's _serial

    def __next__(self):
        with self._lock:
            if self._closed:
                raise StopIteration
            self._busy = True
        try:
            if not self._opened:
                self._response = self._open()
                self._opened = True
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
        except OSError as e:
            self._close_conn()
            self._unserialize()
            self._exit_activity()
            if self._closed:  # close() interrupted the read
                raise StopIteration from None
            if isinstance(e, TimeoutError) and self._url is not None:
                self.engine._timed_out(self._url)
            raise EngineError(UNREACHABLE) from e
        except http.client.HTTPException as e:
            self._close_conn()
            self._unserialize()
            self._exit_activity()
            if self._closed:
                raise StopIteration from None
            raise EngineError(BAD_STREAM) from e
        except BaseException:
            self._close_conn()
            self._unserialize()
            self._exit_activity()
            raise
        finally:
            with self._lock:
                self._busy = False
                closed = self._closed
            if closed:
                self._release()

    def _exit_activity(self):
        with self._lock:
            tracked = self._tracked
            self._tracked = False
        if tracked:
            self.engine._stream_exited()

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

    def _close_conn(self):
        with self._lock:
            conn, self._conn, self._sock = self._conn, None, None
        if conn is not None:
            conn.close()

    def _keep(self, response):
        """Returns the idle HTTP/1.1 connection to the engine for the next request when the server keeps it open."""
        if response is None or response.will_close:
            return
        with self._lock:
            if self._closed or self._conn is None or self._conn.sock is None:
                return
            conn, self._conn, self._sock = self._conn, None, None
        self.engine._put_kept(conn)

    def _release(self):
        self._close_conn()
        self._unserialize()
        self._exit_activity()

    def _serialize(self):
        """Takes the engine's _serial; False when closed first."""
        while not self.engine._serial.acquire(timeout=CUT_POLL):
            if self._closed:
                return False
        with self._lock:
            self._serialized = True
        return not self._closed

    def _unserialize(self):
        """Gives the engine's _serial back, if this stream holds it."""
        with self._lock:
            held, self._serialized = self._serialized, False
        if held:
            self.engine._serial.release()

    def _open(self):
        """The speech response, after the processes are ready and the reference is registered; None when closed
        first."""
        with self._lock:
            enter, self._tracked = not self._tracked, True
        if enter:
            self.engine._stream_entered()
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
                raise _refused(path, response.status, reason)
            time.sleep(CONFLICT_POLL)


class _ApiStream(_Stream):
    def _open(self):
        """_Stream's, except that a server it cannot reach is started through the relay's ensurer and asked once
        more."""
        ensurer = self.engine.endpoint.ensurer
        for retried in (False, True):
            try:
                return super()._open()
            except OSError:
                self._close_conn()
                self._unserialize()
                if retried or ensurer is None or self._closed:
                    raise
                ensurer.request()
                deadline = time.monotonic() + min(60.0, self.request.expires_at_ms / 1000 - time.time())
                while True:
                    step = min(CUT_POLL, max(0.0, deadline - time.monotonic()))
                    waited = time.monotonic()
                    ready = ensurer.wait_ready(step)
                    if self._closed:
                        return None
                    if ready:
                        break
                    # wait_ready answers False before its timeout only once the ensure ended without ready.
                    if time.monotonic() >= deadline or time.monotonic() - waited < step / 2:
                        raise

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


def _refused(path, status, body):
    """EngineError http_<status>, logged with the start of the reason breeze-server's body gives, on one line."""
    reason = " ".join(body.decode("utf-8", "replace").split())[:REASON_CHARS]
    logging.getLogger(__name__).warning("breeze-server POST %s: http_%d %s", path, status, reason)
    return EngineError(f"http_{status}")
