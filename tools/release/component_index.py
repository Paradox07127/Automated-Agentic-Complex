"""The component archives agentd's component store installs, their index entries and the components-index.json of a release."""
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


def archive_name(doc):
    return f"{doc['id']}-{doc['version']}-{doc['platform']}.tar.gz"


def write_archive(component, out, kind, title, description):
    """Pack component, a directory of component.json and payload/, into out with its entry <id>-<platform>.json, which lacks
    only the url; return the entry. The archive is replaced only once whole, and has no entry until then."""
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
    os.replace(part, archive)
    entry = {**{key: manifest[key] for key in ("id", "version", "platform", "requires")}, "kind": kind, "title": title,
             "description": description, "sha256": sha256, "bytes": archive.stat().st_size, "installed_bytes": installed,
             "publisher": "Agentic Complex"}
    entry_file.write_text(json.dumps(entry, indent=2) + "\n", encoding="utf-8")
    return entry


def index(entries, base_url, out, commit=None):
    """Write out/components-index.json of the entry files, whose archives are published under base_url. The components of an
    index already there, another run's of the same release, stay. commit: what the release is built from; an index of another
    commit is refused."""
    path = Path(out) / INDEX
    there = json.loads(path.read_bytes()) if path.is_file() else {"components": []}
    docs, other = there["components"], there.get("commit")
    if commit and other and commit != other:
        raise ValueError(f"this package is built from {commit}, the draft's from {other}; both platforms publish one commit")
    for entry in entries:
        doc = json.loads(Path(entry).read_bytes())
        docs.append({**doc, "url": base_url + archive_name(doc)})
    components = {(doc["id"], doc["platform"]): doc for doc in docs}
    raw = json.dumps({"schema": agentd_index.SCHEMA, "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                      "commit": commit or other, "components": [components[key] for key in sorted(components)]}, ensure_ascii=False, indent=2) + "\n"
    agentd_index.parse(raw)
    path.write_text(raw, encoding="utf-8")
