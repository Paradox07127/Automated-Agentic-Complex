"""Rows of a character's presentation.json. A row names a document by `file` alone, its entry name from the package root:
pack[section]['data'] lists the documents of <section>/, and the single rows animation.palette_contract, render.config and
render.manifest name one each. Every reader of a row goes through this module."""
from pathlib import PurePosixPath


def names(pack, section):
    """The entry names pack[section]['data'] lists, in order; [] without the section."""
    rows = pack.get(section, {}).get('data', [])
    out = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get('file'), str):raise ValueError('pack_row_invalid:%s' % section)
        if row['file'] in out:raise ValueError('pack_row_duplicate:%s' % row['file'])
        out.append(row['file'])
    return out


def listed(pack, section, name):return '%s/%s' % (section, name) in names(pack, section)


def single(pack, section, key):
    """The entry name of the single row pack[section][key]."""
    row = pack.get(section, {}).get(key)
    if not isinstance(row, dict) or not isinstance(row.get('file'), str):raise ValueError('pack_row_missing:%s.%s' % (section, key))
    return row['file']


def resolve(root, name):
    """root/name, which must be a file under root: root the package root, a Traversable (a PackagePath or a directory)."""
    path = PurePosixPath(name)
    if path.is_absolute() or '\\' in name or '..' in path.parts:raise ValueError('pack_file_escapes:%s' % name)
    found = root / name
    if not found.is_file():raise ValueError('pack_file_missing:%s' % name)
    return found


def find(root, pack, section, name):
    """resolve(root, <section>/name) when the pack lists that entry under section, else None."""
    return resolve(root, '%s/%s' % (section, name)) if listed(pack, section, name) else None


def need(root, pack, section, name):
    """find(), ValueError when the pack does not list name."""
    path = find(root, pack, section, name)
    if path is None:raise ValueError('pack_row_missing:%s/%s' % (section, name))
    return path
