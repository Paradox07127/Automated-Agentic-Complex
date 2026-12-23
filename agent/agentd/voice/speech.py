"""C2 speech relay:agentd is the only ws TTS client and forwards each stream to the avatar host.

Only session_epoch, turn_id and speech_id are rewritten, and in a clause's begin turn_generation and trace_id.
A stream that agentd cuts short (cancel, superseded, upstream drop) is closed with one synthesized
`cancelled` line, so the avatar host always sees an end."""
from collections import OrderedDict, deque
import http.client
import re
import secrets
import threading
import time
from urllib.parse import urlsplit

from brain.markers import unsounded
from character.feed import Feed
from infra.platform import connect_tcp
from traces.trace_store import new_trace_id
from voice.providers.base import AudioChunk, ClauseRequest, EngineError
from voice import pacing
from voice.reasons_generated import BAD_STREAM, CONNECTION_LOST, EMPTY_STREAM, UNREACHABLE
from voice.spoken import SHAPERS

# How long the renderer may keep applying a speech's lines; covers synthesis plus playback of one line.
EXPIRES_MS = 120_000
# Seconds a TTS host gets to accept the connection: a host that is away answers nothing, and the line waits this long.
CONNECT_S = 5
ENDS = ("complete", "cancelled")
EVENTS = ("speech.begin", "segment", "audio", "cues") + ENDS
# Recent speeches kept for cancel-by-id.
HISTORY = 256
# The TTS text language of each reply language.
TEXT_LANGUAGES = {"zh-Hans": "zh", "en": "en", "ja": "ja"}
MAX_BODY = 1 << 20  # bytes of a JSON reply from the lip-sync service read at most
# The C2 speech.begin line's schemas, clock rate and PCM layout.
C2_SCHEMAS = ("endfield-speech-timeline-v1", "endfield-speech-timeline-v2")
SAMPLE_RATE = 48000  # C2 clock
C2_FORMAT = "pcm_s16le"
C2_CHANNELS = 1
PLAYING = ("started", "buffering", "resumed", "degraded")  # renderer receipts that leave the speech playing
OVER = ("ended", "interrupted", "failed", "unknown")
# Interrupted receipt reasons by which the renderer is gone, not the user's act: it is lost as by a stale receipt. Any
# other reason, one not known here too, is the user's cut: the shell forwards a renderer's own stop as client_cancel.
PLAYER_GONE = (CONNECTION_LOST,)
# The renderer sends receipts only on a change, so a silent one may still play its rest: wait that plus this slack
# (a buffering stall, the shell hop) before taking the renderer as lost.
RECEIPT_STALE = 10.0
CUT_POLL = 0.25  # seconds; the longest a cut waits to end a wait on the ensure or on the utterance before


def _line(line, last_seq):
    """The engine's line once it is a C2 line that follows last_seq; ValueError otherwise."""
    if not isinstance(line, dict) or line.get("event") not in EVENTS or type(line.get("seq")) is not int \
            or line["seq"] != (0 if last_seq is None else last_seq + 1):
        raise ValueError("not the next C2 line")
    count = {"audio": "samples", "segment": "tail_silence_samples", "complete": "total_samples"}.get(line["event"])
    if count is not None and (type(line.get(count)) is not int or line[count] < 0):
        raise ValueError(f"{count} is not a sample count")
    return line


class _Prepared:
    """A short local clause in this relay's own voice. Never reuse a timeline, playback ID or volume."""

    def __init__(self, request, chunks, voicing):
        self.request = request
        self.voicing = voicing  # the engine's voicing(request) before synthesis; None for an engine without one
        self.chunks = iter(chunks)
        self.stopped = False

    def __iter__(self):
        for chunk in self.chunks:
            if self.stopped:
                return
            yield chunk

    def close(self):
        self.stopped = True
        return True


class _Speech:
    def __init__(self, turn_id, speech_id, generation=None, text="", *, enqueued):
        self.enqueued = enqueued
        self.turn_id, self.speech_id = turn_id, speech_id
        self.generation = generation  # turn_generation it was spoken for; None is never compared
        self.text = text  # what went to synthesis
        self.text_language = None  # the language it is written in, when not the reply's
        self.emotion = None  # its emotion marker, None for none
        self.reason = None  # set when agentd cuts the stream: client_cancel | superseded
        self.interrupted = False  # cancel() or a user's interrupted receipt hit it, during or after synthesis
        self.playback_end = None  # clock time the renderer should finish: first audio + total_samples / SAMPLE_RATE
        self.sent_samples = 0  # forwarded to the renderer so far
        self.total_samples = None  # from `complete`
        self.segments = []  # (start_sample, speech_samples) of each segment line: where its words are, not its silence
        self.played = None  # the renderer's latest receipt state, `unknown` once it is lost; None before any
        self.played_samples = 0  # on the C2 clock
        self.began = False  # the renderer reported it playing or past its first sample; a later receipt never clears it
        self.receipt_at = None
        self.stream = None  # its engine's ClauseStream once requested
        self.prepared = None
        self.done = threading.Event()
        self.v2 = None  # a clause's request fields; None for a whole line from speak()
        self.after = None  # the clause before it, which the renderer plays first
        self.state = None  # ready | failed | cancelled once over; cancelled also when a clause_end cut drops it
        self.keep = False  # a clause_end cut lets this stream run to its end whatever the generation


