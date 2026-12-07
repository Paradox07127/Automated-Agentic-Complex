"""Stage what a user import writes into a character's overlay, name what it adds, and publish a library generation.

An import never rewrites the package file: it writes the entries it changes or adds into a stage, a directory holding a copy of
the package's overlay that the package reads as its overlay (overlay_stage); Library.publish_overlay then makes the stage the
overlay. motion_graph.graft still derives whole package directories (new_output, staged, finish, bump_patch).
"""
from contextlib import contextmanager
from pathlib import Path
import re
import shutil
import tempfile
import unicodedata
import zlib

from character_library import Library, Package, container, need, skip_file_manager_files, write_json
from resource_store import clone_or_copy

# The longest slug: an imported clip's entries (actor/clips/imported_vmd_<slug>-<n>.oracle) stay well under the 120-character name limit.
SLUG_MAX = 40


def slug(name, default):
    """The readable name of a user's file name (or title): lowercase, each run of characters outside [a-z0-9_-] one '_', no '_'
    at either end, at most SLUG_MAX characters; default when nothing is left."""
    text = re.sub(r'[^a-z0-9_-]+', '_', unicodedata.normalize('NFKC', name).lower()).strip('_')
    return text[:SLUG_MAX].strip('_') or default


def unique(base, taken):
    """base, else base-2, base-3 ...: the first name taken(name) refuses."""
    name, n = base, 1
    while taken(name):
        n += 1; name = f'{base}-{n}'
    return name


def segment(value):
    """A readable value as one entry name segment, as the package converter makes one (characters/packaging/pack_v2.py san):
    each run of characters outside [A-Za-z0-9._-] one '_', no '_' at either end, no leading '.', no '..'."""
    text = re.sub(r'\.{2,}', '.', re.sub(r'[^A-Za-z0-9._-]+', '_', str(value or '')).strip('_')).lstrip('.')
    return text or 'unnamed'


def entry_name(name, n=1):
    """The entry name name, each '/'-separated part a segment, with -n before the extension of its last part when n > 1;
    that part's stem is cut so that the name stays within the longest entry name."""
    *folders, last = [segment(part) for part in name.split('/')]
    stem, dot, extension = last.rpartition('.') if '.' in last else (last, '', '')
    tail = (f'-{n}' if n > 1 else '') + dot + extension
    head = ''.join(folder + '/' for folder in folders)
    return head + stem[:max(1, container.MAX_NAME - len(head) - len(tail))] + tail


def overlay_stage(package, stage):
    """package read with the NEW directory stage as its overlay, stage holding a copy of package's overlay: what an import
    writes there takes the place of package's entries of the same name."""
    stage = Path(stage)
    if package.has_overlay(): shutil.copytree(package.overlay, stage, copy_function=clone_or_copy, ignore=skip_file_manager_files)
    else: stage.mkdir()
    return Package(package.path, stage, package.unpacked)


class Entries:
    """The entries an import adds to package, read with the stage it writes as its overlay (overlay_stage)."""

    def __init__(self, package):
        self.root, self.stage, self.added = package.root, package.overlay, {}

    def holds(self, file, raw):
        entry = self.root / file
        return entry.is_file() and entry.read_bytes() == raw

    def put(self, raw, name, like=None):
        """The reference {file} of an entry holding raw: like's (a reference) when its entry holds raw, else one an earlier put
        stored raw as, else entry_name(name, n) for the first n from 1 that no entry of other bytes has, written to the stage."""
        if like is not None and self.holds(like['file'], raw): return dict(file=like['file'])
        # Only an index to find what this import already stored; the bytes decide.
        key = (len(raw), zlib.crc32(raw))
        found = next((file for file in self.added.get(key, ()) if self.holds(file, raw)), None)
        if found is not None: return dict(file=found)
        n = 1
        while (self.root / entry_name(name, n)).is_file():
            if self.holds(entry_name(name, n), raw): return dict(file=entry_name(name, n))
            n += 1
        file = entry_name(name, n)
        path = self.stage.joinpath(*file.split('/')); path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(raw)
        self.added.setdefault(key, []).append(file)
        return dict(file=file)


def new_output(package, output):
    """output resolved; PackageError output_already_exists or output_inside_input_package."""
    output = Path(output).resolve()
    need(not output.exists(), 'output_already_exists')
    need(not output.is_relative_to(package.root), 'output_inside_input_package')
    return output


@contextmanager
def staged(package, output, prefix):
    """A clone_or_copy copy of package in a new directory beside output, removed on leaving unless finish renamed it."""
    output.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=prefix, dir=output.parent)); shutil.rmtree(stage)
    try:
        shutil.copytree(package.root, stage, symlinks=True, copy_function=clone_or_copy, ignore=skip_file_manager_files)
        # Package checks only the files it lists; a write or delete through an unlisted link would leave the stage.
        need(not any(p.is_symlink() for p in stage.rglob('*')), 'runtime_symlink')
        yield stage
    finally:
        if stage.exists(): shutil.rmtree(stage)


def bump_patch(version):
    major, minor, patch = map(int, version.split('.'))
    return f'{major}.{minor}.{patch+1}'


def finish(stage, definition, output):
    """Write definition, without the inventory older packages carry, as stage's character.json, load the package and rename
    stage to output."""
    definition.pop('inventory', None)
    write_json(stage/'character.json', definition); Package(stage); stage.rename(output)


def publish_generation(source, root, overlays):
    """A NEW library at root with each package of the Library source, the overlay stage overlays[id] published as the overlay
    of each id it names (another keeps its overlay in source), and source's default character; returns the new catalog snapshot."""
    library = Library(root); library.root.mkdir()
    # One snapshot for the packages and the default: source may change while the callers built their overlays.
    snapshot = source.snapshot()
    need(set(overlays) <= {e['id'] for e in snapshot['characters']}, 'replaced_character_not_in_library')
    packages = sorted(map(source.load_entry, snapshot['characters']), key=lambda p: p.id != snapshot.get('default_character'))
    # The first installed is the default the library keeps.
    for package in packages: library.install(package.path)
    for package in packages:
        overlay = overlays.get(package.id, package.overlay if package.has_overlay() else None)
        if overlay is not None: library.publish_overlay(package.id, overlay)
    return library.snapshot()
