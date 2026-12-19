"""A declarative user plug-in's plugin.json, checked once where it enters agentd: at install and at the startup scan.
A plug-in runs no code; it declares settings rows and actions, each a prompt she answers in one turn."""
from dataclasses import dataclass
import json
import os
from pathlib import Path, PurePosixPath
import re

from infra.plugins import DEFAULTS

ID = re.compile(r"[a-z0-9-]{1,32}\.[a-z0-9-]{1,48}")
KEY = re.compile(r"[a-z0-9_]{1,32}")
ACTION_ID = re.compile(r"[a-z0-9-]{1,32}")
INPUTS = ("screenshot", "selection", "typed")
KINDS = ("switch", "select", "slider", "text")
# For one package, unpacked or as found in a folder.
MAX_FILES = 64
MAX_BYTES = 16 * 1024 ** 2
MAX_ICON = 256 * 1024
MAX_ACTIONS = 16
MAX_PROMPT = 4000
MAX_TEXT_VALUE = 200
ICON_TYPES = {".png": "image/png", ".svg": "image/svg+xml"}
KERNEL = "light_ai|harness_bridge"


class PluginError(Exception):
    """A package or manifest agentd refuses; str() is its code, `invalid_manifest: <field>` or `invalid_package: <what>`."""


def _need(ok, code):
    if not ok:
        raise PluginError(code)


@dataclass(frozen=True)
class Manifest:
    id: str
    name: str | dict
    description: str | dict | None
    author: str | None
    version: str | None
    icon: str | None  # path inside the package
    requires: list  # the plug-in's own, then what agentd derives
    outbound: list
    cost: str
    permissions: list
    settings: list  # rows as {key, kind, title, description, default, + options | min, max, step}
    actions: list  # {id, title, inputs, prompt}


def text(value, language):
    """A text field in language, else Chinese, else its first language."""
    if isinstance(value, str):
        return value
    return value.get(language) or value.get("zh-Hans") or next(iter(value.values()))


def _text(value, field, limit=None):
    """A text field: a string, or an object of language code to string."""
    texts = [value] if isinstance(value, str) else list(value.values()) if isinstance(value, dict) and value else None
    _need(texts is not None and all(isinstance(t, str) and t.strip() for t in texts)
          and (isinstance(value, str) or all(isinstance(k, str) and k for k in value))
          and (limit is None or all(len(t) <= limit for t in texts)), "invalid_manifest: " + field)
    return value


def _optional(data, key, check):
    return check(data[key]) if data.get(key) is not None else None


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def valid(row, value):
    """Whether value fits the settings row."""
    kind = row["kind"]
    if kind == "switch":
        return isinstance(value, bool)
    if kind == "select":
        return any(value == option["value"] for option in row["options"])
    if kind == "slider":
        return _number(value) and row["min"] <= value <= row["max"]
    return isinstance(value, str) and len(value) <= MAX_TEXT_VALUE


def _setting(data):
    _need(isinstance(data, dict), "invalid_manifest: settings")
    _need(isinstance(data.get("key"), str) and KEY.fullmatch(data["key"]), "invalid_manifest: settings.key")
    _need(data.get("kind") in KINDS, "invalid_manifest: settings.kind")
    row = {"key": data["key"], "kind": data["kind"], "title": _text(data.get("title"), "settings.title"),
           "description": _optional(data, "description", lambda v: _text(v, "settings.description"))}
    if row["kind"] == "select":
        options = data.get("options")
        _need(isinstance(options, list) and options and all(
            isinstance(o, dict) and isinstance(o.get("value"), str) for o in options), "invalid_manifest: settings.options")
        row["options"] = [{"value": o["value"], "label": _text(o.get("label"), "settings.options.label")} for o in options]
    elif row["kind"] == "slider":
        _need(all(_number(data.get(k)) for k in ("min", "max", "step"))
              and data["min"] < data["max"] and data["step"] > 0, "invalid_manifest: settings.range")
        row.update(min=data["min"], max=data["max"], step=data["step"])
    _need("default" in data and valid(row, data["default"]), "invalid_manifest: settings.default")
    row["default"] = data["default"]
    return row


