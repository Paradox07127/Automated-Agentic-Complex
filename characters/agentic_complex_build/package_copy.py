"""Stage what a user import writes into a character's overlay, name what it adds, and publish a library generation. An import never
rewrites the package file: Library.publish_overlay makes its stage the package's overlay."""
import functools
from pathlib import Path
import re
import shutil
import unicodedata
import zlib

from character_library import Library, Package, container, need, skip_file_manager_files
from resource_store import clone_or_copy

# The longest slug: an imported clip's entries (actor/clips/imported_vmd_<slug>-<n>.oracle) stay well under the 120-character name limit.
SLUG_MAX = 40


def slug(name, default):
    """The readable name of a user's file name (or title): lowercase, each run of characters outside [a-z0-9_-] one '_', no '_'
    at either end, at most SLUG_MAX characters; default when nothing is left."""
    text = re.sub(r'[^a-z0-9_-]+', '_', unicodedata.normalize('NFKC', name).lower()).strip('_')
    return text[:SLUG_MAX].strip('_') or default


def unique(base, taken, join='-'):
    """base, else base-2, base-3 ... (join before the number): the first name taken(name) refuses."""
    name, n = base, 1
    while taken(name):
        n += 1; name = f'{base}{join}{n}'
    return name


def entry_name(name, n=1):
    """The entry name name, each '/'-separated part a segment (container.segment, as the package converter makes one), with -n
    before the extension of its last part when n > 1; that part's stem is cut so that the name stays within the longest entry name."""
    *folders, last = [container.segment(part) for part in name.split('/')]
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
        # put never rewrites an entry, and an import reads each one many times.
        self.read = functools.lru_cache(64)(lambda file: (self.root / file).read_bytes())

    def holds(self, file, raw): return (self.root / file).is_file() and self.read(file) == raw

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


def publish_generation(source, root, overlays):
    """A NEW library at root with each package of the Library source, the overlay stage overlays[id] published as the overlay
    of each id it names (another keeps its overlay in source), and source's default character; returns the new catalog snapshot."""
    library = Library(root); library.root.mkdir()
    # One snapshot for the packages and the default: source may change while the callers built their overlays.
    snapshot = source.snapshot()
    need(set(overlays) <= {e['id'] for e in snapshot['characters']}, 'replaced_character_not_in_library')
    packages = sorted((source.load_entry(entry, snapshot) for entry in snapshot['characters']), key=lambda p: p.id != snapshot.get('default_character'))
    # The first installed is the default the library keeps.
    for package in packages: library.install(package.path)
    for package in packages:
        overlay = overlays.get(package.id, package.overlay if package.has_overlay() else None)
        if overlay is not None: library.publish_overlay(package.id, overlay)
    return library.snapshot()
