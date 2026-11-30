"""Derive a new version of a character package in a stage beside its output, and publish a library generation of packages.

A caller keeps what differs between derivations: the roles of new bundle files, the bundle and package checks, and
whether a file still as cloned keeps the package inventory's hash (cloned_ref) or is hashed again (common.reference).
"""
from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import tempfile

from character_library import Library, Package, need, skip_file_manager_files, write_json
from resource_store import clone_or_copy, digest
from .common import reference as ref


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


def cloned_ref(package, stage, p, root, kept=None):
    """ref(p, root) for p in stage, a staged copy of package; a file still as cloned (an APFS clone keeps size and mtime) keeps the
    hash of the package's inventory, which the library checks in the copy it publishes, and is put in kept ({file under root:
    sha256}) when given; a file the caller rewrote was read from a package file that must match it."""
    # String slices: p lies under root and root under stage, and relative_to is slow over every file of a package.
    key = str(p)[len(str(stage))+1:].replace(os.sep, '/'); known = package.inventory.get(key)
    if known is None: return ref(p, root)
    a, b = p.stat(), (package.root/key).stat()
    if (a.st_size, a.st_mtime_ns) != (b.st_size, b.st_mtime_ns):
        need(digest(package.root/key) == known['sha256'], 'file_sha_mismatch')
        return ref(p, root)
    file = str(p)[len(str(root))+1:].replace(os.sep, '/')
    if kept is not None: kept[file] = known['sha256']
    return dict(file=file, sha256=known['sha256'], byte_count=known['byte_count'])


def bundle_files(runtime, native_path, reference):
    """reference(p, runtime) of each file of the native bundle at runtime but its bundle document native_path, in path order."""
    return [reference(p, runtime) for p in sorted(runtime.rglob('*')) if p.is_file() and p != native_path]


def bump_patch(version):
    major, minor, patch = map(int, version.split('.'))
    return f'{major}.{minor}.{patch+1}'


def finish(stage, definition, output, reference, deep=False):
    """List every file of stage but character.json as definition's inventory with reference(p, stage), write character.json,
    load the package (deep: hashing every file) and rename stage to output."""
    definition['inventory'] = [reference(p, stage) for p in sorted(stage.rglob('*')) if p.is_file() and p != stage/'character.json']
    write_json(stage/'character.json', definition); Package(stage, deep=deep); stage.rename(output)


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
        built.append(Package(destination, deep=False))
    return library.publish(built, default=snapshot['default_character'])
