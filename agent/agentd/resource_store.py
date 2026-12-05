"""CoW materialization; writable views never use hard links, an install on Windows links pool files it already holds.

APFS clonefile shares data extents while preserving write isolation. Other file
systems fall back to a normal copy. This is storage deduplication, not a claim
about allocated APFS blocks or GPU residency. Package manifests remain unchanged.
"""
import ctypes
import errno
import functools
import hashlib
import os
from pathlib import Path
import re
import shutil
import stat
import sys

POOL_FILE = re.compile(r"[0-9a-f]{64}\.bytes")


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        while chunk := stream.read(4 * 1024 * 1024): h.update(chunk)
    return h.hexdigest()


@functools.cache
def _clonefile():
    clone = ctypes.CDLL(None, use_errno=True).clonefile
    clone.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
    clone.restype = ctypes.c_int
    return clone


def clone_or_copy(source, destination):
    """Destination must be new. No linking back into a mutable source tree."""
    source, destination = Path(source), Path(destination)
    if destination.exists() or destination.is_symlink(): raise ValueError('resource_destination_exists')
    if not source.is_file() or source.is_symlink(): raise ValueError('resource_source_not_regular')
    if sys.platform == 'darwin':
        if _clonefile()(os.fsencode(source), os.fsencode(destination), 0) == 0:
            # Build views can rewrite descriptors even when an archived input is
            # read-only. Changing the clone's mode never changes its source.
            destination.chmod(stat.S_IMODE(destination.stat().st_mode) | stat.S_IWUSR)
            return 'cloned'
        error = ctypes.get_errno()
        if error not in {errno.EXDEV, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS}:
            raise OSError(error, os.strerror(error), str(destination))
    shutil.copyfile(source, destination)
    return 'copied'


def link_or_copy(source, destination):
    """Only for an immutable destination (an installed package): on Windows a hard link sharing the source's storage, else clone_or_copy."""
    source, destination = Path(source), Path(destination)
    if destination.exists() or destination.is_symlink(): raise ValueError('resource_destination_exists')
    if not source.is_file() or source.is_symlink(): raise ValueError('resource_source_not_regular')
    if sys.platform != 'win32': return clone_or_copy(source, destination)
    try:
        os.link(source, destination)
        return 'linked'
    except OSError:
        # Another volume, or a file system without hard links (FAT32, exFAT, ReFS).
        shutil.copyfile(source, destination)
        return 'copied'


class ResourceRepository:
    """The installed pool files (a Files/<sha256>.bytes) of one materialization transaction, by name, with ordinary file views.

    A pool file of the package being materialized is taken from an installed package that holds one of the same name.
    CoW views may be edited safely.
    """
    def __init__(self):
        self.content = {}
        self.stats = dict(cloned=0, copied=0, linked=0, content_reuses=0)

    def register(self, root):
        """The pool files under the installed package directory root."""
        for path in Path(root).glob("**/Files/*.bytes"):
            if pool_name(path) is not None: self.content.setdefault(path.name, path)

    def materialize(self, source, destination, *, source_private=False):
        # source_private: source is a private stage nothing else writes, so a link to it cannot change later.
        source, destination = Path(source), Path(destination)
        key = pool_name(source)
        canonical = self.content.get(key) if key is not None else None
        if canonical is not None and canonical.is_file():
            selected = canonical
            self.stats['content_reuses'] += 1
        else: selected = source
        destination.parent.mkdir(parents=True, exist_ok=True)
        # Only an installed canonical file is linked: a link to the import source would let later edits there change the package.
        method = (link_or_copy if selected is canonical or source_private else clone_or_copy)(selected, destination)
        self.stats[method] += 1
        if key is not None: self.content[key] = destination
        return method

    def relocate(self, old, new):
        old, new = Path(old), Path(new)
        for key, path in list(self.content.items()):
            if path.is_relative_to(new): del self.content[key]  # what new held before was displaced
            elif path.is_relative_to(old): self.content[key] = new / path.relative_to(old)


def pool_name(path):
    """The name of path when it is a pool file, Files/<sha256>.bytes; else None."""
    path = Path(path)
    return path.name if path.parent.name == "Files" and POOL_FILE.fullmatch(path.name) else None
