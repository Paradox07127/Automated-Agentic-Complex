"""The TTS engine interface: SpeechRelay asks an engine for each clause and relays what its stream yields.

Threads, not asyncio: the relay runs one worker thread per utterance and cuts a stream by closing it."""
from dataclasses import dataclass
from typing import Iterator, Literal, Protocol


@dataclass(frozen=True)
class ClauseRequest:
    text: str
    voice: str | None  # the TTS voice of the character on screen
    language: str | None
    ids: dict  # session_epoch, turn_id, speech_id
    v2: dict | None  # a clause's request fields (utterance_id, clause_id, ...); None for a whole line
    expires_at_ms: int
    tuning: dict  # the character's voice tuning request fields
    text_language: str | None = None  # the language the text is written in; None is the voice's
    character: str | None = None  # the id of the character it is spoken for, whose interface voice record an engine reads
    package: str | None = None  # the id of the package whose voice model speaks it; None for a user's voice


@dataclass(frozen=True)
class AudioChunk:
    pcm: bytes  # s16le mono
    sample_rate: int


@dataclass(frozen=True)
class TimingMark:
    start_s: float
    end_s: float | None
    unit: Literal["char", "word", "phoneme", "viseme"]
    symbol: str


@dataclass(frozen=True)
class C2Line:
    line: dict  # one C2 line as the engine sent it


class EngineError(Exception):
    """The clause failed; code is the speech.failed reason (unreachable, bad_stream, http_<status>)."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


class ClauseStream(Iterator[AudioChunk | TimingMark | C2Line]):
    """One clause's output; next() raises EngineError when the clause fails."""

    def close(self):
        """Thread-safe; a next() blocked on the engine then returns at once and the stream yields no more.
        True when the stream had begun, False when it had not: its thread then sees the close at its next check."""
        raise NotImplementedError


class Engine(Protocol):
    def synthesize_clause(self, request: ClauseRequest) -> ClauseStream: ...

    def health(self) -> tuple[bool, str | None]:
        """(ok, the failure code when not ok)."""
        ...
