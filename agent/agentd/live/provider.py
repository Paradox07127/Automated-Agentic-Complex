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
    chat: object = None  # the ChatModel that answers when there is no key


@dataclass(frozen=True)
class Say:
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
class Interrupted:
    reason: str
    revision: int


@dataclass(frozen=True)
class Ended:
    reason: str


REALTIME = "gpt-realtime-2.1"
MINI = "gpt-realtime-2.1-mini"
CLOUD = (REALTIME, MINI)
FATAL = ("invalid_key", "model_denied", "quota", "chat_unavailable")  # what a new connection or another question cannot get past


def _realtime(model):
    def factory(config):
        from live.realtime import Realtime
        return Realtime(config, model)
    return factory


PROVIDERS = {name: _realtime(name) for name in CLOUD}


def open_session(name, config):
    if config.chat:
        return _realtime(name)(config)
    if name not in PROVIDERS:
        raise ProviderError("no_model")
    return PROVIDERS[name](config)
