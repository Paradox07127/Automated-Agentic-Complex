"""The non-blocking interface between the live session and its model connection."""
from dataclasses import dataclass, field
from typing import Iterator, Protocol

from live.commands import Command, SHAPES
from live.metrics import Timings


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
    timings: Timings = field(default_factory=Timings)
    normalized: bool = False
    page_text: bool = False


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
    points: tuple = ()
    angles: tuple = ()
    speed: float = 0
    breaks: tuple = ()
    typography: tuple = ()


@dataclass(frozen=True)
class Transcript:
    text: str
    mode: str
    revision: int


@dataclass(frozen=True)
class Unmark:
    id: str


@dataclass(frozen=True)
class Interrupted:
    """This request is no longer usable. The provider connection itself is still healthy."""
    reason: str
    revision: int
    frame_seq: int | None = None


@dataclass(frozen=True)
class Ended:
    reason: str


class Session(Protocol):
    """One open session. frame, text and dismissed queue and return at once, and do nothing once close was called."""

    def frame(self, seq: int, jpeg: str, width: int, height: int, window_id: int, captured_at: float, views: list | None) -> None:
        """Validated base64 JPEG, wall-clock seconds and optional per-display pixel rectangles."""

    def audio(self, phase: str, pcm: str, mode: str) -> None:
        """Ordered PCM chunks for one explicitly opened microphone turn."""

    def interrupt(self, heard: str | None = None) -> None:
        """A new local desktop command supersedes the current response. heard: what the user took in of her reply this
        cut, None when it cut none."""

    def finish(self, revision: int) -> None:
        """Retire this turn's audio and any remaining generation, keeping the shared picture."""

    def invalidate(self) -> None:
        """Forget pending and submitted context when the source is lost."""

    def text(self, text: str, mode: str) -> None:
        """A committed request. No authority is inferred from text."""

    def feedback(self, revision: int, entries: list, resume: bool = False) -> None:
        """Attach input receipts to subsequent pictures. Resume only when a fresh picture is available."""

    def cut(self, revision: int) -> None:
        """Cancel the reply in progress and keep the request, to be asked again on a new picture."""

    def align(self, revision: int) -> None:
        """A new connection takes over at the session's revision, before any event is read from it."""

    def dismissed(self, mark_id: str) -> None:
        """The user closed the session's mark mark_id."""

    def events(self) -> Iterator[Command | Say | Mark | Transcript | Unmark | Interrupted | Ended]:
        """Blocks for the next event; Ended is the last one, and once close was called no more come."""

    def close(self) -> None:
        ...


REALTIME = "gpt-realtime-2.1"
MINI = "gpt-realtime-2.1-mini"
CLOUD = (REALTIME, MINI)


def _realtime(config, name):
    from live.realtime import Realtime
    return Realtime(config, model=name)


PROVIDERS = {name: (lambda config, model=name: _realtime(config, model)) for name in CLOUD}


def open_session(name, config):
    """A Session of the provider name; ProviderError("no_model") when no provider has that name."""
    factory = PROVIDERS.get(name)
    if factory is None:
        raise ProviderError("no_model")
    return factory(config)
