"""The non-blocking interface between the live session and its model connection."""
from dataclasses import dataclass, field
from typing import Iterator, Protocol

VISUAL_GUIDE = ("Guide me through the next visible step. Use point on the relevant control if visible. "
                "I will operate the computer myself. My request: ")
SHAPES = ("box", "ring", "arrow", "label")


class ProviderError(Exception):
    """A session could not be opened; code says why."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Config:
    system_prompt: str
    frame_side: int  # the long side, in pixels, of the frames sent at most
    language: str  # the language she speaks in: zh-Hans, en or ja
    api_key: str = field(default="", repr=False)


@dataclass(frozen=True)
class Say:
    """A piece of what she says; final: the reply ends with it. seq: the frame the reply was made on."""
    text: str
    final: bool
    seq: int
    revision: int = 0


@dataclass(frozen=True)
class Mark:
    """A mark id of shape at rect {"x", "y", "width", "height"}, in pixels of frame seq. text: a label's (required for
    one). start: an arrow's tail {"x", "y"}, in the same pixels (required for one)."""
    id: str
    shape: str
    rect: dict
    seq: int
    text: str | None = None
    start: dict | None = None
    revision: int = 0


@dataclass(frozen=True)
class Transcript:
    text: str
    mode: str
    revision: int


@dataclass(frozen=True)
class Unmark:
    id: str


@dataclass(frozen=True)
class Ended:
    reason: str


class Session(Protocol):
    """One open session. frame, text and dismissed queue and return at once, and do nothing once close was called."""

    def frame(self, seq: int, jpeg: bytes, width: int, height: int, window_id: int, captured_at: float) -> None:
        """A picture of the user's front window; captured_at: wall-clock seconds."""

    def audio(self, phase: str, pcm: str, mode: str) -> None:
        """Ordered PCM chunks for one explicitly opened microphone turn."""

    def interrupt(self) -> None:
        """A new local desktop command supersedes the current response."""

    def invalidate(self) -> None:
        """Forget pending and submitted context when the source is lost."""

    def text(self, text: str) -> None:
        """What the user said, transcribed."""

    def dismissed(self, mark_id: str) -> None:
        """The user closed the session's mark mark_id."""

    def events(self) -> Iterator[Say | Mark | Transcript | Unmark | Ended]:
        """Blocks for the next event; Ended is the last one, and once close was called no more come."""

    def close(self) -> None:
        ...


REALTIME = "gpt-realtime-2.1"


def _realtime(config):
    from live.realtime import Realtime
    return Realtime(config)


PROVIDERS = {REALTIME: _realtime}


def open_session(name, config):
    """A Session of the provider name; ProviderError("no_model") when no provider has that name."""
    factory = PROVIDERS.get(name)
    if factory is None:
        raise ProviderError("no_model")
    return factory(config)