class _Utterance:
    def __init__(self, utterance_id, turn_id, generation, trace_id, policy, voice_profile_id):
        self.utterance_id, self.turn_id, self.generation = utterance_id, turn_id, generation
        self.trace_id, self.policy, self.voice_profile_id = trace_id, policy, voice_profile_id
        self.clauses = []  # _Speech per clause, in clause_index order
        self.queue = deque()  # clauses not requested yet
        self.closed = False  # end_utterance: no more clauses come
        self.stopped = None  # why its clauses are no longer requested
        self.cut = False  # a cancel or a newer utterance ended it while the user still heard it or had more to hear
        self.finished = threading.Event()  # its worker is gone: the TTS is free for the next utterance
        self.waits_on = None  # the utterance before, when this one was stopped before that one finished


class _Out:
    """One clause's C2 lines on their way to /speech: our ids on each, the begin's gain, its first audio and its end."""

    def __init__(self, relay, speech, dispatched):
        """dispatched: clock time the relay took the clause from its queue."""
        self.relay, self.speech, self.dispatched = relay, speech, dispatched
        self.ids = relay._ids(speech)
        self.provider_start = relay.clock()
        self.last_seq, self.sent, self.ended, self.first_audio, self.done = None, 0, False, None, False

    def put(self, line):
        """Publishes the engine's next line; True once it ended the clause. ValueError or KeyError for a bad line."""
        relay, speech = self.relay, self.speech
        line = {**_line(line, self.last_seq), **self.ids}
        if line["event"] == "speech.begin":
            # Every engine's begin passes here, read as it goes out: a volume change applies from the next line.
            line["gain"] = relay.gain() if relay.gain else 1.0
            if speech.v2 is not None:
                line.update(turn_generation=speech.v2["turn_generation"], trace_id=speech.v2["trace_id"])
        self.last_seq = line["seq"]
        first = line["event"] == "audio" and self.first_audio is None
        if line["event"] == "audio":
            self.sent += line["samples"]
            speech.sent_samples = self.sent
            if first:
                self.first_audio = relay.clock()
        elif line["event"] == "segment":
            speech.segments.append((line["start_sample"], line["speech_samples"]))
        relay.lines.publish(None, line)
        if first:
            # Measure inside the relay: a queued clause may wait behind the previous one.
            # The provider interval includes transport and producing the first publishable audio.
            relay._event("speech.first_audio", speech, {
                "relay_wait_ms": max(0, round((self.dispatched - speech.enqueued) * 1000)),
                "relay_prepare_ms": max(0, round((self.provider_start - self.dispatched) * 1000)),
                "provider_first_audio_ms": max(0, round((self.first_audio - self.provider_start) * 1000)),
            })
        if line["event"] == "complete":
            relay._event("speech.finished", speech, {"total_samples": line["total_samples"]})
        elif line["event"] == "cancelled":  # the TTS ended it itself
            relay._event("speech.finished", speech, {"total_samples": self.sent, "cancelled": True})
        if line["event"] in ENDS:
            if line["event"] == "complete":
                speech.total_samples = line["total_samples"]
                if self.first_audio is not None:
                    before = speech.after.playback_end if speech.after is not None else None
                    start = self.first_audio if before is None else max(self.first_audio, before)
                    speech.playback_end = start + line["total_samples"] / SAMPLE_RATE
            self.ended = True
        return self.ended

    def finish(self, failure):
        """The clause is over: a stream cut short gets its cancelled line, one that never began a speech.failed
        event with failure. A stream agentd did not cut ends failed with failure, not cancelled. Once only."""
        if self.done:
            return
        self.done = True
        relay, speech = self.relay, self.speech
        if self.last_seq is None and not speech.reason:
            # nothing reached /speech, so the renderer never saw a begin; the end goes out as an event.
            relay._event("speech.failed", speech, {"reason": failure})
        if self.last_seq is not None and not self.ended:
            relay.lines.publish(None, {"event": "cancelled", **self.ids, "seq": self.last_seq + 1,
                                       "reason": speech.reason or "error", "last_sample_sent": self.sent})
            end = {"cancelled": True} if speech.reason else {"failed": True, "reason": failure}
            relay._event("speech.finished", speech, {"total_samples": self.sent, **end})
        speech.state = "ready" if speech.total_samples is not None else "cancelled" if speech.reason else "failed"
        speech.done.set()


def _remember(table, key, value):
    """Puts value in the OrderedDict table under key, dropping the oldest entries beyond HISTORY."""
    table[key] = value
    while len(table) > HISTORY:
        table.popitem(last=False)


