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

from character_library import Library, Package, need, skip_file_manager_files, write_json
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


def overlay_stage(package, stage):
    """package read with the NEW directory stage as its overlay, stage holding a copy of package's overlay: what an import
    writes there takes the place of package's entries of the same name."""
    stage = Path(stage)
    if package.has_overlay(): shutil.copytree(package.overlay, stage, copy_function=clone_or_copy, ignore=skip_file_manager_files)
    else: stage.mkdir()
    return Package(package.path, stage, package.unpacked)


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


def local_change(definition, package):
    """Make definition, package's character.json as a user change rewrites it, a local change of package: package's version, the
    base_sha256 of the published package package derives from, and previous_sha256, package's own, which tells each change's
    character.json from the last one's."""
    definition['version'] = package.version
    definition['base_sha256'] = package.base_sha256 or package.sha256
    definition['previous_sha256'] = package.sha256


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
