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
    chat: object = None  # the ChatModel that answers in place of the key


@dataclass(frozen=True)
class ReplyEnd:
    serial: int
    reason: str = "completed"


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
class Ended:
    reason: str


TERRA = "gpt-6.1-terra"
LUNA = "gpt-6-luna"
CLOUD = (TERRA, LUNA)
FATAL = ("invalid_key", "model_denied", "quota", "chat_unavailable")  # what a new connection or another question cannot get past


def _stream(model):
    def factory(config):
        from live.stream import Stream
        return Stream(config, model)
    return factory


PROVIDERS = {name: _stream(name) for name in CLOUD}


def open_session(name, config):
    if config.chat:
        return _stream(name)(config)
    if name not in PROVIDERS:
        raise ProviderError("no_model")
    return PROVIDERS[name](config)
