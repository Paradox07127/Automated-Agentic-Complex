"""Write C11 component manifests and composition locks; hash component payload trees."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path

EXCLUDED = (".DS_Store", "__pycache__")


def _files(root):
    """(path relative to root, path) of each file and link under root but EXCLUDED and component.json, in byte order."""
    paths = [(path.relative_to(root), path) for path in root.rglob("*") if path.is_symlink() or path.is_file()]
    return sorted(((relative.as_posix(), path) for relative, path in paths
                   if not {*EXCLUDED} & {*relative.parts} and relative != Path("component.json")), key=lambda item: item[0].encode("utf-8"))


def tree_sha256(root):
    records = []
    for relative, path in _files(root):
        if path.is_symlink():
            records.append(f"L {relative} {os.readlink(path)}")
            continue
        info = path.stat()
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        records.append(f"F {relative} {int(bool(info.st_mode & 0o111))} {info.st_size} {digest}")
    return hashlib.sha256("\n".join(records).encode("utf-8")).hexdigest()


def write_component(root, id, version, entrypoints, provides, requires, placed=None, platform="macos-arm64"):
    root = Path(root).resolve()
    paths = [path for _, path in _files(root)]
    doc = dict(schema="endfield-component/v1", id=id, version=version,
               files=len(paths), bytes=sum(path.stat().st_size for path in paths if not path.is_symlink()), entrypoints=entrypoints, provides=provides,
               requires=requires, platform=platform)
    if placed is not None: doc["placed"] = placed
    (root.parent / "component.json").write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return doc


def write_lock(path, edition, host, components, platform="macos-arm64"):
    doc = dict(schema="endfield-composition/v1", edition=edition, platform=platform,
               created_at=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
               host=host, components=components)
    Path(path).write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
