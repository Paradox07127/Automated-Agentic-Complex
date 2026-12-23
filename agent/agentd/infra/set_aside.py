"""A state file damaged past reading, copied aside before a save writes over it."""
import os
import tempfile


def set_aside(path):
    """Copies the file at path to the first free name of <name>.unreadable, -2, -3 …, made as atomic_write_text
    makes path, so the copy is as private as the file (it may hold key references, or a key an old build saved)."""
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
