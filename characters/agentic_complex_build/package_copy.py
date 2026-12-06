"""Derive a new version of a character package in a stage beside its output, and publish a library generation of packages.

A caller keeps what differs between derivations: the bundle and package checks.
"""
from contextlib import contextmanager
from pathlib import Path
import shutil
import tempfile

from character_library import Library, Package, need, skip_file_manager_files, write_json
from resource_store import clone_or_copy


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


def publish_generation(source, root, replaced):
    """A NEW library at root with a copy of each package of the Library source, the package directory replaced[id] in place of
    the one of an id it names, and source's default character; returns the new catalog snapshot."""
    library = Library(root); library.root.mkdir()
    built = []
    # One snapshot for the packages and the default: source may change while the callers built their replacements.
    snapshot = source.snapshot()
    need(set(replaced) <= {e['id'] for e in snapshot['characters']}, 'replaced_character_not_in_library')
    # A new offline generation owns real APFS clones, never write-through
    # symlinks/hardlinks or a replacement underneath a live character-switch transaction.
    for original in map(source.load_entry, snapshot['characters']):
        package = Package(replaced.get(original.id, original.root))
        destination = library.root/'packages'/package.id/package.version; destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(package.root, destination, symlinks=True, copy_function=clone_or_copy)
        built.append(Package(destination))
    return library.publish(built, default=snapshot['default_character'])
