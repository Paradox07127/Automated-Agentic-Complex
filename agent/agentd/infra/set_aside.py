import os
import tempfile


def set_aside(path):
    """Copied as private as the file itself: it may hold key references."""
    aside, n = path.with_name(path.name + ".unreadable"), 1
    while aside.exists():
        n += 1
        aside = path.with_name(f"{path.name}.unreadable-{n}")
    fd, temporary = tempfile.mkstemp(prefix=f".{aside.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(path.read_bytes())
        os.replace(temporary, aside)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
