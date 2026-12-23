"""Write or check the daemon's Python copy and the web and shell's TypeScript copy of the static plug-in registry."""
import argparse
from functools import reduce
import json
from pathlib import Path
import pprint
import sys

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = "protocol/plugins/plugins.json"
# Every field each plug-in has; a dict holds the fields of an object, a list is of strings.
# `permissions`: grants the plug-in cannot work without; `asks_permissions`: grants one of its actions asks for when first used.
SCHEMA = {"id": str, "default": bool, "icon": str, "section": str, "entries": list, "permissions": list, "asks_permissions": list,
          "required_services": list, "requires": list, "cost": str, "outbound": list,
          "agentd": {"routes": list}, "shell": {"subsystems": list}, "web": {"pages": list, "settings": list}}
# What only one plug-in may own; routes, shell subsystems and pages may be shared, on while any of their owners is.
OWNED = ("web.settings", "required_services")
# "model_partial": runs here, some of its parts use the model; "local_or_service": runs here unless the user picks a service of their own.
COSTS = ("none", "model", "model_high", "own_account", "local", "service", "model_partial", "local_or_service")
# The 功能 page's sections; user plug-ins go into a "custom" one no built-in takes.
SECTIONS = ("chat", "tasks", "create", "external", "screen")
# `entries`: "<place>.<key>", what the plug-in adds there while on; its words are the web's
# settings:featureBoard.entry.<id>.<key>.
PLACES = ("chat", "memory", "home", "tasks", "dailyReport", "operator", "settings", "dance", "palette", "ring", "dock",
          "quick", "hotkey", "topbar", "elsewhere")
# "activity": the scene, today's active time and most used apps that go to the model with each turn; "actions": the latest
# actions' time, kind and keys that go with it while the action timeline is on.
OUTBOUND = ("collaboration", "kernel", "activity", "actions", "memory", "wintext", "web", "typing", "shot", "bgshot", "agent_sessions",
            "tts", "motion", "mocap", "voice_audio")


def shape(entry, schema, prefix, name, out):
    """Appends `name: field: ...` for each unknown, missing or mistyped field of entry."""
    out += [f"{name}: {prefix}{key}: unknown field" for key in sorted(entry.keys() - schema.keys())]
    for key, kind in schema.items():
        field, value = prefix + key, entry.get(key)
        if key not in entry:
            out.append(f"{name}: {field}: missing")
        elif isinstance(kind, dict):
            if isinstance(value, dict):
                shape(value, kind, field + ".", name, out)
            else:
                out.append(f"{name}: {field}: must be an object")
        elif kind is list and not (isinstance(value, list) and all(isinstance(x, str) for x in value)):
            out.append(f"{name}: {field}: must be a list of strings")
        elif kind is not list and type(value) is not kind:
            out.append(f"{name}: {field}: must be {'true or false' if kind is bool else 'a string'}")


def problems(entries):
    """What is wrong with the manifest, one line each, starting with the plug-in's id."""
    if not isinstance(entries, list):
        return ["must be a list of plug-ins"]
    out, ids, plugins = [], set(), {}
    for i, entry in enumerate(entries):
        if not isinstance(entry, dict):
            out.append(f"plug-in {i}: must be an object")
            continue
        name = entry["id"] if isinstance(entry.get("id"), str) else f"plug-in {i}"
        before = len(out)
        shape(entry, SCHEMA, "", name, out)
        if name in ids:
            out.append(f"{name}: id: repeated")
        if isinstance(entry.get("id"), str):
            ids.add(name)
        if len(out) == before:
            plugins[name] = entry
    owners = {}
    for field in OWNED:
        for name, entry in plugins.items():
            for item in reduce(dict.__getitem__, field.split("."), entry):
                owner = owners.setdefault((field, item), name)
                if owner != name:
                    out.append(f"{name}: {field}: {item} is {owner}'s already")
    for name, entry in plugins.items():
        # "a|b": either plug-in running is enough.
        for item in entry["requires"]:
            parts = item.split("|")
            out += [f"{name}: requires: {part} is not a plug-in" for part in parts if part not in ids]
            if name in parts:
                out.append(f"{name}: requires: {item} names {name} itself")
        if entry["cost"] not in COSTS:
            out.append(f"{name}: cost: {entry['cost']} is not one of {', '.join(COSTS)}")
        if entry["section"] not in SECTIONS:
            out.append(f"{name}: section: {entry['section']} is not one of {', '.join(SECTIONS)}")
        out += [f"{name}: outbound: {kind} is not one of {', '.join(OUTBOUND)}"
                for kind in entry["outbound"] if kind not in OUTBOUND]
        out += [f"{name}: entries: {item} is not <place>.<key> with a place of {', '.join(PLACES)}"
                for item in entry["entries"] if item.partition(".")[0] not in PLACES or not item.partition(".")[2]]
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--write", action="store_true")
    mode.add_argument("--check", action="store_true")
    args = parser.parse_args()
    entries = json.loads((ROOT / MANIFEST).read_text(encoding="utf-8"))
    wrong = problems(entries)
    for line in wrong:
        print(f"{MANIFEST}: {line}", file=sys.stderr)
    if wrong:
        return 1
    notice = "Generated by protocol/tools/gen_plugins.py from protocol/plugins/plugins.json; do not edit."
    ts = f"// {notice}\nexport const PLUGINS = " + json.dumps(entries, indent=2) + " as const;\n\nexport type PluginId = typeof PLUGINS[number]['id'];\n"
    outputs = {
        "agent/agentd/infra/plugins_generated.py": f"# {notice}\nPLUGINS = " + pprint.pformat(entries, sort_dicts=False, width=110) + "\n",
        "protocol/plugins/plugins.generated.mts": ts,
    }
    stale = False
    for name, content in outputs.items():
        path = ROOT / name
        if args.write:
            path.write_text(content, encoding="utf-8")
        elif not path.is_file() or path.read_text(encoding="utf-8") != content:
            print(f"stale: {name}; run python3 -I protocol/tools/gen_plugins.py --write")
            stale = True
    return int(stale)


if __name__ == "__main__":
    raise SystemExit(main())
