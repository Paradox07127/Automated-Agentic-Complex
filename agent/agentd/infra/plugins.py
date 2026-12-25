from infra.plugins_generated import PLUGINS

DEFAULTS = {entry["id"]: entry["default"] for entry in PLUGINS}
REQUIRES = {entry["id"]: entry["requires"] for entry in PLUGINS}
LIVE = [entry["id"] for entry in PLUGINS if entry["restart"] == "none"]
switches = DEFAULTS.copy()
resolved = DEFAULTS.copy()
owed = {}  # {id: whether it runs now} of the plug-ins whose switch is still to be handled


def resolve(enabled, disabled):
    switches.update({key: key not in disabled and (key in enabled or default) for key, default in DEFAULTS.items()})
    resolved.update(_runs())


def follow(saved):
    """Takes over the saved switches that need no restart; the plug-ins that began or ended are owed."""
    switches.update({key: on for key in LIVE if type(on := saved.get(key)) is bool})
    now = _runs()
    owed.update({key: on for key, on in now.items() if on != resolved[key]})
    resolved.update(now)


def _runs():
    """The switches, with every plug-in off that lacks one it requires."""
    runs, held = switches.copy(), True
    while held:
        held = [key for key, items in REQUIRES.items() if runs[key] and unmet(items, runs.get)]
        runs.update(dict.fromkeys(held, False))
    return runs


def on(plugin_id: str) -> bool:
    return resolved[plugin_id]


def unmet(requires, on=on):
    """The items of requires none of whose a|b parts is on."""
    return [item for item in requires if not any(map(on, item.split("|")))]


def switched(plugin_id: str) -> bool:
    return switches[plugin_id]
