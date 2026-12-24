from dataclasses import asdict, dataclass
from types import MappingProxyType

# the most she says on her own in a day, by gate.GROUPS: together the 120 calls a day models.usage gives a "thought".
# What the user's coding sessions need of them is not counted.
FREQUENT = {"thought": 60, "comment": 30, "back": 20, "stuck": 10}


@dataclass(frozen=True)
class InteractionPreset:
    name: str
    day: dict
    need_rate: float
    focus_walk_probability: float

    def describe(self):
        return asdict(self)


PRESETS = MappingProxyType({
    "balanced": InteractionPreset("balanced", {group: most // 2 for group, most in FREQUENT.items()}, 1.0, .5),
    "active": InteractionPreset("active", FREQUENT, 1.33, .65),
})


def preset(name):
    try:
        return PRESETS[name]
    except KeyError:
        raise ValueError(f"unknown interaction preset: {name!r}") from None
