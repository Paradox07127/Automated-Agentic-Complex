"""Write a component's manifest."""
import json
from pathlib import Path

EXCLUDED = {".DS_Store", "__pycache__"}


def write_component(payload, id, version, entrypoints, provides, requires, platform="macos-arm64"):
    """Write component.json beside payload, a component's files, and return it. bytes: what the payload's files hold."""
    payload = Path(payload).resolve()
    sizes = [path.stat().st_size for path in payload.rglob("*") if path.is_file() and not path.is_symlink()
             and not EXCLUDED & {*path.relative_to(payload).parts}]
    # files: released apps, which install from the same downloads page, call a manifest without it broken.
    doc = dict(id=id, version=version, platform=platform, files=len(sizes), bytes=sum(sizes), entrypoints=entrypoints, provides=provides, requires=requires)
    (payload.parent / "component.json").write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return doc
