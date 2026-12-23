"""File copies that share storage where the file system can, and file digests."""
import hashlib
from pathlib import Path
import shutil
import stat

from infra.platform import clone_file


def digest(path):
    with Path(path).open('rb') as stream: return hashlib.file_digest(stream, 'sha256').hexdigest()


def clone_or_copy(source, destination):
    """Destination must be new; it is writable even when source is not."""
    if clone_file(source, destination):
        destination = Path(destination)
        destination.chmod(stat.S_IMODE(destination.stat().st_mode) | stat.S_IWUSR)
    else: shutil.copyfile(source, destination)