def endpoint(tts_url):
    """urlsplit(tts_url) of a usable TTS address: http or https, without user information."""
    parts = urlsplit(tts_url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password \
            or re.search(r"[\x00-\x20\x7f]", parts.hostname):
        raise ValueError("TTS URL must be an http:// or https:// endpoint without user information")
    return parts


def port(parts):
    """The port of endpoint()'s parts, the scheme's default when it names none; ValueError for an invalid one."""
    return parts.port or (443 if parts.scheme == "https" else 80)


def connect(scheme, host, port, timeout):
    # HTTPSConnection's default context verifies the peer certificate and hostname.
    connection = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
    conn = connection(host, port, timeout=timeout)
    conn._create_connection = connect_tcp  # a TTS that is down is reported at once on Windows too
    return conn


def auth_headers(token):
    """The TTS service's bearer header; none without a token."""
    return {"Authorization": f"Bearer {token}"} if token else {}


def health(conn, base, token):
    """GET <base>/health on conn: its status; a 200's body read so conn can carry the next request, an error's left
    unread, as the caller closes conn on it."""
    conn.request("GET", f"{base}/health", headers=auth_headers(token))
    response = conn.getresponse()
    if response.status == 200:
        read_capped(response)
    return response.status


def probe(endpoint, path, timeout):
    """GET <base><path> at endpoint (the SpeechRelay or an object with its scheme, host, port, base and token) on a new
    connection, its body left unread: (True, None) on 200, else (False, http_<status> | unreachable | bad_response)."""
    conn = connect(endpoint.scheme, endpoint.host, endpoint.port, timeout)
    try:
        conn.request("GET", f"{endpoint.base}{path}", headers=auth_headers(endpoint.token))
        response = conn.getresponse()
        return (True, None) if response.status == 200 else (False, f"http_{response.status}")
    except OSError:
        return False, UNREACHABLE
    except http.client.HTTPException:
        return False, "bad_response"
    finally:
        conn.close()


def with_ensurer(ensurer, expires_at_ms, closed, attempt, failed=None):
    """attempt()'s result. When it raises OSError, failed() runs, and unless ensurer is None or closed() the service
    is started through ensurer and attempt() runs once more once it is ready; None when closed() turns true while it
    waits for that."""
    for retried in (False, True):
        try:
            return attempt()
        except OSError:
            if failed is not None:
                failed()
            if retried or ensurer is None or closed():
                raise
            ensurer.request()
            deadline = time.monotonic() + min(60.0, expires_at_ms / 1000 - time.time())
            while True:
                step = min(CUT_POLL, max(0.0, deadline - time.monotonic()))
                waited = time.monotonic()
                ready = ensurer.wait_ready(step)
                if closed():
                    return None
                if ready:
                    break
                # wait_ready answers False before its timeout only once the ensure ended without ready; half a step
                # leaves room for timer slack.
                if time.monotonic() >= deadline or time.monotonic() - waited < step / 2:
                    raise


def read_capped(response):
    """response's body; one over MAX_BODY bytes is a failed read and raises http.client.HTTPException."""
    body = response.read(MAX_BODY + 1)
    if len(body) > MAX_BODY:
        raise http.client.HTTPException("body_too_large")
    return body


def request_stream(conn, base, token, body):
    """POST <base>/speech_stream with the JSON body on conn: the response, its C2 lines unread."""
    conn.request("POST", f"{base}/speech_stream", body, {"Content-Type": "application/json", **auth_headers(token)})
    return conn.getresponse()


class SpeechRelay:
    def __init__(self, tts_url, epoch, character, language, buffer=512, clock=time.monotonic, token=None,
                 ensurer=None, engine=None, package=None):
        """tts_url: the remote TTS service's address; None for an engine that runs here, which has none.
        character, language: the TTS voice of the character on screen (its card's tts block).
        package: the id of the package whose voice model speaks her; None for a user's voice.
        token: the TTS service's bearer token; None sends no Authorization header.
        ensurer: a ServiceEnsurer that starts the TTS when it is unreachable; None reports unreachable at once.
        engine: callable(relay) -> the Engine that synthesizes each clause; GsvRemoteEngine when None."""
        from voice.providers.gsv_remote import GsvRemoteEngine  # gsv_remote imports this module
        if tts_url is None:
            self.scheme = self.host = self.port = None
            self.base = ""
        else:
            parts = endpoint(tts_url)
            self.scheme = parts.scheme
            self.host, self.port, self.base = parts.hostname, port(parts), parts.path.rstrip("/")
        self.epoch = str(epoch)
        self.character, self.language, self.package = character, language, package
        self.token = token
        self.ensurer = ensurer
        self.lines = Feed(buffer)  # C2 lines for /speech; its seq is their stream_seq
        self._current = None
        self._speeches = OrderedDict()
        self._lock = threading.Lock()
        self._wake = threading.Condition(self._lock)  # an utterance got a clause, was ended or stopped
        self._utterance = None  # the latest begin_utterance
        self._utterances = OrderedDict()
        self.clock = clock
        self.generation = None  # agentd's current turn_generation; None compares nothing
        self.on_event = None  # T1 trace: callable(kind, speech_id, attrs)
        self.tuning = None  # callable: the on-screen character's voice tuning request fields; None sends none
        self.text_language = None  # callable: the language lines are written in (zh, en, ja), None the voice's
        self.on_screen = None  # callable: the on-screen character's id, whose interface voice an engine reads
        self.gain = None  # callable: the speaker gain each speech.begin carries; None sends 1.0
        self._paces = OrderedDict()  # a Breeze voice's samples per _estimated_samples sample by voicing and language
        self.engine = (engine or GsvRemoteEngine)(self)

    def speak(self, turn_id, text, generation=None):
        """Start a new speech for a finished line; a running one ends as superseded first."""
        stopped = []
        with self._lock:
            self._stop(self._current, "superseded", stopped)
            speech = self._current = _Speech(turn_id, secrets.token_hex(6), generation, text, enqueued=self.clock())
            _remember(self._speeches, speech.speech_id, speech)
        self._settle(stopped)
        threading.Thread(target=self._run, args=(speech, text), daemon=True).start()
        return speech.speech_id

    def begin_utterance(self, turn_id, generation=None, trace_id=None, interrupt_policy="immediate"):
        """Open a line spoken clause by clause; the previous one ends by its own interrupt_policy."""
        utterance = _Utterance(secrets.token_hex(6), turn_id, generation, trace_id or new_trace_id(),
                               interrupt_policy, f"{self.character}.{self.language}.default")
        stopped = []
        with self._lock:
            before = self._utterance
            if before is not None:
                before.cut = before.cut or self._audible(before)
                self._end(before, "superseded", stopped)
            self._utterance = utterance
            _remember(self._utterances, utterance.utterance_id, utterance)
        self._settle(stopped)
        threading.Thread(target=self._work, args=(utterance, before), daemon=True).start()
        return utterance.utterance_id

    def add_clause(self, utterance_id, text, text_language=None, *, prepared=None, emotion=None):
        """Queue the utterance's next clause: its speech_id, None once the utterance was ended or stopped.
        text_language: the language (zh, en, ja) the clause is written in when it is not the reply's.
        emotion: the clause's emotion marker, None for none."""
        with self._lock:
            utterance = self._utterances[utterance_id]
            if utterance.closed or utterance.stopped:
                return None
            index = len(utterance.clauses)
            speech = _Speech(utterance.turn_id, secrets.token_hex(6), utterance.generation, text, enqueued=self.clock())
            speech.text_language = text_language
            speech.emotion = emotion
            speech.prepared = prepared
            speech.after = utterance.clauses[-1] if utterance.clauses else None
            # clause_id is the utterance_id plus the index: unique within the utterance, apart from speech_id.
            speech.v2 = {"utterance_id": utterance_id, "clause_id": f"{utterance_id}.c{index}",
                         "clause_index": index, "spoken_text_revision": 1,
                         "voice_profile_id": utterance.voice_profile_id, "interrupt_policy": utterance.policy,
                         "turn_generation": utterance.generation if utterance.generation is not None else 0,
                         "trace_id": utterance.trace_id}
            utterance.clauses.append(speech)
            utterance.queue.append(speech)
            _remember(self._speeches, speech.speech_id, speech)
            self._wake.notify_all()
            return speech.speech_id

    def end_utterance(self, utterance_id):
        """No more clauses come; the utterance is over once the queued ones have gone out."""
        with self._lock:
            self._utterances[utterance_id].closed = True
            self._wake.notify_all()

    def cancel_utterance(self, utterance_id, reason="client_cancel", immediate=False):
        """Stop an utterance by its interrupt_policy, or as immediate whatever its policy; what _cut returns."""
        stopped = []
        try:
            with self._lock:
                return self._cut(self._utterances[utterance_id], reason, stopped, immediate)
        finally:
            self._settle(stopped)

    def utterance(self, utterance_id):
        """Snapshot of the clauses: clause_index, clause_id, speech_id, text, state (None until over),
        played (the avatar host's latest receipt state, None before any)."""
        with self._lock:
            return tuple({"clause_index": c.v2["clause_index"], "clause_id": c.v2["clause_id"],
                          "speech_id": c.speech_id, "text": c.text, "state": c.state, "played": c.played}
                         for c in self._utterances[utterance_id].clauses)

    def was_cut(self, utterance_id):
        """True when a cancel or a newer utterance ended the utterance while the renderer still played it or had more
        of it to play (_audible); False once it left the history."""
        with self._lock:
            utterance = self._utterances.get(utterance_id)
            return utterance is not None and utterance.cut

    def heard_utterance(self, utterance_id):
        """What the user heard: the clauses the avatar host reported ended or played past, the played part of one whose
        renderer was lost, the heard part of an interrupted one, nothing after it; their words, without inline
        sounds."""
        parts = []
        with self._lock:
            clauses = self._utterances[utterance_id].clauses
            for n, clause in enumerate(clauses):
                # The host plays them in order: one it was playing when a later one began playing was played whole,
                # though its own end receipt was lost or is still on its way. A later one with no playback proves nothing.
                over = clause.played in PLAYING and any(
                    later.began or later.played_samples > 0
                    for later in clauses[n + 1:])
                if clause.interrupted and not over:
                    parts.append(self._heard_locked(clause)[0])
                    break
                if clause.played == "unknown" and clause.played_samples > 0:
                    # Its renderer went away or fell silent: what it reported playing was heard, up to the whole text.
                    parts.append(self._heard_locked(clause, cut=True)[0])
                    continue
                if over or clause.played == "ended" or clause.keep and clause.state is None:  # a kept one is played whole
                    parts.append(unsounded(clause.text))
        return "".join(parts)

    def utterance_of(self, speech_id):
        speech = self._speeches.get(speech_id)
        return speech.v2["utterance_id"] if speech is not None and speech.v2 is not None else None

    def clause_of(self, speech_id):
        speech = self._speeches.get(speech_id)
        return speech.v2["clause_id"] if speech is not None and speech.v2 is not None else None

    def clause_ref(self, speech_id):
        """{utterance_id, clause_id, spoken_text_revision} of a clause, None when it is no clause."""
        speech = self._speeches.get(speech_id)
        if speech is None or speech.v2 is None:
            return None
        return {key: speech.v2[key] for key in ("utterance_id", "clause_id", "spoken_text_revision")}

    def _cut(self, utterance, reason, stopped, immediate=False):
        """The speech_id of the first clause it cut that streamed or played, True when it only stopped clauses
        still to come, False when it had nothing left to request or play."""
        live = utterance.stopped is None and not utterance.finished.is_set() \
            or any(self._playing(c) for c in utterance.clauses)
        if not live:
            return False
        cut = next((c.speech_id for c in utterance.clauses if self._playing(c)), True)
        utterance.cut = utterance.cut or self._audible(utterance)
        self._end(utterance, reason, stopped, interrupt=True, immediate=immediate)
        return cut

    def _audible(self, utterance):
        """Whether ending the utterance now cuts what the user hears: a clause plays by its receipts, or, while no
        clause's renderer was lost (a gone or stale receipt) with no receipt for a later clause since, one is still
        requested or estimated to play."""
        # The renderer plays clauses in order: one without a receipt before a clause that began playing no longer
        # plays, as its receipts were lost or the renderer that came back never got it.
        began = max((n for n, c in enumerate(utterance.clauses) if c.began), default=-1)
        playing = [c for n, c in enumerate(utterance.clauses)
                   if self._playing(c) and (c.played is not None or n > began)]
        if any(c.played is not None for c in playing):
            return True
        lost = [n for n, c in enumerate(utterance.clauses) if c.played == "unknown"]
        if lost and not any(c.played is not None for c in utterance.clauses[lost[-1] + 1:]):
            return False
        return bool(playing) or utterance.stopped is None and not utterance.finished.is_set()

    def _end(self, utterance, reason, stopped, interrupt=False, immediate=False):
        """No more of its clauses are requested. Under immediate (its policy, or the flag) the one streaming is
        cut too; under clause_end it streams to its end and the synthesized ones after the one playing are dropped."""
        utterance.stopped = utterance.stopped or reason
        for clause in utterance.queue:
            clause.reason, clause.state, clause.prepared = reason, "cancelled", None
            clause.done.set()
        utterance.queue.clear()
        self._wake.notify_all()
        if utterance.policy == "immediate" or immediate:
            for clause in utterance.clauses:
                if interrupt and self._playing(clause):
                    clause.interrupted = True
                self._stop(clause, reason, stopped)
            return
        streaming = self._current if self._current in utterance.clauses and not self._current.done.is_set() \
            else None
        current = next((c for c in utterance.clauses if self._playing(c)), None) or streaming
        if current is None:
            return
        if current is streaming:
            streaming.keep = True
        for clause in utterance.clauses[utterance.clauses.index(current) + 1:]:
            if clause is streaming:
                self._stop(clause, reason, stopped)
            elif clause.state == "ready":
                clause.reason, clause.state = reason, "cancelled"

    def _work(self, utterance, before):
        # The TTS synthesizes one request at a time. One stopped while it waits ends at once and hands
        # its wait on, so the utterance after it still waits for the one still synthesizing.
        while before is not None:
            if before.finished.wait(CUT_POLL):
                before = before.waits_on
            elif utterance.stopped is not None:
                utterance.waits_on = before
                break
        from voice.voice_provider import ENGINE_INFO  # voice_provider imports this module
        grouped = ENGINE_INFO[self.engine.provider].clauses == "breeze"
        try:
            while True:
                with self._wake:
                    while not utterance.queue and not utterance.closed and utterance.stopped is None:
                        self._wake.wait()
                    if utterance.stopped is not None or not utterance.queue:
                        break
                    group = self._group(utterance) if grouped else [utterance.queue[0]]
                    if not group:
                        break
                    speech = self._current = utterance.queue.popleft()
                if grouped:
                    self._run_group(utterance, group)
                else:
                    self._run(speech, speech.text)
        finally:
            utterance.finished.set()

    def cancel(self, reason="client_cancel", immediate=False):
        """Cancel the speech playing now: the speech_id cut (True when only clauses still to come were),
        False when none plays.

        Synthesis outruns playback: after `complete` the avatar host still plays its buffer until playback_end,
        so a cancel then only marks the speech interrupted (the stream has already ended).
        An utterance still being requested or played is stopped by its interrupt_policy instead,
        or as immediate when immediate is set."""
        stopped = []
        try:
            with self._lock:
                if self._utterance is not None:
                    cut = self._cut(self._utterance, reason, stopped, immediate)
                    if cut:
                        return cut
                speech = self._current
                if not self._playing(speech):
                    return False
                if not speech.done.is_set():
                    self._stop(speech, reason, stopped)
                speech.interrupted = True
                return speech.speech_id
        finally:
            self._settle(stopped)

    def wake_readers(self):
        """Wakes the /speech readers waiting on lines; once this relay is no longer server.speech they end."""
        with self.lines.cv:
            self.lines.cv.notify_all()

    def busy(self):
        """True while the latest speech plays by the avatar host's receipts, or, before any, streams or is estimated to play;
        or any clause of the latest utterance is queued or does."""
        with self._lock:
            utterance = self._utterance
            return self._playing(self._current) \
                or utterance is not None and any(self._playing(c) for c in utterance.clauses)

    def played(self):
        """The avatar host's latest receipt state for the latest speech; None before any."""
        with self._lock:
            speech = self._current
            if speech is None:
                return None
            self._expire(speech)
            return speech.played

    def turn_of(self, speech_id):
        speech = self._speeches.get(speech_id)
        return speech.turn_id if speech is not None else None

    def receipt(self, speech_id, state, sample, rate, reason=None):
        """The avatar host's playback receipt: (applied, why), why one of unknown_speech, superseded, already_ended."""
        with self._lock:
            speech = self._speeches.get(speech_id)
            if speech is None:
                return False, "unknown_speech"
            # An old speech's end still settles that speech (what was heard of it); its progress is moot.
            if speech.generation is not None and self.generation is not None and not speech.keep \
                    and speech.generation != self.generation and state not in ("ended", "interrupted", "failed"):
                return False, "superseded"
            self._expire(speech)
            if speech.played in OVER:
                return False, "already_ended"
            if state == "interrupted" and reason in PLAYER_GONE:
                state = "unknown"
            elif state == "interrupted":
                speech.interrupted = True
            elif state == "ended":
                speech.interrupted = False  # it played to its end before a cut that marked it
            speech.played, speech.receipt_at = state, self.clock()
            speech.played_samples = round(sample * SAMPLE_RATE / rate)
            speech.began = speech.began or state in PLAYING or speech.played_samples > 0
            return True, None

    def heard(self, speech_id):
        """(the part of the text the user heard, the whole text): the played share when interrupted, else all; words
        only, without inline sounds."""
        with self._lock:
            return self._heard_locked(self._speeches[speech_id])

    @staticmethod
    def _estimated_samples(text):
        """Approximate spoken duration in C2 samples when synthesis was cut before `complete`."""
        return sum(int(SAMPLE_RATE * (0.07 if ord(ch) < 128 else 0.22)) for ch in text)

    @staticmethod
    def _heard_locked(speech, cut=False):
        """heard() of speech; cut: its played share also when no interrupted receipt marked it."""
        text = unsounded(speech.text)
        if not (speech.interrupted or cut):
            return text, text
        if speech.total_samples is None:  # cut while synthesizing: estimate against sent audio and spoken-rate baseline
            if speech.played_samples <= 0 or not text:
                return "", text
            total = max(speech.sent_samples, SpeechRelay._estimated_samples(text))
            share = min(1.0, max(0.0, speech.played_samples / total)) if total > 0 else 0.0
            return text[:round(len(text) * share)], text
        # The silence after each segment holds no words: only the samples played inside a segment's speech count.
        segments = speech.segments or [(0, speech.total_samples)]
        spoken = sum(samples for _, samples in segments)
        heard = sum(min(max(speech.played_samples - start, 0), samples) for start, samples in segments)
        share = heard / spoken if spoken > 0 else 0.0
        return text[:round(len(text) * share)], text

    def _expire(self, speech):
        if speech.played not in PLAYING:
            return
        total = speech.total_samples if speech.total_samples is not None else speech.sent_samples
        left = max(0, total - speech.played_samples) / SAMPLE_RATE
        if self.clock() > speech.receipt_at + left + RECEIPT_STALE:
            speech.played = "unknown"

    def _playing(self, speech):
        if speech is None or speech.interrupted or speech.state == "cancelled":
            return False
        if speech.played is not None:
            self._expire(speech)
            return speech.played in PLAYING
        if not speech.done.is_set():
            return True
        return not speech.reason and speech.playback_end is not None and self.clock() < speech.playback_end

    def interrupted(self):
        """turn_id of the latest utterance when a cut left part of it unsaid, else of the latest speech when
        cancel() cut it, else None."""
        with self._lock:
            utterance = self._utterance
            if utterance is not None and any(c.interrupted or c.state == "cancelled" for c in utterance.clauses):
                return utterance.turn_id
            speech = self._current
            return speech.turn_id if speech is not None and speech.interrupted else None

    def cancel_speech(self, speech_id, reason="client_cancel"):
        """Cancel one speech by id: "cancelled", "ended" (already over) or "unknown".
        A clause cuts its whole utterance as immediate while the utterance still takes clauses or any of its clauses
        is queued, synthesizing or playing, also when the avatar host's interrupted receipt for the clause came first."""
        stopped = []
        try:
            with self._lock:
                speech = self._speeches.get(speech_id)
                if speech is None:
                    return "unknown"
                if speech.v2 is not None:
                    utterance = self._utterances[speech.v2["utterance_id"]]
                    live = not speech.done.is_set() or any(self._playing(c) for c in utterance.clauses) \
                        or not utterance.closed and utterance.stopped is None
                    if live and self._cut(utterance, reason, stopped, immediate=True):
                        return "cancelled"
                    return "ended"
                if speech.done.is_set():
                    if not self._playing(speech):
                        return "ended"
                    speech.interrupted = True  # stream over, the renderer still plays it: as cancel() does
                    return "cancelled"
                self._stop(speech, reason, stopped)
                return "cancelled"
        finally:
            self._settle(stopped)

    def _stop(self, speech, reason, stopped):
        """Marks the speech cut; one that streams goes into stopped, for _settle once the lock is released."""
        if speech is None or speech.done.is_set():
            return
        speech.reason = speech.reason or reason
        if speech.stream is None or not speech.stream.close():
            return  # still connecting or ensuring: the worker sees the close when that ends, before any line
        stopped.append(speech)

    def _settle(self, stopped):
        for speech in stopped:
            speech.done.wait(5)  # its end line must precede the next speech.begin

    def _connection(self, scheme, host, port):
        return connect(scheme, host, port, CONNECT_S)

    def _request(self, text, text_language, ids, v2, emotion=None):
        from voice.voice_provider import ENGINE_INFO  # voice_provider imports this module
        language = text_language or (self.text_language() if self.text_language else None)
        shaper = SHAPERS[ENGINE_INFO[self.engine.provider].shaper]
        spoken = shaper(text) if (language or self.language or "").startswith("zh") else text
        return ClauseRequest(spoken, self.character, self.language, ids, v2, int(time.time() * 1000) + EXPIRES_MS,
                             self.tuning() if self.tuning else {}, language, self.on_screen() if self.on_screen else None,
                             self.package, emotion)

    def prepare_local(self, text, current):
        """During push-to-talk only. A remote voice must never be requested to predict a future utterance."""
        from voice.voice_provider import ENGINE_INFO  # voice_provider imports this module
        if not ENGINE_INFO[self.engine.provider].prepare_local or self.busy() or not current():
            return None
        request = self._request(text, None, {}, None)
        voicing = self._voicing(request)
        chunks = []
        stream = self.engine.synthesize_clause(request)
        try:
            for chunk in stream:
                if not current() or not isinstance(chunk, AudioChunk):
                    return None
                chunks.append(chunk)
        except EngineError:
            return None
        finally:
            stream.close()
        if chunks and current():
            return _Prepared(request, chunks, voicing)
        return None

    def _voicing(self, request):
        voicing = getattr(self.engine, "voicing", None)
        return None if voicing is None else voicing(request)

    def prepared_for(self, prepared, text):
        if prepared is None:
            return False
        from voice.voice_provider import ENGINE_INFO  # voice_provider imports this module
        before = prepared.request
        now = self._request(text, None, {}, None)
        return ENGINE_INFO[self.engine.provider].prepare_local and all(getattr(before, key) == getattr(now, key)
            for key in ("text", "voice", "language", "tuning", "text_language", "character", "package")) \
            and prepared.voicing == self._voicing(now)

    def _ids(self, speech):
        return {"session_epoch": self.epoch, "turn_id": speech.turn_id, "speech_id": speech.speech_id}

    def _superseded(self, speech):
        """Whether speech is cut, marking it superseded once agentd's turn moved past the generation it was for."""
        if speech.generation is not None and self.generation is not None and not speech.keep \
                and speech.generation != self.generation:
            speech.reason = speech.reason or "superseded"
        return bool(speech.reason)

    def _run(self, speech, text):
        dispatched = self.clock()
        from voice.providers.c2_writer import c2_items  # c2_writer imports this module
        request = self._request(text, speech.text_language, self._ids(speech), speech.v2, speech.emotion)
        out, failure = _Out(self, speech, dispatched), EMPTY_STREAM
        stream = speech.prepared if self.prepared_for(speech.prepared, text) else self.engine.synthesize_clause(request)
        speech.prepared = None
        with self._lock:
            speech.stream = stream
            if speech.reason:
                stream.close()
        try:
            for item in c2_items(stream, request, self.engine):
                if self._superseded(speech) or out.put(item.line):
                    break
        except EngineError as e:
            failure = e.code
        except (ValueError, KeyError):
            failure = BAD_STREAM
        finally:
            stream.close()
            out.finish(failure)

    def _group(self, utterance):
        """Holding the lock, for a Breeze voice: the clauses from the head of the queue to request together, [] once
        the utterance was stopped meanwhile. A line's first clause goes alone and at once; later ones wait while more
        than PACE_S of audio is still to play and the group could still grow."""
        queue = utterance.queue
        if queue[0] is utterance.clauses[0]:
            return [queue[0]]
        while utterance.stopped is None and not utterance.closed and queue \
                and len(self._run_of(queue)) == len(queue):
            ahead = max((c.playback_end for c in utterance.clauses if c.playback_end is not None),
                        default=0) - self.clock()
            if ahead <= pacing.PACE_S:
                break
            self._wake.wait(ahead - pacing.PACE_S)
        return self._run_of(queue) if utterance.stopped is None and queue else []

    def _run_of(self, queue):
        """The queued clauses from the head on that can share one request: the same emotion and text language, no
        prepared audio, GROUP_S of estimated speech at most (the head alone may exceed it)."""
        head = queue[0]
        group, total = [head], self._estimated_samples(head.text)
        for clause in list(queue)[1:] if head.prepared is None else ():
            total += self._estimated_samples(clause.text)
            if clause.prepared is not None or (clause.emotion, clause.text_language) \
                    != (head.emotion, head.text_language) or total > pacing.GROUP_S * SAMPLE_RATE:
                break
            group.append(clause)
        return group

    def _run_group(self, utterance, group):
        """Breeze: the group (_group) in one engine request, its first clause already taken as _current. Each clause
        keeps its own C2 stream: Cuts gives each its share of the audio, a later one leaves the queue as its share
        begins, and the request is dropped once the next one was cut. The last clause ends with its pause (pause_s)
        unless the line is over."""
        from voice.providers.c2_writer import C2Writer  # c2_writer imports this module
        first = group[0]
        dispatched = self.clock()
        voice = self._request(first.text, first.text_language, {}, None)
        pace_key = repr((self._voicing(voice), voice.text_language))
        pace = self._paces.get(pace_key, 1.0)
        while len(group) > 1 and pace * sum(self._estimated_samples(c.text) for c in group) \
                > pacing.GROUP_S * SAMPLE_RATE:
            group = group[:-1]  # the rest stays queued for the next request
        text = "".join(clause.text for clause in group)
        request = self._request(text, first.text_language, self._ids(first), first.v2, first.emotion)
        stream = first.prepared if len(group) == 1 and self.prepared_for(first.prepared, text) \
            else self.engine.synthesize_clause(request)
        first.prepared = None
        with self._lock:
            first.stream = stream
            if first.reason:
                stream.close()

        def writer(speech):
            clause = self._request(speech.text, speech.text_language, self._ids(speech), speech.v2, speech.emotion)
            return C2Writer(clause, self.engine.kind, self.engine.provider)

        def take(index):
            """The group's clause index as it becomes current, None when it was cut first."""
            clause = group[index]
            with self._lock:
                if clause.reason:
                    return None
                utterance.queue.popleft()  # clause heads it: a cut empties the queue and gives each clause its reason
                self._current, clause.stream = clause, stream
                return clause

        speech, index, out, write = first, 0, _Out(self, first, dispatched), writer(first)
        cuts, rate, samples, failure = None, None, 0, EMPTY_STREAM

        def put(lines):
            """Publishes the current clause's lines; False once it was cut, which may happen while they were written."""
            for line in lines:
                if self._superseded(speech):
                    return False
                out.put(line)
            return True

        def deliver(pieces):
            """Puts each (clause index, pcm) into its clause's stream; False once the group stops short."""
            nonlocal speech, index, out, write
            for at, pcm in pieces:
                while at > index:
                    if not put(write.finish()):
                        return False
                    out.finish(EMPTY_STREAM)
                    speech = take(index + 1)
                    if speech is None:
                        return False
                    index, out, write = index + 1, _Out(self, speech, self.clock()), writer(speech)
                if self._superseded(speech) or not put(write.feed(AudioChunk(pcm, rate))):
                    return False
            return True

        try:
            going = True
            for item in stream:
                if not isinstance(item, AudioChunk) or rate not in (None, item.sample_rate):
                    raise ValueError("not audio at one rate")
                if cuts is None:
                    rate = item.sample_rate
                    cuts = pacing.Cuts(self._ends(group, rate, pace), rate)
                samples += len(item.pcm) // 2
                going = deliver(cuts.feed(item.pcm))
                if not going:
                    break
            if going and cuts is not None and not self._superseded(speech) and deliver(cuts.end()):
                with self._lock:
                    over = utterance.closed and not utterance.queue
                pause = write.silence(round(pacing.pause_s(speech.text) * rate)) \
                    if not over and index == len(group) - 1 and write.rate is not None else []
                if put(pause) and put(write.finish()):
                    if index == len(group) - 1:
                        expected = sum(map(self._estimated_samples, (c.text for c in group))) * rate / SAMPLE_RATE
                        _remember(self._paces, pace_key, min(2.0, max(0.5, 0.7 * pace + 0.3 * samples / expected)))
                    for rest in range(index + 1, len(group)):  # the audio never reached them
                        if take(rest) is not None:
                            _Out(self, group[rest], self.clock()).finish(EMPTY_STREAM)
        except EngineError as e:
            failure = e.code
        except (ValueError, KeyError):
            failure = BAD_STREAM
        finally:
            stream.close()
            out.finish(failure)

    def _ends(self, group, rate, pace):
        """Where each boundary between the group's clauses is expected, in samples at rate and the voice's pace."""
        ends, total = [], 0
        for clause in group[:-1]:
            total += self._estimated_samples(clause.text)
            ends.append(round(total * pace * rate / SAMPLE_RATE))
        return ends

    def _event(self, kind, speech, attrs):
        if self.on_event is not None:
            self.on_event(kind, speech.speech_id, attrs)
