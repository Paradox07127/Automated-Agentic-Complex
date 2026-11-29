"""Rows of a character's presentation.json. A row names a document by `file` alone: pack[section]['data'] lists the
documents of <section>/ beside it, and the single rows animation.palette_contract, render.config and render.manifest name one each. Every reader
of a row goes through this module."""
from pathlib import Path


def names(pack, section):
    """The file names pack[section]['data'] lists, in order; [] without the section."""
    rows = pack.get(section, {}).get('data', [])
    out = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get('file'), str):raise ValueError('pack_row_invalid:%s' % section)
        if row['file'] in out:raise ValueError('pack_row_duplicate:%s/%s' % (section, row['file']))
        out.append(row['file'])
    return out


def listed(pack, section, name):return name in names(pack, section)


def single(pack, section, key):
    """The file name of the single row pack[section][key]."""
    row = pack.get(section, {}).get(key)
    if not isinstance(row, dict) or not isinstance(row.get('file'), str):raise ValueError('pack_row_missing:%s.%s' % (section, key))
    return row['file']


def resolve(base, name):
    """base/name, which must be a file inside base."""
    base = Path(base).resolve(); path = (base/name).resolve()
    if not path.is_relative_to(base):raise ValueError('pack_file_escapes:%s' % name)
    if not path.is_file():raise ValueError('pack_file_missing:%s' % name)
    return path


def find(presentation_dir, pack, section, name):
    """resolve(presentation_dir/section, name) when the pack lists name under section, else None."""
    return resolve(Path(presentation_dir)/section, name) if listed(pack, section, name) else None


def need(presentation_dir, pack, section, name):
    """find(), ValueError when the pack does not list name."""
    path = find(presentation_dir, pack, section, name)
    if path is None:raise ValueError('pack_row_missing:%s/%s' % (section, name))
    return path
