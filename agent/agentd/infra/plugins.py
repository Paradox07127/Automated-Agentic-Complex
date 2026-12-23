from infra.plugins_generated import PLUGINS

DEFAULTS = {entry["id"]: entry["default"] for entry in PLUGINS}
REQUIRES = {entry["id"]: entry["requires"] for entry in PLUGINS}
switches = DEFAULTS.copy()
resolved = DEFAULTS.copy()


def resolve(enabled, disabled):
    switches.update({key: key not in disabled and (key in enabled or default) for key, default in DEFAULTS.items()})
    resolved.update(switches)
    held = True
    while held:
        held = [key for key, items in REQUIRES.items() if resolved[key] and unmet(items)]
        resolved.update(dict.fromkeys(held, False))


def follow_live(saved):
    """Takes over the switches that need no restart: nothing in agentd starts with them."""
    on = saved.get("dance")
    switches["dance"] = resolved["dance"] = on if type(on) is bool else DEFAULTS["dance"]


def on(plugin_id: str) -> bool:
    return resolved[plugin_id]


def chats() -> bool:
    return on("light_ai") or on("harness_bridge")


def unmet(requires, on=on):
    """The items of requires none of whose a|b parts is on."""
    return [item for item in requires if not any(map(on, item.split("|")))]


def switched(plugin_id: str) -> bool:
    return switches[plugin_id]
