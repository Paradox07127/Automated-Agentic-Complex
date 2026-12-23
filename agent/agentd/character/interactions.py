from dataclasses import asdict, dataclass
from types import MappingProxyType


@dataclass(frozen=True)
class InteractionPreset:
    name: str
    threshold: float
    need_rate: float
    focus_walk_probability: float

    def describe(self):
        return asdict(self)


PRESETS = MappingProxyType({
    "balanced": InteractionPreset("balanced", .5, 1.0, .5),
    "active": InteractionPreset("active", .3, 1.33, .65),
})


def preset(name):
    try:
        return PRESETS[name]
    except KeyError:
        raise ValueError(f"unknown interaction preset: {name!r}") from None
