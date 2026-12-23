"""The non-blocking interface between the live session and its model connection."""
from dataclasses import dataclass, field

from live.metrics import Timings


class ProviderError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Config:
    system_prompt: str
    api_key: str = field(default="", repr=False)
    timings: Timings = field(default_factory=Timings)
    page_text: bool = False


@dataclass(frozen=True)
class Say:
    """final: the reply ends with it. seq: the frame the reply was made on."""
    text: str
    final: bool
    seq: int
    revision: int = 0


@dataclass(frozen=True)
class Mark:
    """rect and start, an arrow's tail, in pixels of the frame it was made on."""
    id: str
    shape: str
    rect: dict
    text: str | None = None
    start: dict | None = None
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
class Interrupted:
    """This request is no longer usable. The provider connection itself is still healthy."""
    reason: str
    revision: int


@dataclass(frozen=True)
class Ended:
    reason: str


REALTIME = "gpt-realtime-2.1"
MINI = "gpt-realtime-2.1-mini"
CLOUD = (REALTIME, MINI)


def _realtime(model):
    def factory(config):
        from live.realtime import Realtime
        return Realtime(config, model)
    return factory


PROVIDERS = {name: _realtime(name) for name in CLOUD}


def open_session(name, config):
    if name not in PROVIDERS:
        raise ProviderError("no_model")
    return PROVIDERS[name](config)
