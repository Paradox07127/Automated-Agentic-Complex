from dataclasses import dataclass, field

from character_agent.services.settings import EFFORT
from live.metrics import Timings
from observation.privacy import saved_settings


class ProviderError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Preferences:
    effort: str | None = None
    response_seconds: float = 0  # zero leaves it to the engine
    stall_count: int = 3  # zero lets it keep trying


def preferences(path):
    try:
        saved = saved_settings(path, ("live_effort", "live_response_seconds", "live_stall_count"))
    except (OSError, ValueError, TypeError):
        return Preferences()
    effort, seconds, count = saved["live_effort"], saved["live_response_seconds"], saved["live_stall_count"]
    return Preferences(effort if EFFORT.fullmatch(effort) else None,
                       seconds if seconds != "" and seconds > 0 else 0,
                       int(count) if count != "" and count >= 0 and count % 1 == 0 else Preferences.stall_count)


@dataclass(frozen=True)
class Config:
    system_prompt: str
    api_key: str = field(default="", repr=False)
    timings: Timings = field(default_factory=Timings)
    page_text: bool = False
    preferences: Preferences = Preferences()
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
