"""The component archives agentd's component store installs, their index entries and the components-index.json that lists them."""
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tarfile

# agentd's own index rules, loaded by path: it imports only the standard library.
_spec = importlib.util.spec_from_file_location(
    "agentd_component_index", Path(__file__).resolve().parents[2] / "agent/agentd/components/index.py")
agentd_index = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(agentd_index)
INDEX = "components-index.json"
MAX_ARCHIVE = 2 << 30  # bytes; GitHub takes a release asset only below this


def archive_name(doc):
    return f"{doc['id']}-{doc['version']}-{doc['platform']}.tar.gz"


def write_archive(component, out, kind, title, description, files=()):
    """Pack component, a directory of component.json and payload/, into out with its entry <id>-<platform>.json, which lacks
    only the url; return the entry. files: the entry's {name, url, sha256, bytes} of what is downloaded into payload/ besides.
    The archive is replaced only once whole, and has no entry until then."""
    manifest = json.loads((component / "component.json").read_text(encoding="utf-8"))
    out.mkdir(parents=True, exist_ok=True)
    archive, entry_file = out / archive_name(manifest), out / f"{manifest['id']}-{manifest['platform']}.json"
    entry_file.unlink(missing_ok=True)
    installed = 0

    def plain(info):
        """Without the packing user's name."""
        nonlocal installed
        if not (info.isfile() or info.isdir()):  # agentd's component store unpacks no links
            raise ValueError(f"component_link: {info.name}")
        info.uid = info.gid = 0
        info.uname = info.gname = ""
        installed += info.size
        return info
    part = archive.with_name(archive.name + ".part")
    with tarfile.open(part, "w:gz") as tar:
        tar.add(component, "component", filter=plain)
    with open(part, "rb") as file:
        sha256 = hashlib.file_digest(file, "sha256").hexdigest()
    size = part.stat().st_size
    if size >= MAX_ARCHIVE:
        part.unlink()
        raise ValueError(f"archive_too_large: {archive.name} is {size} bytes, a GitHub release takes files below {MAX_ARCHIVE}")
    os.replace(part, archive)
    beside = sum(file["bytes"] for file in files)
    entry = {**{key: manifest[key] for key in ("id", "version", "platform", "requires")}, "kind": kind, "title": title,
             "description": description, "sha256": sha256, "bytes": size + beside, "installed_bytes": installed + beside,
             "publisher": "Agentic Complex", **({"archive_bytes": size, "files": [*files]} if files else {})}
    entry_file.write_text(json.dumps(entry, indent=2) + "\n", encoding="utf-8")
    return entry


def key(doc):
    """What makes an archive another one: its content may differ between two builds of one version."""
    return doc["id"], doc["version"], doc["platform"]


def read(path):
    """{key: entry} of the index file at path."""
    return {key(doc): doc for doc in json.loads(Path(path).read_bytes())["components"]}


def index(entries, base_url, out, listed=None):
    """Write out/components-index.json: listed, as read() returns it, and the entry files, whose archives are published under
    base_url(id); return it the same way. What is listed stays, other versions of the same components too: an older app may run
    with those alone."""
    docs = dict(listed or {})
    for entry in entries:
        doc = json.loads(Path(entry).read_bytes())
        doc["url"] = base_url(doc["id"]) + archive_name(doc)
        if agentd_index.read_entry(doc) is None:
            raise ValueError(f"component_entry_unreadable: {entry}")
        docs[key(doc)] = doc
    raw = json.dumps({"schema": agentd_index.SCHEMA, "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                      "components": [docs[at] for at in sorted(docs)]}, ensure_ascii=False, indent=2) + "\n"
    (Path(out) / INDEX).write_text(raw, encoding="utf-8")
    return docs
