import os
import re
import tempfile

from fsutil import read_json


def _free_name(path):
    aside, n = path.with_name(path.name + ".unreadable"), 1
    while aside.exists():
        n += 1
        aside = path.with_name(f"{path.name}.unreadable-{n}")
    return aside


def set_aside(path):
    """Copied as private as the file itself: it may hold key references."""
    aside = _free_name(path)
    fd, temporary = tempfile.mkstemp(prefix=f".{aside.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(path.read_bytes())
        os.replace(temporary, aside)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def move_aside(path):
    aside = _free_name(path)
    os.replace(path, aside)
    return aside


def asides(path):
    """The files move_aside and set_aside made of path; OSError for a folder that cannot be listed."""
    aside_name = re.compile(re.escape(path.name) + r"\.unreadable(-\d+)?")
    try:
        return [path.parent / name for name in os.listdir(path.parent) if aside_name.fullmatch(name)]  # glob takes a folder it cannot list for an empty one
    except FileNotFoundError:
        return []


def delete_all(paths):
    """What stays of them."""
    left = []
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            left.append(path)
    return left


def forget_set_aside(path):
    """What stays of them."""
    if path is None:
        return []
    try:
        found = asides(path)
    except OSError:
        return [path.parent]
    return delete_all(found)


def load_json(path, log, valid=lambda saved: isinstance(saved, dict)):
    """(the value saved at path, None for none or one set aside as damaged; whether the file is still there unread, so that the
    caller must not write over it)."""
    try:
        saved = read_json(path)
        if valid(saved):
            return saved, False
    except FileNotFoundError:
        return None, False
    except OSError as error:
        log.warning("%s could not be read and is left as it is: %r", path.name, error)
        return None, True
    except ValueError:
        pass
    try:
        aside = move_aside(path)
    except OSError as error:
        log.warning("%s is damaged and could not be moved aside: %r", path.name, error)
        return None, True
    log.warning("%s is damaged; moved to %s", path.name, aside.name)
    return None, False
