import re

from daemon.constants import MAX_MESSAGE, say_text
from daemon.line import Message
from plugins.manifest import text as pick


def _quote(value):
    return isinstance(value, dict) and set(value) == {"text", "app"} and say_text(value["text"], MAX_MESSAGE) \
        and isinstance(value["app"], (str, type(None)))


def run(server, plugin_id, action_id, typed=None, quote=None, look_window=None):
    store = server.user_plugins
    found = store.installed(plugin_id)
    if found is None:
        return 404, {"error": "unknown_plugin"}
    if found.manifest is None:
        return 409, {"error": "plugin_broken", "plugin": plugin_id, "reason": found.reason}
    if not store.on(plugin_id):
        return 409, {"error": "plugin_off", "plugin": plugin_id}
    action = next((a for a in found.manifest.actions if a["id"] == action_id), None)
    if action is None:
        return 404, {"error": "unknown_action"}
    inputs = action["inputs"]
    if "typed" in inputs and not say_text(typed, MAX_MESSAGE):
        return 400, {"error": "input_missing", "input": "typed"}
    if "selection" in inputs and not _quote(quote):
        return 400, {"error": "input_missing", "input": "selection"}
    if "screenshot" in inputs and look_window is None:
        return 400, {"error": "input_missing", "input": "screenshot"}
    prompt = pick(action["prompt"], server.reply_language_now())
    values = store.values(plugin_id)
    prompt = re.sub(r"\{(\w+)\}", lambda m: str(values[m[1]]) if m[1] in values else m[0], prompt)
    if "typed" in inputs:
        prompt += "\n\n" + typed
    name = f"{plugin_id}.{action_id}"
    return server.say(Message(prompt, remember=False, look="screenshot" in inputs,
                              look_window=look_window if "screenshot" in inputs else None,
                              quote=quote if "selection" in inputs else None, surface="plugin:" + name, plugin=name))
