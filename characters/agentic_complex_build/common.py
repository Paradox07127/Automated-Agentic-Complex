"""Hashing, identity JSON, file references and checks shared by the build tools."""
import hashlib
import json
from pathlib import Path
import re

from character_library import file_manager_file

# Action and facial clip names are the stems of their files in the package.
CLIP_NAME = re.compile(r'[A-Za-z0-9_.-]{1,120}')
# A stem Windows opens as a device whatever extension follows it.
WINDOWS_DEVICE = re.compile(r'(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?', re.IGNORECASE)


def need(value, reason):
    if not value:
        raise ValueError(reason)


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as f:
        while b := f.read(4*1024*1024):
            h.update(b)
    return h.hexdigest()


def canonical_json(value):
    """Key-sorted JSON bytes that identity hashes are taken over; json.dumps defaults otherwise, no newline."""
    return json.dumps(value, sort_keys=True).encode()


def reference(path, root):
    path, root = Path(path), Path(root)
    return dict(file=path.relative_to(root).as_posix(), sha256=sha256_file(path), byte_count=path.stat().st_size)


def clip_name(name):
    """name, which must be able to name a clip file."""
    need(isinstance(name, str) and CLIP_NAME.fullmatch(name) and not WINDOWS_DEVICE.fullmatch(name)
         and not file_manager_file(name + '.keys'), 'unsafe_clip_name:%r' % (name,))
    return name


def new_clip_name(directory, name):
    """name, the stem of a new clip's files in directory: no file there has that stem ignoring case."""
    directory = Path(directory); folded = clip_name(name).casefold()
    need(not directory.is_dir() or all(p.stem.casefold() != folded for p in directory.iterdir()), 'clip_name_collision:' + name)
    return name
