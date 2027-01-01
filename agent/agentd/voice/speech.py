"""C2 speech relay: agentd is the only TTS client and forwards each clause's lines to the avatar host under its own ids.
A stream agentd cuts short ends with one synthesized `cancelled` line, so the avatar host always sees an end."""
from collections import OrderedDict, deque, namedtuple
from contextlib import contextmanager
from dataclasses import replace
import http.client
import math
import re
import secrets
import threading
import time
from urllib.parse import urlsplit

from brain.markers import unsounded
from character.feed import Feed
from infra.platform import connect_tcp
from traces.trace_store import new_trace_id
from voice.providers.base import ENGINE_INFO, AudioChunk, ClauseRequest, EngineError
from voice.providers.c2_writer import SAMPLE_RATE, C2Writer, c2_items
from voice import pacing
from voice.reasons_generated import (BAD_STREAM, CONNECTION_LOST, EMPTY_STREAM, ENGINE_BROKE, UNREACHABLE,
                                     UNSUPPORTED_NO_REFERENCE)
from voice.spoken import spoken_breeze, spoken_english, spoken_zh

EXPIRES_MS = 120_000  # how long an engine may take to become ready for a clause
CONNECT_S = 5  # seconds a TTS host gets to accept the connection
ENDS = ("complete", "cancelled")
EVENTS = ("speech.begin", "segment", "audio") + ENDS
HISTORY = 256  # recent utterances kept for playback receipts and cancellation
# The TTS text language of each reply language.
TEXT_LANGUAGES = {"zh-Hans": "zh", "en": "en", "ja": "ja"}
MAX_BODY = 1 << 20  # bytes of a JSON reply from a TTS service read at most
PLAYING = ("started", "buffering", "resumed", "degraded")  # renderer receipts that leave the speech playing
OVER = ("ended", "interrupted", "failed", "unknown")
# Interruptions that do not cut the line. A failed stream loses only the rest of that clause.
STREAM_FAILURES = ("speech_stream_cancelled", "speech_stream_stalled")
PLAYER_GONE = (CONNECTION_LOST, *STREAM_FAILURES)
TTS_GONE = (UNREACHABLE, ENGINE_BROKE)  # failures that end the rest of the utterance too
# Seconds past the rest of its audio a renderer may stay silent, as it sends receipts only on a change.
RECEIPT_STALE = 10.0
DRY_S = 0.3  # seconds without audio to play inside a request from which an engine counts as too slow for her speech
SMOOTH_REQUESTS = 6  # requests in a row that must keep up before "auto" has her start early again
CUT_POLL = 0.25  # seconds; the longest a cut waits to end a wait on the utterance before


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
    """A clause already synthesized: its request and chunks, and the engine's voicing(request) from before synthesis.
    made: for a line spoken whole, how many clauses from this one on the request holds; else 0. failure: why there is no
    audio, when the engine is not to be asked again."""

    def __init__(self, request, chunks, voicing, made=0, failure=None):
        self.request, self.chunks, self.voicing, self.made, self.failure = request, chunks, voicing, made, failure


class _Replay:
    """The ClauseStream of a _Prepared's chunks."""

    def __init__(self, chunks):
        self.chunks, self.stopped = chunks, False

    def __iter__(self):
        for chunk in self.chunks:
            if self.stopped:
                return
            yield chunk

    def close(self):
        self.stopped = True
        return True


class _Lateness:
    """How long playback had to wait for a request's audio at worst, the first of it or the rest: seconds."""

    def __init__(self, due=None):
        """due: clock time the audio before the request plays to, None when its first audio is not waited for."""
        self.seconds, self.end, self.kept = 0.0, due, 0.0  # end: clock time the audio that came plays to

    def came(self, now, kept):
        """kept: seconds all the request's audio so far plays."""
        if self.end is not None:
            self.seconds = max(self.seconds, now - self.end)
        self.end, self.kept = max(self.end or now, now) + kept - self.kept, kept


class _Speech:
    def __init__(self, turn_id, generation, text, enqueued, v2):
        self.enqueued = enqueued
        self.v2 = v2  # the clause fields of its speech.begin
        self.turn_id, self.speech_id = turn_id, secrets.token_hex(6)
        self.generation = generation  # turn_generation it was spoken for; None is never compared
        self.text = text  # what went to synthesis
        self.text_language = None  # the language it is written in, when not the reply's
        self.emotion = None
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
        self.stream = None  # its engine's ClauseStream from its request to its end
        self.prepared = None  # the _Prepared it is played from, until its end
        self.done = threading.Event()
        self.after = None  # the clause before it, which the renderer plays first
        self.state = None  # ready | failed | cancelled once over; cancelled also when a clause_end cut drops it
        self.keep = False  # a clause_end cut lets this stream run to its end whatever the generation
        self.replaces = self.replaced_by = None  # hold() has the clause spoken again as another speech


class _Utterance:
    def __init__(self, turn_id, generation, trace_id, policy):
        self.utterance_id = secrets.token_hex(6)
        self.turn_id, self.generation, self.trace_id, self.policy = turn_id, generation, trace_id, policy
        self.clauses = []  # _Speech per clause, in clause_index order
        self.queue = deque()  # clauses not requested yet
        self.revision, self.base = 1, 0  # spoken_text_revision, and the clauses before its first one
        self.closed = False  # end_utterance: no more clauses come
        self.stopped = None  # why its clauses are no longer requested
        self.cut = False  # a cancel or a newer utterance ended it while the user still heard it or had more to hear
        self.stream_failed = False
        self.missed = False  # a clause failed without audio, so no playback receipt will settle it
        self.whole = False  # Breeze: she begins once the audio of the whole line is made
        self.making = None  # the engine's stream of a request made ahead for that
        self.finished = threading.Event()  # its worker is gone: the TTS is free for the next utterance
        self.waits_on = None  # the utterance before, when this one was stopped before that one finished


