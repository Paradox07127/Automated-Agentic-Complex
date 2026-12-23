from dataclasses import asdict, dataclass
from types import MappingProxyType


@dataclass(frozen=True)
class InteractionPreset:
    name: str
    model_every: float
    proactive_speech: bool
    threshold: float
    need_rate: float
    focus_walk_probability: float

    def describe(self):
        return asdict(self)


PRESETS = MappingProxyType({
    "quiet": InteractionPreset("quiet", 600.0, False, 1.0, .5, .15),
    "balanced": InteractionPreset("balanced", 180.0, True, .5, 1.0, .5),
    "active": InteractionPreset("active", 120.0, True, .3, 1.33, .65),
})


def preset(name):
    try:
        return PRESETS[name]
    except KeyError:
        raise ValueError(f"unknown interaction preset: {name!r}") from None
