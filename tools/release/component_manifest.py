"""Write C11 component manifests and composition locks."""
from datetime import datetime, timezone
import json
from pathlib import Path

EXCLUDED = (".DS_Store", "__pycache__")


def write_component(root, id, version, entrypoints, provides, requires, placed=None, platform="macos-arm64", files=()):
    """files: what the store downloads into root besides, as component_index.write_archive takes them."""
    root = Path(root).resolve()
    paths = [path for path in root.rglob("*") if (path.is_symlink() or path.is_file())
             and not {*EXCLUDED} & {*path.relative_to(root).parts} and path != root / "component.json"]
    doc = dict(schema="endfield-component/v1", id=id, version=version,
               files=len(paths) + len(files), entrypoints=entrypoints, provides=provides,
               bytes=sum(path.stat().st_size for path in paths if not path.is_symlink()) + sum(file["bytes"] for file in files),
               requires=requires, platform=platform)
    if placed is not None: doc["placed"] = placed
    (root.parent / "component.json").write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return doc


def write_lock(path, edition, host, components, platform="macos-arm64"):
    doc = dict(schema="endfield-composition/v1", edition=edition, platform=platform,
               created_at=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
               host=host, components=components)
    Path(path).write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