class _Out:
    """One clause's C2 lines on their way to /speech: our ids on each, the begin's gain, its first audio and its end."""

    def __init__(self, relay, speech, dispatched):
        """dispatched: clock time the relay took the clause from its queue."""
        self.relay, self.speech, self.dispatched = relay, speech, dispatched
        self.ids = relay._ids(speech)
        self.provider_start = relay.clock()
        self.last_seq, self.ended, self.first_audio, self.done = None, False, None, False

    def _publish(self, line):
        with self.relay._lock:
            if line["event"] == "complete":  # with the line: from now on cancel() must name this clause
                self.speech.total_samples = line["total_samples"]
            if self.speech.speech_id in self.relay._speeches:
                self.relay.lines.publish(None, line)

    def put(self, line):
        """Publishes the engine's next line; True once it ended the clause. ValueError or KeyError for a bad line."""
        relay, speech = self.relay, self.speech
        line = {**_line(line, self.last_seq), **self.ids}
        event = line["event"]
        if event == "speech.begin":
            line["gain"] = relay.gain()  # read as it goes out: a volume change applies from the next line
        self.last_seq = line["seq"]
        first = event == "audio" and self.first_audio is None
        if event == "audio":
            speech.sent_samples += line["samples"]
            if first:
                self.first_audio = relay.clock()
        elif event == "segment":
            speech.segments.append((line["start_sample"], line["speech_samples"]))
        self._publish(line)
        if first:
            relay.on_event("speech.first_audio", speech.speech_id, {
                "relay_wait_ms": round((self.dispatched - speech.enqueued) * 1000),
                "relay_prepare_ms": round((self.provider_start - self.dispatched) * 1000),
                "provider_first_audio_ms": round((self.first_audio - self.provider_start) * 1000),
            })
        if event == "complete":
            relay.on_event("speech.finished", speech.speech_id, {"total_samples": line["total_samples"]})
            if self.first_audio is not None:
                before = speech.after.playback_end if speech.after is not None else None
                start = self.first_audio if before is None else max(self.first_audio, before)
                speech.playback_end = start + line["total_samples"] / SAMPLE_RATE
        elif event == "cancelled":  # the TTS ended it itself
            relay.on_event("speech.finished", speech.speech_id,
                           {"total_samples": speech.sent_samples, "cancelled": True})
        self.ended = event in ENDS
        return self.ended

    def finish(self, failure):
        """The clause is over: a stream cut short gets its cancelled line, one that never began a speech.failed
        event with failure. A stream agentd did not cut ends failed with failure, not cancelled. Once only."""
        if self.done:
            return
        self.done = True
        relay, speech = self.relay, self.speech
        skipped = ()
        if not speech.reason and not self.ended and not speech.sent_samples:
            with relay._lock:
                utterance = relay._utterances.get(speech.v2["utterance_id"])
                if utterance is not None:
                    utterance.missed = True
                    if failure in TTS_GONE:
                        skipped = [clause.speech_id for clause in utterance.queue]
                        relay._stop_queue(utterance, failure)
        if self.last_seq is None and not speech.reason:
            # nothing reached /speech, so the renderer never saw a begin; the end goes out as an event.
            relay.on_event("speech.failed", speech.speech_id, {"reason": failure})
        if self.last_seq is not None and not self.ended:
            self._publish({"event": "cancelled", **self.ids, "seq": self.last_seq + 1,
                           "reason": speech.reason or "error", "last_sample_sent": speech.sent_samples})
            end = {"cancelled": True} if speech.reason else {"failed": True, "reason": failure}
            relay.on_event("speech.finished", speech.speech_id, {"total_samples": speech.sent_samples, **end})
        for speech_id in skipped:
            relay.on_event("speech.failed", speech_id, {"reason": failure})
        speech.state = "ready" if speech.total_samples is not None else "cancelled" if speech.reason else "failed"
        with relay._lock:  # _stop takes a speech without a stream that is not done for one still connecting
            speech.done.set()
            speech.stream = speech.prepared = None


def _why(error):
    """The speech.failed reason of what a Breeze request raised."""
    if isinstance(error, EngineError):
        return error.code
    return UNSUPPORTED_NO_REFERENCE if isinstance(error, OSError) else BAD_STREAM


def redact_speech(lines, turn_ids):
    """The replay outlives the relay, including when the character no longer has a voice."""
    lines.redact(lambda item: None if item["data"]["turn_id"] in turn_ids else item)


def _remember(table, key, value):
    """Puts value in the OrderedDict table under key, returning the value evicted beyond HISTORY."""
    table[key] = value
    if len(table) > HISTORY:
        return table.popitem(last=False)[1]


Endpoint = namedtuple("Endpoint", "scheme host port base token")


