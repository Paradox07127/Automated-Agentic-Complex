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
OPENAI_SIDE = 2560  # pixels of a picture's longer side at most: the models take more as it is, but text reads no better and costs more
FATAL = ("invalid_key", "model_denied", "quota", "chat_unavailable")  # what a new connection or another question cannot get past


def open_session(name, config):
    from live.stream import Stream
    if not config.chat and name not in CLOUD:
        raise ProviderError("no_model")
    return Stream(config, name)
