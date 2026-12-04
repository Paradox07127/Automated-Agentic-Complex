"""The C11 tree hash of a component payload: tools/release/component_manifest.py's algorithm, which agentd cannot
import."""
import hashlib
import os
from pathlib import Path
import stat

EXCLUDED = (".DS_Store", "__pycache__")


def tree(root):
    """(tree_sha256, files, bytes) of the directory root; files counts files and links, bytes is their file sizes."""
    root = Path(root)
    if not root.is_dir():
        raise NotADirectoryError(root)
    paths = []
    for directory, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = [name for name in dirnames if name not in EXCLUDED]
        for name in dirnames + filenames:
            path = Path(directory, name)
            relative = path.relative_to(root).as_posix()
            if name not in EXCLUDED and relative != "component.json":
                paths.append((relative, path))
    records, byte_count = [], 0
    for relative, path in sorted(paths, key=lambda item: item[0].encode("utf-8")):
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            records.append(f"L {relative} {os.readlink(path)}")
        elif stat.S_ISREG(info.st_mode):
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                while chunk := stream.read(4 * 1024 * 1024):
                    digest.update(chunk)
            executable = int(bool(info.st_mode & 0o111))
            records.append(f"F {relative} {executable} {info.st_size} {digest.hexdigest()}")
            byte_count += info.st_size
        elif not stat.S_ISDIR(info.st_mode):
            raise ValueError(f"unsupported tree entry: {relative}")
    digest = hashlib.sha256("\n".join(records).encode("utf-8")).hexdigest()
    return digest, len(records), byte_count


def tree_sha256(root):
    return tree(root)[0]