def endpoint(url, token=None):
    """The Endpoint of a usable TTS address: http or https, without user information; ValueError for another."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password \
            or re.search(r"[\x00-\x20\x7f]", parts.hostname):
        raise ValueError("TTS URL must be an http:// or https:// endpoint without user information")
    return Endpoint(parts.scheme, parts.hostname, parts.port or (443 if parts.scheme == "https" else 80),
                    parts.path.rstrip("/"), token)


# `at` below is an Endpoint or the SpeechRelay, whose address and token are read at each use.

def connect(at, timeout):
    # HTTPSConnection's default context verifies the peer certificate and hostname.
    connection = http.client.HTTPSConnection if at.scheme == "https" else http.client.HTTPConnection
    conn = connection(at.host, at.port, timeout=timeout)
    conn._create_connection = connect_tcp  # a TTS that is down is reported at once on Windows too
    return conn


def auth_headers(token):
    return {"Authorization": f"Bearer {token}"} if token else {}


def get(conn, at, path):
    """GET <base><path> on conn: the response, its body unread."""
    conn.request("GET", f"{at.base}{path}", headers=auth_headers(at.token))
    return conn.getresponse()


def probe(at, path, timeout):
    """GET <base><path> on a new connection, its body left unread: (True, None) on 200, else (False, http_<status> |
    unreachable | bad_response)."""
    conn = connect(at, timeout)
    try:
        response = get(conn, at, path)
        return (True, None) if response.status == 200 else (False, f"http_{response.status}")
    except OSError:
        return False, UNREACHABLE
    except http.client.HTTPException:
        return False, "bad_response"
    finally:
        conn.close()


def read_capped(response):
    """response's body; one over MAX_BODY bytes is a failed read and raises http.client.HTTPException."""
    body = response.read(MAX_BODY + 1)
    if len(body) > MAX_BODY:
        raise http.client.HTTPException("body_too_large")
    return body


