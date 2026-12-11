"""File copies that share storage where the file system can, and file digests.

APFS clonefile shares data extents while preserving write isolation. Other file
systems fall back to a normal copy.
"""
import hashlib
from pathlib import Path
import shutil
import stat

from infra.platform import clone_file


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        while chunk := stream.read(4 * 1024 * 1024): h.update(chunk)
    return h.hexdigest()


def clone_or_copy(source, destination):
    """Destination must be new. No linking back into a mutable source tree."""
    source, destination = Path(source), Path(destination)
    if destination.exists() or destination.is_symlink(): raise ValueError('resource_destination_exists')
    if not source.is_file() or source.is_symlink(): raise ValueError('resource_source_not_regular')
    if clone_file(source, destination):
        # Build views can rewrite descriptors even when an archived input is
        # read-only. Changing the clone's mode never changes its source.
        destination.chmod(stat.S_IMODE(destination.stat().st_mode) | stat.S_IWUSR)
        return 'cloned'
    shutil.copyfile(source, destination)
    return 'copied'
