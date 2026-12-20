#!/usr/bin/env python3
"""Write the components-index.json that lists the archives agentd's component store installs.

  index --entry <json> ... --base-url <https url> --out <dir>
                                        components-index.json
"""
import argparse
from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path
import sys

# agentd's own index rules, loaded by path: it imports only the standard library.
_spec = importlib.util.spec_from_file_location(
    "agentd_component_index", Path(__file__).resolve().parents[2] / "agent/agentd/components/index.py")
agentd_index = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(agentd_index)
INDEX = "components-index.json"


def archive_name(doc):
    return f"{doc['id']}-{doc['version']}-{doc['platform']}.tar.gz"


def index(entries, base_url, out):
    """Writes out/components-index.json listing the entry files' entries, each at base_url + its archive name."""
    if not base_url.startswith("https://"):
        raise ValueError(f"--base-url {base_url!r} is not https")
    base_url = base_url if base_url.endswith("/") else base_url + "/"
    components, seen = [], set()
    for path in entries:
        doc = json.loads(Path(path).read_bytes())
        if not isinstance(doc, dict):
            raise ValueError(f"{path}: not an object")
        if all(isinstance(doc.get(key), str) for key in ("id", "version", "platform")):
            doc["url"] = base_url + archive_name(doc)
        try:
            agentd_index._entry(doc, path)
        except agentd_index.BadIndex as error:
            raise ValueError(f"{path}: {error}: a field is missing or malformed") from None
        identity = (doc["id"], doc["version"], doc["platform"])
        if identity in seen:
            raise ValueError(f"{path}: {'-'.join(identity)} is listed twice")
        seen.add(identity)
        components.append(doc)
    components.sort(key=lambda doc: (doc["id"], doc["version"]))
    raw = (json.dumps({"schema": agentd_index.SCHEMA, "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                       "components": components}, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / INDEX).write_bytes(raw)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser("index", help="write components-index.json")
    command.add_argument("--entry", type=Path, action="extend", nargs="+", required=True,
                         help="a JSON file holding one entry without url")
    command.add_argument("--base-url", required=True, help="the https URL the archives are published under")
    command.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        index(args.entry, args.base_url, args.out)
    except (OSError, ValueError) as error:
        sys.exit(f"{args.command}: {error}")


if __name__ == "__main__":
    main()