class SpeechRelay:
    def __init__(self, tts_url, epoch, clock=time.monotonic, token=None, *, engine):
        """tts_url: None for an engine that runs here. engine: callable(relay) -> the engine that synthesizes each clause."""
        self.scheme, self.host, self.port, self.base, self.token = \
            Endpoint(None, None, None, "", token) if tts_url is None else endpoint(tts_url, token)
        self.epoch = str(epoch)
        self.lines = Feed(512)  # C2 lines for /speech, the server's own feed once she speaks there
        self._current = None
        self._speeches = {}  # speech_id -> clause, for as long as its utterance is kept
        self._lock = threading.Lock()
        self._wake = threading.Condition(self._lock)  # an utterance got a clause, was ended or stopped
        self._utterance = None  # the latest begin_utterance
        self._utterances = OrderedDict()
        self._held_until = 0.0  # clock time until which hold() keeps every clause back
        self.clock = clock
        self.current_generation = lambda: None  # agentd's current turn_generation; None compares nothing
        self.on_event = lambda kind, speech_id, attrs: None
        self.voice = lambda: (None, None, None)  # callable: the on-screen character's TTS voice, its language and package
        self.tuning = dict  # callable: the on-screen character's voice tuning request fields
        self.text_language = lambda: None  # the language lines are written in (zh, en, ja), None the voice's
        self.on_screen = lambda: None  # the on-screen character's id, whose interface voice an engine reads
        self.gain = lambda: 1.0  # the speaker gain each speech.begin carries
        self.phrasing = lambda: "quick"  # the voice_phrasing setting, which only a Breeze voice follows
        self._dry = deque(maxlen=SMOOTH_REQUESTS)  # of the latest Breeze requests: whether playback outran the engine
        self._paces = OrderedDict()  # a Breeze voice's Cuts.heard_pace() by voicing and language
        self.engine = engine(self)

    language = property(lambda self: self.voice()[1])

    def begin_utterance(self, turn_id, generation=None, trace_id=None, interrupt_policy="immediate"):
        """Open a line spoken clause by clause; the previous one ends by its own interrupt_policy."""
        utterance = _Utterance(turn_id, generation, trace_id or new_trace_id(), interrupt_policy)
        phrasing = self.phrasing() if ENGINE_INFO[self.engine.provider].breeze else None
        utterance.whole = phrasing == "whole" or phrasing == "auto" and any(self._dry)
        with self._cutting() as stopped:
            before = self._utterance
            if before is not None:
                before.cut = before.cut or self._audible(before)
                self._end(before, "superseded", stopped)
            self._utterance = utterance
            if expired := _remember(self._utterances, utterance.utterance_id, utterance):
                self._forget_clauses(expired)
        threading.Thread(target=self._work, args=(utterance, before), daemon=True).start()
        return utterance.utterance_id

    def _forget_clauses(self, utterance):
        for clause in utterance.clauses:
            while clause is not None:
                del self._speeches[clause.speech_id]
                clause = clause.replaces

    def forget(self, turn_ids):
        """Stop and remove every revision and its replay."""
        with self._lock:
            for uid, utterance in tuple(self._utterances.items()):
                if utterance.turn_id not in turn_ids:
                    continue
                self._end(utterance, "client_cancel", [], immediate=True)
                self._forget_clauses(utterance)
                utterance.clauses.clear()  # another worker can still wait on this utterance
                del self._utterances[uid]
                if utterance is self._utterance:
                    self._utterance = None
            if self._current is not None and self._current.speech_id not in self._speeches:
                self._current = None
            redact_speech(self.lines, turn_ids)

    def add_clause(self, utterance_id, text, text_language=None, *, prepared=None, emotion=None):
        """Queue the utterance's next clause: its speech_id, None once the utterance was ended or stopped.
        text_language: the language (zh, en, ja) the clause is written in when it is not the reply's."""
        with self._lock:
            utterance = self._utterances.get(utterance_id)
            if utterance is None or utterance.closed or utterance.stopped:
                return None
            index = len(utterance.clauses)
            speech = _Speech(utterance.turn_id, utterance.generation, text, self.clock(), {
                "utterance_id": utterance_id, "clause_id": f"{utterance_id}.c{index}",
                "clause_index": index - utterance.base, "spoken_text_revision": utterance.revision,
                "interrupt_policy": utterance.policy,
                # A live line belongs to no chat turn, but the player drops anything older than the latest turn.
                "turn_generation": utterance.generation if utterance.generation is not None else self.current_generation() or 0,
                "trace_id": utterance.trace_id})
            speech.text_language, speech.emotion, speech.prepared = text_language, emotion, prepared
            speech.after = utterance.clauses[-1] if utterance.clauses else None
            utterance.clauses.append(speech)
            utterance.queue.append(speech)
            self._speeches[speech.speech_id] = speech
            self._wake.notify_all()
            return speech.speech_id

    def end_utterance(self, utterance_id):
        """No more clauses come. Whether playback reported a failed stream before closure."""
        with self._lock:
            if utterance := self._utterances.get(utterance_id):
                utterance.closed = True
                self._wake.notify_all()
                return utterance.stream_failed

    def hold(self, seconds):
        """Sends no clause for the next seconds or until release(). What the latest utterance has left, from the clause
        playing on, is queued to be spoken once more in a new revision: those clauses' clause_ref()s. A later call only
        holds for longer."""
        with self._lock:
            held, self._held_until = self._held() > 0, self.clock() + seconds
            utterance = self._utterance
            if held or utterance is None or utterance.stopped is not None:
                return []
            clauses, queue = utterance.clauses, utterance.queue
            # As in _audible: the renderer plays them in order.
            began = max((n for n, c in enumerate(clauses) if c.began), default=0)
            first = next((n for n, c in enumerate(clauses) if n >= began and self._playing(c)), len(clauses))
            if first == len(clauses) and utterance.closed:
                return []
            utterance.revision, utterance.base = utterance.revision + 1, first
            queue.clear()
            for n, old in enumerate(clauses[first:], first):
                new = _Speech(old.turn_id, old.generation, old.text, self.clock(),
                              {**old.v2, "clause_index": n - first, "spoken_text_revision": utterance.revision})
                new.text_language, new.emotion = old.text_language, old.emotion
                new.prepared, old.prepared = old.prepared, None
                new.after = clauses[n - 1] if n else None
                new.replaces, old.replaced_by = old, new
                old.interrupted = True
                self._stop(old, "superseded", [])
                clauses[n] = new
                queue.append(new)
                self._speeches[new.speech_id] = new
            if utterance.making is not None:  # after its clause has its reason: what came until now is not the whole take
                utterance.making.close()
            if utterance.finished.is_set():
                utterance.finished = threading.Event()
                threading.Thread(target=self._work, args=(utterance, None), daemon=True).start()
            return [self.clause_ref(c.speech_id) for c in clauses[first:]]

    def release(self):
        """Ends hold()."""
        with self._lock:
            self._held_until = 0.0
            self._wake.notify_all()

    def _held(self):
        """Seconds hold() still keeps every clause back."""
        return max(0.0, self._held_until - self.clock())

    def cancel_utterance(self, utterance_id):
        """Stop an utterance at once, whatever its interrupt_policy; what _cut returns."""
        with self._cutting() as stopped:
            utterance = self._utterances.get(utterance_id)
            return utterance is not None and self._cut(utterance, "client_cancel", stopped, immediate=True)

    def utterance(self, utterance_id):
        """Snapshot of the clauses; state is None until over, played None before any receipt."""
        with self._lock:
            utterance = self._utterances.get(utterance_id)
            if utterance is None:
                return ()
            return tuple({"clause_index": c.v2["clause_index"], "clause_id": c.v2["clause_id"],
                          "speech_id": c.speech_id, "text": c.text, "state": c.state,
                          "played": self._played_as(c).played}
                         for c in utterance.clauses)

    def was_cut(self, utterance_id):
        """Whether to settle what was heard. A partial stream waits for the last clause's playback."""
        with self._lock:
            utterance = self._utterances.get(utterance_id)
            return utterance is not None and (utterance.cut or utterance.missed or utterance.stream_failed and utterance.closed
                                              and utterance.clauses[-1].played in OVER)

    def heard_utterance(self, utterance_id):
        """The words the user heard: the clauses played whole, the played part of one whose renderer was lost, the heard
        part of an interrupted one, nothing after it."""
        parts = []
        with self._lock:
            utterance = self._utterances.get(utterance_id)
            if utterance is None:
                return ""
            clauses = [self._played_as(c) for c in utterance.clauses]
            for n, clause in enumerate(clauses):
                # The host plays them in order: one it was playing when a later one began playing was played whole,
                # though its own end receipt was lost or is still on its way. A later one with no playback proves nothing.
                over = clause.played in PLAYING and any(
                    later.began or later.played_samples > 0
                    for later in clauses[n + 1:])
                if over or clause.played == "ended":
                    parts.append(unsounded(clause.text))
                elif clause.interrupted or clause.played in ("unknown", "interrupted", "failed") or clause.replaces is not None:
                    heard = self._heard_locked(clause)
                    earlier = clause.replaces
                    while earlier is not None:
                        heard = max(heard, self._heard_locked(earlier), key=len)
                        earlier = earlier.replaces
                    parts.append(heard)
                    if clause.interrupted:
                        break
                elif clause.keep and clause.state is None:
                    parts.append(unsounded(clause.text))
        return "".join(parts)

    @staticmethod
    def _played_as(speech):
        """The latest revision with playback receipts, or the original before any."""
        while speech.played is None and speech.replaces is not None:
            speech = speech.replaces
        return speech

    def added_as(self, speech_id):
        """The speech_id add_clause gave a clause that hold() has spoken again; any other speech_id itself."""
        speech = self._speeches.get(speech_id)
        while speech is not None and speech.replaces is not None:
            speech = speech.replaces
        return speech_id if speech is None else speech.speech_id

    def _v2(self, speech_id):
        """A clause's fields; {} for an unknown speech_id."""
        speech = self._speeches.get(speech_id)
        return speech.v2 if speech else {}

    def utterance_of(self, speech_id):
        return self._v2(speech_id).get("utterance_id")

    def clause_of(self, speech_id):
        return self._v2(speech_id).get("clause_id")

    def clause_ref(self, speech_id):
        """{utterance_id, clause_id, spoken_text_revision} of a clause as it is spoken last, None for an unknown speech_id."""
        speech = self._speeches.get(speech_id)
        while speech is not None and speech.replaced_by is not None:
            speech = speech.replaced_by
        return speech and {key: speech.v2[key] for key in ("utterance_id", "clause_id", "spoken_text_revision")}

    def _cut(self, utterance, reason, stopped, immediate=False):
        """The speech_id of the first clause it cut that streamed or played, True when it only stopped clauses
        still to come, False when it had nothing left to request or play."""
        cut = next((c.speech_id for c in utterance.clauses if self._playing(c)), None)
        if cut is None and (utterance.stopped is not None or utterance.finished.is_set()):
            return False
        utterance.cut = utterance.cut or self._audible(utterance)
        self._end(utterance, reason, stopped, interrupt=True, immediate=immediate)
        return cut or True

    def _audible(self, utterance):
        """Whether ending the utterance now cuts what the user hears: a clause plays by its receipts, or, unless its
        renderer is lost, one is still requested or estimated to play."""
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

    def _stop_queue(self, utterance, reason):
        utterance.stopped = utterance.stopped or reason
        state = "failed" if reason in TTS_GONE else "cancelled"
        for clause in utterance.queue:
            clause.reason, clause.state, clause.prepared = reason, state, None
            clause.done.set()
        utterance.queue.clear()
        if utterance.making is not None:
            utterance.making.close()
        self._wake.notify_all()

    def _end(self, utterance, reason, stopped, interrupt=False, immediate=False):
        """No more of its clauses are requested. Under immediate (its policy, or the flag) the one streaming is
        cut too; under clause_end it streams to its end and the synthesized ones after the one playing are dropped."""
        self._stop_queue(utterance, reason)
        if utterance.policy == "immediate" or immediate:
            for clause in utterance.clauses:
                if interrupt and self._playing(clause):
                    clause.interrupted = True
                if self._stop(clause, reason, stopped):
                    utterance.finished.set()  # it asks the TTS for nothing: the next utterance need not wait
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
        grouped, finished = ENGINE_INFO[self.engine.provider].breeze, utterance.finished
        try:
            while True:
                if grouped and utterance.whole:
                    self._make(utterance)
                with self._wake:
                    while utterance.stopped is None and (self._held() if utterance.queue else not utterance.closed):
                        self._wake.wait(self._held() if utterance.queue else None)
                    if utterance.stopped is not None or not utterance.queue:
                        finished.set()  # under the lock: hold() starts another worker once it is set
                        break
                    group = self._group(utterance) if grouped else [utterance.queue[0]]
                    if not group:
                        continue
                    speech = self._current = utterance.queue.popleft()
                if grouped:
                    self._run_group(utterance, group)
                else:
                    self._run(speech)
        finally:
            finished.set()

    def cancel(self, reason="client_cancel", immediate=False):
        """Cancel the latest utterance by its interrupt_policy, or as immediate; then, or when it had nothing left, the
        clause an utterance before still plays to its end: the speech_id cut (True when only clauses still to come were),
        False when none plays."""
        with self._cutting() as stopped:
            cut = self._utterance is not None and self._cut(self._utterance, reason, stopped, immediate)
            # The avatar host ends one utterance per speech_id: audio it has whole is told first, the rest by the next cut.
            if cut and (not immediate or cut is not True and self._speeches[cut].total_samples is not None):
                return cut
            for speech in [c for u in self._utterances.values() for c in u.clauses if self._playing(c)]:
                self._stop(speech, reason, stopped)
                speech.interrupted = True  # after `complete` the avatar host still plays its buffer
                cut = speech.speech_id
            return cut

    def close(self):
        """Cuts every line for good, one that plays to its end too: per utterance the speech_ids it had still to play."""
        with self._cutting() as stopped:
            left = [[c.speech_id for c in u.clauses if self._playing(c)] for u in self._utterances.values()]
            for utterance in self._utterances.values():
                self._cut(utterance, "voice_closed", stopped, immediate=True)
            return [clauses for clauses in left if clauses]

    def busy(self):
        """Whether the latest speech or a clause of the latest utterance streams, plays or waits to."""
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

    def goes_on(self, speech_id):
        """Whether the user is still to hear some of the clause's line: a clause plays or waits, or another may come."""
        with self._lock:
            speech = self._speeches.get(speech_id)
            if speech is None or speech.interrupted and speech.replaced_by is None:
                return False
            utterance = self._utterances[speech.v2["utterance_id"]]
            return not utterance.closed and utterance.stopped is None or any(self._playing(c) for c in utterance.clauses)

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
            if self._stale(speech) and state not in ("ended", "interrupted", "failed"):
                return False, "superseded"
            if speech.played in OVER and speech.receipt_at is not None:
                return False, "already_ended"
            if state == "interrupted" and reason == CONNECTION_LOST:
                state = "unknown"
            elif state == "failed" or state == "interrupted" and reason in STREAM_FAILURES:
                self._utterances[speech.v2["utterance_id"]].stream_failed = True
            elif state == "interrupted":
                speech.interrupted = True
            elif state == "ended":
                speech.interrupted = False  # it played to its end before a cut that marked it
            speech.played, speech.receipt_at = state, self.clock()
            speech.played_samples = round(sample * SAMPLE_RATE / rate)
            speech.began = speech.began or state in PLAYING or speech.played_samples > 0
            if speech.replaced_by is not None and not self._utterances[speech.v2["utterance_id"]].cut \
                    and not (state == "ended" and self._drop_repeat(speech)):
                return False, "superseded"
            return True, None

    def _drop_repeat(self, speech):
        """Whether hold()'s repeat of a clause that was heard whole after all was still queued: it is then over unsaid."""
        repeat = speech
        while repeat.replaced_by is not None:
            repeat = repeat.replaced_by
        utterance = self._utterances[speech.v2["utterance_id"]]
        if repeat not in utterance.queue:
            return False
        utterance.queue.remove(repeat)
        utterance.base += 1  # the clauses after it are the revision's first
        for clause in utterance.queue:
            clause.v2["clause_index"] -= 1
        repeat.state, repeat.prepared = "ready", None
        repeat.done.set()
        self._wake.notify_all()
        return True

    @staticmethod
    def _estimated_samples(text):
        """Approximate spoken duration in C2 samples when synthesis was cut before `complete`."""
        return sum(int(SAMPLE_RATE * (0.07 if ord(ch) < 128 else 0.22)) for ch in text)

    @staticmethod
    def _heard_locked(speech):
        """The confirmed prefix of this revision, without inline sounds."""
        text = unsounded(speech.text)
        if speech.played == "ended":
            return text
        if speech.total_samples is None:  # cut while synthesizing: estimate against sent audio and spoken-rate baseline
            if speech.played_samples <= 0 or not text:
                return ""
            total = max(speech.sent_samples, SpeechRelay._estimated_samples(text))
            return text[:round(len(text) * min(1.0, speech.played_samples / total))]
        # The silence after each segment holds no words: only the samples played inside a segment's speech count.
        segments = speech.segments or [(0, speech.total_samples)]
        spoken = sum(samples for _, samples in segments)
        heard = sum(min(max(speech.played_samples - start, 0), samples) for start, samples in segments)
        share = heard / spoken if spoken > 0 else 0.0
        return text[:round(len(text) * share)]

    def _expire(self, speech):
        if speech.played not in PLAYING or speech.played == "buffering" and not speech.done.is_set():
            return
        total = speech.total_samples if speech.total_samples is not None else speech.sent_samples
        left = max(0, total - speech.played_samples) / SAMPLE_RATE
        if self.clock() > speech.receipt_at + left + RECEIPT_STALE:
            speech.played, speech.receipt_at = "unknown", None  # inferred, so a later receipt still applies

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
        """turn_id of the latest utterance when a cut left part of it unsaid, else None."""
        with self._lock:
            utterance = self._utterance
            if utterance is not None and any(c.interrupted or c.state == "cancelled" for c in utterance.clauses):
                return utterance.turn_id
            return None

    def cancel_speech(self, speech_id, reason="client_cancel"):
        """Cancel by the speech_id of a clause: "cancelled", "ended" (already over), "replaced" or "unknown".
        It cuts the whole utterance as immediate while the utterance still takes clauses or any of its clauses
        is queued, synthesizing or playing, also when the avatar host's interrupted receipt for the clause came first."""
        with self._cutting() as stopped:
            speech = self._speeches.get(speech_id)
            if speech is None:
                return "unknown"
            if speech.replaced_by is not None:  # the renderer stopped it for the hold, not for good
                return "replaced"
            utterance = self._utterances[speech.v2["utterance_id"]]
            live = not speech.done.is_set() or any(self._playing(c) for c in utterance.clauses) \
                or not utterance.closed and utterance.stopped is None
            return "cancelled" if live and self._cut(utterance, reason, stopped, immediate=True) else "ended"

    @contextmanager
    def _cutting(self):
        """Holds the lock for a block that puts the streams it cuts (_stop) in the yielded list, then waits until they
        ended: their end line must precede the next speech.begin."""
        stopped = []
        with self._lock:
            yield stopped
        for speech in stopped:
            speech.done.wait(5)

    def _stop(self, speech, reason, stopped):
        """Marks the speech cut; one that streams goes into stopped. True for one still connecting: its worker sees
        the close when that ends, before any request."""
        if speech.done.is_set():
            return False
        speech.reason = speech.reason or reason
        if speech.stream is None or not speech.stream.close():
            return True
        stopped.append(speech)
        return False

    def request(self, text, text_language=None, ids={}, v2={}, emotion=None):
        voice, language, package = self.voice()
        return self.request_for(text, voice, language, self.tuning(), self.on_screen(), package,
                                text_language=text_language or self.text_language(), ids=ids, v2=v2, emotion=emotion)

    def request_for(self, text, voice, language, tuning, character, package, *, text_language=None, ids, v2={}, emotion=None):
        written_in, reads_english = text_language or language or "", ENGINE_INFO[self.engine.provider].reads_english
        if written_in.startswith("zh"):
            spoken = spoken_breeze(text) if reads_english else spoken_zh(text)
        else:
            spoken = spoken_english(text) if written_in == "en" and reads_english else text
        return ClauseRequest(spoken, voice, language, ids, v2, int(time.time() * 1000) + EXPIRES_MS,
                             tuning, text_language, character, package, emotion)

    def _clause_request(self, speech):
        return self.request(speech.text, speech.text_language, self._ids(speech), speech.v2, speech.emotion)

    def prepare_local(self, text, current):
        """During push-to-talk only. A remote voice must never be requested to predict a future utterance."""
        if not ENGINE_INFO[self.engine.provider].local or self.busy() or not current():
            return None
        request = self.request(text)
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
        return _Prepared(request, chunks, voicing) if chunks and current() else None

    def prepared(self, text, chunks):
        """add_clause's prepared for text whose AudioChunks are at hand."""
        return _Prepared(self.request(text), chunks, None)

    def _voicing(self, request):
        voicing = getattr(self.engine, "voicing", None)
        return None if voicing is None else voicing(request)

    def prepared_for(self, prepared, text):
        """Whether prepared is what text would sound like now."""
        if prepared is None:
            return False
        now = self.request(text)
        return self._matches(prepared, now, self._voicing(now))

    def _matches(self, prepared, now, voicing):
        before = prepared.request
        return (prepared.made or ENGINE_INFO[self.engine.provider].local) and all(getattr(before, key) == getattr(now, key)
            for key in ("text", "voice", "language", "tuning", "text_language", "character", "package")) \
            and prepared.voicing == voicing

    def _ids(self, speech):
        return {"session_epoch": self.epoch, "turn_id": speech.turn_id, "speech_id": speech.speech_id}

    def _stale(self, speech):
        """Whether agentd's turn moved past the generation speech was for."""
        current = self.current_generation()
        return speech.generation is not None and current is not None and not speech.keep and speech.generation != current

    def _superseded(self, speech):
        """Whether speech is cut, marking it superseded once it is stale."""
        if self._stale(speech):
            speech.reason = speech.reason or "superseded"
        return bool(speech.reason)

    def _stream(self, speech, request, voicing=None):
        """The prepared audio when it still fits, else the engine's stream of request."""
        prepared = speech.prepared
        if prepared is not None and prepared.failure:
            raise EngineError(prepared.failure)
        stream = _Replay(prepared.chunks) if prepared is not None and self._matches(prepared, request, voicing) \
            else self.engine.synthesize_clause(request)
        with self._lock:
            speech.stream = stream
            if speech.reason:
                stream.close()
        return stream

    def _run(self, speech):
        dispatched = self.clock()
        out, failure = _Out(self, speech, dispatched), EMPTY_STREAM
        stream = None
        try:
            request = self._clause_request(speech)
            stream = self._stream(speech, request)
            for line in c2_items(stream, request, self.engine):
                if self._superseded(speech) or out.put(line):
                    break
        except EngineError as e:
            failure = e.code
        except OSError:
            failure = UNREACHABLE
        except (ValueError, KeyError):
            failure = BAD_STREAM
        finally:
            if stream is not None:
                stream.close()
            out.finish(failure)

    def _group(self, utterance):
        """Holding the lock, for a Breeze voice: the clauses from the head of the queue to request together, [] once the
        utterance was stopped or hold() keeps them back. The first goes alone; later ones wait while more than PACE_S of
        audio is still to play, also those made ahead: sent at once, a long reply would overrun the lines feed."""
        queue = utterance.queue
        if queue[0] is utterance.clauses[0]:
            return self._run_of(queue) if utterance.whole else [queue[0]]
        while utterance.stopped is None and queue and not self._held() \
                and (queue[0].prepared is not None or not utterance.closed and len(self._run_of(queue)) == len(queue)):
            ahead = max((c.playback_end for c in utterance.clauses if c.playback_end is not None),
                        default=0) - self.clock()
            if ahead <= pacing.PACE_S:
                break
            self._wake.wait(ahead - pacing.PACE_S)
        return self._run_of(queue) if utterance.stopped is None and queue and not self._held() else []

    def _run_of(self, queue):
        """The queued clauses from the head on that can share one request: the same emotion and text language, no
        prepared audio, GROUP_S of estimated speech at most (the head alone may exceed it). Those _make() put in one
        request stay together."""
        head = queue[0]
        if head.prepared is not None and head.prepared.made:
            return list(queue)[:head.prepared.made]
        group, total = [head], self._estimated_samples(head.text)
        for clause in list(queue)[1:] if head.prepared is None else ():
            total += self._estimated_samples(clause.text)
            if clause.prepared is not None or (clause.emotion, clause.text_language) \
                    != (head.emotion, head.text_language) or total > pacing.GROUP_S * SAMPLE_RATE:
                break
            group.append(clause)
        return group

    def _requests(self, group):
        """For a Breeze group: (the clauses that fit one request at her pace, the request of each, the one of all, its
        voicing, the key of her pace in _paces, her pace)."""
        first = group[0]
        voice = self._clause_request(first)
        voicing = self._voicing(voice)
        pace_key = repr((voicing, voice.text_language))
        pace = self._paces.get(pace_key, pacing.PACE)
        while first.prepared is None and len(group) > 1 and pace / pacing.PACE \
                * sum(self._estimated_samples(c.text) for c in group) > pacing.GROUP_S * SAMPLE_RATE:
            group = group[:-1]  # the rest stays queued for the next request
        requests = [voice]
        for clause in group[1:]:
            requests.append(self.request_for(clause.text, voice.voice, voice.language, voice.tuning,
                                             voice.character, voice.package, text_language=voice.text_language,
                                             ids=self._ids(clause), v2=clause.v2, emotion=clause.emotion))
        request = voice if len(group) == 1 else replace(voice, text="".join(r.text for r in requests))
        return group, requests, request, voicing, pace_key, pace

    def _make(self, utterance):
        """For a line spoken whole, unless the clause at its head is at hand already: once no more clauses come, has the
        audio of all that are queued made ahead."""
        queue = utterance.queue
        with self._wake:
            while utterance.stopped is None and not utterance.closed and not (queue and queue[0].prepared):
                self._wake.wait()
            if queue and queue[0].prepared:
                return
        while True:
            with self._wake:
                while queue and self._held():
                    self._wake.wait(self._held())
                clauses, group = list(queue), None
                while clauses and group is None:
                    head, run = clauses[0], self._run_of(clauses)
                    if head.prepared is None and not head.reason:
                        group = run
                    elif head.prepared is not None and head.prepared.failure in TTS_GONE:
                        return  # its turn ends the line
                    clauses = clauses[len(run):]
            if group is None:
                return
            self._make_group(utterance, group)

    def _make_group(self, utterance, group):
        """Has a group's request made, a second time when the first failed or likely lost words or ran on: the take
        nearer her usual pace becomes the prepared audio of the group's first clause. None is asked for a third time."""
        first, best, failure = group[0], None, None
        try:
            group, requests, request, voicing, pace_key, pace = self._requests(group)
        except (OSError, ValueError, KeyError) as e:
            group, failure = [first], _why(e)
        for _ in range(0 if failure else 2):
            try:
                chunks, cuts = self._take(utterance, first, request, requests, pace)
            except (EngineError, OSError, ValueError, KeyError) as e:
                failure = _why(e)
                continue
            if chunks is None:
                return
            heard = cuts.heard_pace()
            off = abs(math.log(max(0.01, heard) / pace)) if pace_key in self._paces else 0.0
            if best is None or off < best[0]:
                best = off, chunks, heard
            if off < math.log(pacing.OFF_PACE):
                break
        with self._lock:
            if any(clause not in utterance.queue for clause in group):
                return  # cut, held or heard after all meanwhile
            if best is None:
                for clause in group:
                    clause.prepared = _Prepared(None, (), None, 1, failure)
                return
            first.prepared = _Prepared(request, best[1], voicing, len(group))
        self._learn_pace(group, pace_key, pace, best[2])

    def _learn_pace(self, group, pace_key, pace, heard):
        """Takes the pace a request was heard at into her usual one, and tells when it was far off that."""
        if pace_key in self._paces and not 1 / pacing.OFF_PACE < heard / pace < pacing.OFF_PACE:
            self.on_event("speech.off_pace", group[-1].speech_id, {"ratio": round(heard / pace, 2), "clauses": len(group)})
        _remember(self._paces, pace_key, min(2.0, max(0.5, 0.7 * pace + 0.3 * heard)))

    def _take(self, utterance, first, request, requests, pace):
        """(all the engine's chunks for request, the Cuts of them as one clause); the chunks None once the clause first
        was cut. requests, pace: as _requests gave them."""
        # A request after the first is made while PACE_S of audio plays; the first may wait for the model to load.
        late = _Lateness(None if first.after is None else self.clock() + pacing.PACE_S)
        stream = self.engine.synthesize_clause(request)
        with self._lock:
            utterance.making = stream
        try:
            chunks, cuts = [], None
            for chunk in stream if not self._superseded(first) else ():
                if self._superseded(first):
                    return None, None
                if not isinstance(chunk, AudioChunk) or chunks and chunk.sample_rate != chunks[0].sample_rate:
                    raise ValueError("not audio at one rate")
                cuts = cuts or pacing.Cuts([sum(pacing.sounding(r.text) for r in requests)], [0], chunk.sample_rate, pace)
                cuts.feed(chunk.pcm)
                late.came(self.clock(), cuts.kept())
                chunks.append(chunk)
            if self._superseded(first):
                return None, None
            if not chunks:
                raise EngineError(EMPTY_STREAM)
            self._dry.append(late.seconds > DRY_S)
            return chunks, cuts
        finally:
            with self._lock:
                utterance.making = None
            stream.close()

    def _run_group(self, utterance, group):
        """Breeze: the group (_group) in one engine request, its first clause already taken as _current. Each clause
        keeps its own C2 stream; a later one leaves the queue as its share of the audio begins."""
        first = group[0]
        dispatched = self.clock()
        stream = None

        speech, index, out = first, 0, _Out(self, first, dispatched)
        cuts, rate, failure = None, None, EMPTY_STREAM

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
                    if not speech.done.is_set():
                        if not put(write.finish()):
                            return False
                        out.finish(EMPTY_STREAM)
                    index, speech = index + 1, group[index + 1]
                    with self._lock:
                        if speech.reason:
                            return False
                        if speech.done.is_set():
                            continue
                        utterance.queue.popleft()  # it heads the queue: those before it were taken or dropped
                        self._current, speech.stream = speech, stream
                    out, write = _Out(self, speech, self.clock()), C2Writer(requests[index], self.engine)
                if speech.done.is_set():  # _drop_repeat: heard after all, so its share of the audio is passed over
                    continue
                if self._superseded(speech) or not put(write.feed(AudioChunk(pcm, rate))):
                    return False
            return True

        try:
            group, requests, request, voicing, pace_key, pace = self._requests(group)
            stream = self._stream(first, request, voicing)
            write = C2Writer(requests[0], self.engine)
            made = isinstance(stream, _Replay)
            before = first.after.playback_end if first.after is not None else None
            going, late = True, _Lateness(before if before is not None and dispatched < before else None)
            for item in stream:
                if not isinstance(item, AudioChunk) or rate not in (None, item.sample_rate):
                    raise ValueError("not audio at one rate")
                if cuts is None:
                    rate = item.sample_rate
                    cuts = pacing.Cuts([pacing.sounding(r.text) for r in requests],
                                       [pacing.inner_marks(r.text) for r in requests], rate, pace)
                    came = self.clock()
                    begun = max(came, before or 0)
                now, last = self.clock(), came
                came = now
                left = begun + sum(c.sent_samples for c in group) / SAMPLE_RATE - now
                # The engine's pieces grow, and on a busy machine the next may take twice as long as this one did.
                # Audio made ahead is all there: where to cut it is decided at its end.
                pieces = cuts.feed(item.pcm, 0.0 if made else pacing.SPARE_S + 2.2 * (now - last) - left)
                late.came(now, cuts.kept())
                going = deliver(pieces)
                if not going:
                    break
            if going and cuts is not None and not made:
                self._dry.append(late.seconds > DRY_S)
            if going and cuts is not None and not self._superseded(speech) and deliver(cuts.end()):
                with self._lock:
                    over = utterance.closed and not utterance.queue
                pause = write.silence(round(pacing.pause_s(speech.text) * rate)) \
                    if not over and index == len(group) - 1 and write.rate is not None else []
                if (speech.done.is_set() or put(pause) and put(write.finish())) and not made:
                    self._learn_pace(group, pace_key, pace, cuts.heard_pace())
        except (EngineError, OSError, ValueError, KeyError) as e:
            failure = _why(e)
        finally:
            if stream is not None:
                stream.close()
            out.finish(failure)
