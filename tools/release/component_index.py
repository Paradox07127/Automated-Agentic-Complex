#!/usr/bin/env python3
"""Write the components-index.json that lists the archives agentd's component store installs.

  index --entry <json> ... --base-url <https url> --out <dir>
                                        components-index.json
"""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sys

# agentd/components/index.py's rules, which this tool cannot import; tests/test_component_index.py keeps them equal.
SCHEMA = "endfield-component-index/v1"
ID = re.compile(r"[a-z][a-z0-9._-]{0,63}")
INTERFACE = re.compile(r"[A-Z][A-Za-z0-9.-]{0,63}")
VERSION = re.compile(r"[0-9]+(?:\.[0-9]+)*")
SHA256 = re.compile(r"[0-9a-f]{64}")
PLATFORMS = ("macos-arm64", "windows-x64")
KINDS = ("engine", "runtime", "weights")
TEXT_FIELDS = ("title", "description", "publisher")
INDEX = "components-index.json"


def archive_name(doc):
    return f"{doc['id']}-{doc['version']}-{doc['platform']}.tar.gz"


def _check(doc):
    """The first field agentd's index would reject in doc, None when it takes it."""
    text = lambda key: isinstance(doc.get(key), str)  # noqa: E731
    url, requires = doc.get("url"), doc.get("requires")
    checks = (
        ("id", text("id") and ID.fullmatch(doc["id"])),
        ("version", text("version") and VERSION.fullmatch(doc["version"])),
        ("platform", doc.get("platform") in PLATFORMS),
        ("kind", doc.get("kind") in KINDS),
        *((key, text(key)) for key in TEXT_FIELDS),
        ("bytes", type(doc.get("bytes")) is int and doc["bytes"] > 0),
        ("url", isinstance(url, str) and url.startswith("https://") and url.endswith(".tar.gz")),
        ("sha256", text("sha256") and SHA256.fullmatch(doc["sha256"])),
        ("requires", isinstance(requires, dict)
         and all(isinstance(k, str) and (INTERFACE.fullmatch(k) or ID.fullmatch(k))
                 and isinstance(v, str) and VERSION.fullmatch(v) for k, v in requires.items())),
        ("revoked", doc.get("revoked") is None or isinstance(doc["revoked"], str) and doc["revoked"]),
    )
    return next((key for key, ok in checks if not ok), None)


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
        if field := _check(doc):
            raise ValueError(f"{path}: entry {doc.get('id')!r}: field {field} is missing or malformed")
        identity = (doc["id"], doc["version"], doc["platform"])
        if identity in seen:
            raise ValueError(f"{path}: {'-'.join(identity)} is listed twice")
        seen.add(identity)
        components.append(doc)
    components.sort(key=lambda doc: (doc["id"], doc["version"]))
    raw = (json.dumps({"schema": SCHEMA, "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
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
