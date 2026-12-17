"""Plug-in switches resolved once at daemon startup."""
from infra.plugins_generated import PLUGINS

DEFAULTS = {entry["id"]: entry["default"] for entry in PLUGINS}
REQUIRES = {entry["id"]: entry["requires"] for entry in PLUGINS}
switches = DEFAULTS.copy()
resolved = DEFAULTS.copy()


def resolve(enabled, disabled):
    switches.update({key: key not in disabled and (key in enabled or default) for key, default in DEFAULTS.items()})
    resolved.update(switches)
    # Turning one plug-in off can leave another without its prerequisite, so repeat until nothing changes.
    unmet = True
    while unmet:
        unmet = [key for key, items in REQUIRES.items() if resolved[key]
                 and not all(any(resolved[part] for part in item.split("|")) for item in items)]
        resolved.update(dict.fromkeys(unmet, False))


def on(plugin_id: str) -> bool:
    """Whether the plug-in runs: its switch is on and every `requires` item has a part that runs."""
    return resolved[plugin_id]


def switched(plugin_id: str) -> bool:
    """The plug-in's switch, whether or not its prerequisites run."""
    return switches[plugin_id]
