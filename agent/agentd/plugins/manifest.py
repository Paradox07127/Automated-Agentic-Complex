from dataclasses import dataclass
import json
import os
from pathlib import Path, PurePosixPath
import re

from infra.numbers import finite_number
from infra.plugins import DEFAULTS

ID = re.compile(r"[a-z0-9-]{1,32}\.[a-z0-9-]{1,48}")
KEY = re.compile(r"[a-z0-9_]{1,32}")
ACTION_ID = re.compile(r"[a-z0-9-]{1,32}")
PLACEHOLDER = re.compile(r"\{(\w+)\}")
INPUTS = ("screenshot", "selection", "typed")
KINDS = ("switch", "select", "slider", "text")
MAX_FILES = 64
MAX_BYTES = 16 * 1024 ** 2
MAX_ICON = 256 * 1024
MAX_ACTIONS = 16
MAX_PROMPT = 4000
MAX_TEXT_VALUE = 200
ICON_TYPES = {".png": "image/png", ".svg": "image/svg+xml"}
KERNEL = "light_ai"


class PluginError(Exception):
    pass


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
    icon: str | None
    requires: list
    outbound: list
    permissions: list
    settings: list
    actions: list
    skipped: list  # {"name", "reason"} of each setting and action this app cannot use


def text(value, language):
    """The one the page shows (web/src/shell/pluginTable.ts localized)."""
    if isinstance(value, str):
        return value
    return next(value[key] for key in (language, "zh-Hans", "en", "ja", *value) if key in value)


def _text(value, field, limit=None):
    texts = [value] if isinstance(value, str) else list(value.values()) if isinstance(value, dict) and value else None
    _need(texts is not None and all(isinstance(t, str) and t.strip() for t in texts)
          and (isinstance(value, str) or all(isinstance(k, str) and k for k in value))
          and (limit is None or all(len(t) <= limit for t in texts)), "invalid_manifest: " + field)
    return value


def _optional(data, key, check):
    return check(data[key]) if data.get(key) is not None else None


def valid(row, value):
    kind = row["kind"]
    if kind == "switch":
        return isinstance(value, bool)
    if kind == "select":
        return any(value == option["value"] for option in row["options"])
    if kind == "slider":
        return finite_number(value) and row["min"] <= value <= row["max"]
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
        _need(all(finite_number(data.get(k)) for k in ("min", "max", "step"))
              and data["min"] < data["max"] and data["step"] > 0, "invalid_manifest: settings.range")
        row.update(min=data["min"], max=data["max"], step=data["step"])
    _need("default" in data and valid(row, data["default"]), "invalid_manifest: settings.default")
    row["default"] = data["default"]
    return row


def _action(data, lost):
    """lost: the keys of the settings that were skipped, which its prompt may not need."""
    _need(isinstance(data, dict), "invalid_manifest: actions")
    _need(isinstance(data.get("id"), str) and ACTION_ID.fullmatch(data["id"]), "invalid_manifest: actions.id")
    inputs = data.get("inputs", [])
    _need(isinstance(inputs, list) and all(i in INPUTS for i in inputs) and len(set(inputs)) == len(inputs),
          "invalid_manifest: actions.inputs")
    prompt = _text(data.get("prompt"), "actions.prompt", MAX_PROMPT)
    _need(not lost & set(PLACEHOLDER.findall(json.dumps(prompt))), "invalid_manifest: settings")
    return {"id": data["id"], "title": _text(data.get("title"), "actions.title"), "inputs": inputs, "prompt": prompt}


def _usable(rows, read, key, skipped):
    """The rows read takes, the first of each key; one it refuses, as an app older than the plug-in does, goes to skipped."""
    found = {}
    for row in rows:
        try:
            made = read(row)
        except PluginError as error:
            row = row if isinstance(row, dict) else {}
            try:
                name = _text(row.get("title"), "title")
            except PluginError:
                name = str(row.get(key, "?"))
            skipped.append({"name": name, "reason": str(error).partition(": ")[2]})
        else:
            found.setdefault(made[key], made)
    return list(found.values())


def _requires(value):
    _need(isinstance(value, list) and all(isinstance(item, str) for item in value), "invalid_manifest: requires")
    # harness_bridge: the other engines' own switch, which plug-ins made before may name.
    value = ["|".join(dict.fromkeys(KERNEL if part == "harness_bridge" else part for part in item.split("|"))) for item in value]
    _need(all(part in DEFAULTS for item in value for part in item.split("|")), "invalid_manifest: requires")
    return value


def _icon(folder, value):
    _need(isinstance(value, str) and not set("\\:") & set(value), "invalid_manifest: icon")  # Windows takes C:/x for a path of its own
    path = PurePosixPath(value)
    _need(not path.is_absolute() and all(part not in ("", ".", "..") for part in value.split("/"))
          and path.suffix.lower() in ICON_TYPES, "invalid_manifest: icon")
    found = folder / value
    _need(found.is_file() and found.stat().st_size <= MAX_ICON, "invalid_manifest: icon")
    return value


def check_size(count, total):
    _need(count <= MAX_FILES, "invalid_package: files")
    _need(total <= MAX_BYTES, "invalid_package: bytes")


def files(folder):
    count = total = 0
    for top, dirs, names in os.walk(folder):
        for name in dirs + names:
            path = Path(top) / name
            # A Windows junction is no symlink to islink.
            _need(not (os.path.islink(path) or os.path.isjunction(path)), "invalid_package: link")
        for name in names:
            count += 1
            total += (Path(top) / name).stat().st_size
            check_size(count, total)


def load(folder):
    folder = Path(folder)
    files(folder)
    try:
        data = json.loads((folder / "plugin.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise PluginError("invalid_manifest: plugin.json") from None
    _need(isinstance(data, dict), "invalid_manifest: plugin.json")
    _need(isinstance(data.get("id"), str) and ID.fullmatch(data["id"]), "invalid_manifest: id")
    rows = data.get("settings", [])
    _need(isinstance(rows, list), "invalid_manifest: settings")
    skipped = []
    settings = _usable(rows, _setting, "key", skipped)
    lost = {str(row.get("key")) for row in rows if isinstance(row, dict)} - {row["key"] for row in settings}
    actions = data.get("actions")
    _need(isinstance(actions, list) and 1 <= len(actions) <= MAX_ACTIONS, "invalid_manifest: actions")
    actions = _usable(actions, lambda row: _action(row, lost), "id", skipped)
    if not actions:
        raise PluginError("invalid_manifest: " + skipped[-1]["reason"])
    inputs = {i for action in actions for i in action["inputs"]}
    requires = _requires(data.get("requires", [])) + [KERNEL] + (["screen_reading"] if inputs & {"screenshot", "selection"} else [])
    outbound = ["kernel"] + (["shot"] if "screenshot" in inputs else []) + (["wintext"] if "selection" in inputs else [])
    for key in ("author", "version"):
        _need(isinstance(data.get(key), (str, type(None))), "invalid_manifest: " + key)
    return Manifest(
        id=data["id"], name=_text(data.get("name"), "name"),
        description=_optional(data, "description", lambda v: _text(v, "description")),
        author=data.get("author"), version=data.get("version"), icon=_optional(data, "icon", lambda v: _icon(folder, v)),
        requires=list(dict.fromkeys(requires)), outbound=outbound,
        permissions=["screenRecording"] if "screenshot" in inputs else [], settings=settings, actions=actions, skipped=skipped)
