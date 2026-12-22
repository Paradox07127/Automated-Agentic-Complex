"""A user plug-in's action run as one line of hers: its prompt with the plug-in's settings filled in, plus what the user
handed over. The turn offers no tool and writes no memory (character_agent.integration turn_mode)."""
import re

from plugins.manifest import text as pick

MAX_TYPED = 2000  # characters of typed text, as a desktop /say


def _typed(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= MAX_TYPED


def _quote(value):
    return isinstance(value, dict) and set(value) == {"text", "app"} and _typed(value["text"]) \
        and isinstance(value["app"], (str, type(None)))


def run(server, plugin_id, action_id, typed=None, quote=None, look_window=None):
    """(status, body): what server.say answers, or the refusal of a plug-in that cannot run or an input not handed over."""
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
    if "typed" in inputs and not _typed(typed):
        return 400, {"error": "input_missing", "input": "typed"}
    if "selection" in inputs and not _quote(quote):
        return 400, {"error": "input_missing", "input": "selection"}
    if "screenshot" in inputs and look_window is None:
        return 400, {"error": "input_missing", "input": "screenshot"}
    prompt = pick(action["prompt"], server.reply_language_now())
    values = store.values(plugin_id)
    # One pass: a value holding "{key}" stays as it is.
    prompt = re.sub(r"\{(\w+)\}", lambda m: str(values[m[1]]) if m[1] in values else m[0], prompt)
    if "typed" in inputs:
        prompt += "\n\n" + typed
    name = f"{plugin_id}.{action_id}"
    return server.say(prompt, source="text", remember=False, look="screenshot" in inputs,
                      look_window=look_window if "screenshot" in inputs else None,
                      quote=quote if "selection" in inputs else None, surface="plugin:" + name, plugin=name)
