from infra.plugins_generated import PLUGINS

DEFAULTS = {entry["id"]: entry["default"] for entry in PLUGINS}
REQUIRES = {entry["id"]: entry["requires"] for entry in PLUGINS}
switches = DEFAULTS.copy()
resolved = DEFAULTS.copy()


def resolve(enabled, disabled):
    switches.update({key: key not in disabled and (key in enabled or default) for key, default in DEFAULTS.items()})
    resolved.update(switches)
    unmet = True
    while unmet:
        unmet = [key for key, items in REQUIRES.items() if resolved[key]
                 and not all(any(resolved[part] for part in item.split("|")) for item in items)]
        resolved.update(dict.fromkeys(unmet, False))


def on(plugin_id: str) -> bool:
    return resolved[plugin_id]


def switched(plugin_id: str) -> bool:
    return switches[plugin_id]
