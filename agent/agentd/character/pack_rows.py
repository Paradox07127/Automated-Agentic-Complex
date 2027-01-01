from pathlib import Path, PurePosixPath, PureWindowsPath

EMOTION = '_emotion_'  # the infix of an emotion pose's name (data_facialmorph_emotion_happym)


def names(pack, section):
    rows = pack.get(section, {}).get('data', [])
    out = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get('file'), str):raise ValueError('pack_row_invalid:%s' % section)
        if row['file'] in out:raise ValueError('pack_row_duplicate:%s' % row['file'])
        out.append(row['file'])
    return out


def listed(pack, section, name):return '%s/%s' % (section, name) in names(pack, section)


def single(pack, section, key):
    row = pack.get(section, {}).get(key)
    if not isinstance(row, dict) or not isinstance(row.get('file'), str):raise ValueError('pack_row_missing:%s.%s' % (section, key))
    return row['file']


def resolve(root, name):
    """root/name, which must be a file under root, a Traversable."""
    if PurePosixPath(name).is_absolute() or PureWindowsPath(name).drive or '\\' in name or '\0' in name \
            or any(part in ('', '.', '..') for part in name.split('/')):raise ValueError('pack_file_escapes:%s' % name)
    found = root / name
    if isinstance(root, Path) and not found.resolve().is_relative_to(root.resolve()):
        raise ValueError('pack_file_escapes:%s' % name)
    if not found.is_file():raise ValueError('pack_file_missing:%s' % name)
    return found


def find(root, pack, section, name):
    """resolve(root, <section>/name) when the pack lists it, else None."""
    return resolve(root, '%s/%s' % (section, name)) if listed(pack, section, name) else None


def emotions(poses):
    """{pose name: emotion} of the rows of expression-availability.json that are emotions her face can show; the others are gaze and mouth shapes."""
    return {pose["name"]: pose["name"].partition(EMOTION)[2] for pose in poses if pose.get("adaptable") and EMOTION in pose["name"]}


def need(root, pack, section, name):
    path = find(root, pack, section, name)
    if path is None:raise ValueError('pack_row_missing:%s/%s' % (section, name))
    return path