def _action(data):
    _need(isinstance(data, dict), "invalid_manifest: actions")
    _need(isinstance(data.get("id"), str) and ACTION_ID.fullmatch(data["id"]), "invalid_manifest: actions.id")
    inputs = data.get("inputs", [])
    _need(isinstance(inputs, list) and all(i in INPUTS for i in inputs) and len(set(inputs)) == len(inputs),
          "invalid_manifest: actions.inputs")
    return {"id": data["id"], "title": _text(data.get("title"), "actions.title"), "inputs": inputs,
            "prompt": _text(data.get("prompt"), "actions.prompt", MAX_PROMPT)}


def _requires(value):
    _need(isinstance(value, list) and all(
        isinstance(item, str) and all(part in DEFAULTS for part in item.split("|")) for item in value),
        "invalid_manifest: requires")
    return list(dict.fromkeys(value))


def _icon(folder, value):
    _need(isinstance(value, str) and "\\" not in value, "invalid_manifest: icon")
    path = PurePosixPath(value)
    _need(not path.is_absolute() and all(part not in ("", ".", "..") for part in value.split("/"))
          and path.suffix.lower() in ICON_TYPES, "invalid_manifest: icon")
    found = folder / value
    _need(found.is_file() and found.stat().st_size <= MAX_ICON, "invalid_manifest: icon")
    return value


def files(folder):
    """The files below folder; invalid_package when a link is among them or they pass the bounds."""
    found, total = [], 0
    for top, dirs, names in os.walk(folder):
        for name in dirs + names:
            path = Path(top) / name
            # A Windows junction is no symlink to islink.
            _need(not (os.path.islink(path) or os.path.isjunction(path)), "invalid_package: link")
        for name in names:
            found.append(Path(top) / name)
            total += found[-1].stat().st_size
            _need(len(found) <= MAX_FILES, "invalid_package: files")
            _need(total <= MAX_BYTES, "invalid_package: bytes")
    return found


def load(folder):
    """The checked Manifest of the package in folder, with what agentd derives from its actions."""
    folder = Path(folder)
    files(folder)
    try:
        data = json.loads((folder / "plugin.json").read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        raise PluginError("invalid_manifest: plugin.json") from None
    _need(isinstance(data, dict), "invalid_manifest: plugin.json")
    _need(isinstance(data.get("id"), str) and ID.fullmatch(data["id"]), "invalid_manifest: id")
    rows = data.get("settings", [])
    _need(isinstance(rows, list), "invalid_manifest: settings")
    settings = [_setting(row) for row in rows]
    _need(len({row["key"] for row in settings}) == len(settings), "invalid_manifest: settings.key")
    actions = data.get("actions")
    _need(isinstance(actions, list) and 1 <= len(actions) <= MAX_ACTIONS, "invalid_manifest: actions")
    actions = [_action(action) for action in actions]
    _need(len({action["id"] for action in actions}) == len(actions), "invalid_manifest: actions.id")
    inputs = {i for action in actions for i in action["inputs"]}
    # A look or a quote is refused while screen reading is off (daemon/turns.py say).
    requires = _requires(data.get("requires", [])) + [KERNEL] + (["screen_reading"] if inputs & {"screenshot", "selection"} else [])
    outbound = ["kernel"] + (["shot"] if "screenshot" in inputs else []) + (["wintext"] if "selection" in inputs else [])
    for key in ("author", "version"):
        _need(isinstance(data.get(key), (str, type(None))), "invalid_manifest: " + key)
    return Manifest(
        id=data["id"], name=_text(data.get("name"), "name"),
        description=_optional(data, "description", lambda v: _text(v, "description")),
        author=data.get("author"), version=data.get("version"), icon=_optional(data, "icon", lambda v: _icon(folder, v)),
        requires=list(dict.fromkeys(requires)), outbound=outbound, cost="model",
        permissions=["screenRecording"] if "screenshot" in inputs else [], settings=settings, actions=actions)
