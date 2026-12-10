"""Offline startup seed merge. The Companion instance lock must be held.

Build a new immutable generation: every seed character's package is the seed's, with the user's overlay of the old one when
the version is the same, else one rebuilt from the user's outfit and motion imports, and the voice model of the old one;
custom roles with their overlays, the old catalog and the import records are retained.
Live import still cannot replace an ID underneath an active character-switch/C3 transaction.
"""
import argparse
import datetime
import json
from pathlib import Path
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from character_library import SUFFIX, Library, Package, json_bytes, need, read_json, without_voice_model, write_json, write_package
from infra.platform import long_path
from motion.zip_import import Failure
from resource_store import clone_or_copy, digest

# What a malformed import or a file missing from it raises.
IMPORT_ERRORS = (Failure, ValueError, LookupError, TypeError, FileNotFoundError)


def reapply(target, base, previous, work):
    """Publish the overlay of base, the package installed in target (the seed's, or one Library.install replaced previous
    with), rebuilt from the live imports of previous, the user's package of its character; returns their failures as
    (record, reason). Each import writes into a copy of the overlay the ones before it wrote: graft(package, donor, overlay,
    appearances) and import_file(package, source, format, overlay, ...) see package as base with that overlay. An import that
    cannot be rebuilt is left out and its record marked; an overlay that cannot be published marks every record. Only a
    verdict on the import's data (IMPORT_ERRORS) marks a record: any other error (disk full) aborts the merge. MMD motions
    are left to mmd-sync, which bakes them again later."""
    records = target.imports_dir(base.id)
    outfits, motions = records / "outfit" / "imports.json", records / "motion" / "imports.json"
    if not outfits.exists() and not motions.exists(): return []
    # Imported only here: a library without imports needs none of the importers.
    import motion_tool
    import outfit_tool
    outfit_index = read_json(outfits) if outfits.exists() else None
    motion_index = read_json(motions) if motions.exists() else None
    take = motion_tool.motion_import(".take") if motion_index is not None else None
    # An import base already holds (a file sealed with previous's overlay) stays as it is: importing it again is refused.
    held = set(outfit_tool.imported(base))
    appearances = [a for a in outfit_tool.imported(previous) if a not in held]
    takes = [e for e in (motion_index or {}).get("imports", [])
             if e["format"] != "vmd" and e["removed_at"] is None and e["action"] is not None]
    if takes:
        held = {row["id"] for row in read_json(motion_tool.pack_folder(base)[1] / "animation/actions.json")["actions"]}
        takes = [e for e in takes if e["action"] not in held]
    if not appearances and not takes: return []
    built_from = base.key_text
    overlay, applied, failures = None, [], []

    def stage(name):
        output = work / name
        if overlay is None: output.mkdir()
        else: shutil.copytree(overlay, output)
        return output, Package(base.path, output, base.unpacked)
    for n, appearance in enumerate(appearances):
        try:
            output, current = stage("outfit-%d" % n)
            outfit_tool.graft(current, previous, output, [appearance])
        except IMPORT_ERRORS as error:
            shutil.rmtree(work / ("outfit-%d" % n), ignore_errors=True)
            failures.append((("outfit", appearance), "%s: %s" % (type(error).__name__, error)))
        else: overlay = output; applied.append(("outfit", appearance))
    for n, entry in enumerate(takes):
        sources = motions.parent
        try:
            output, current = stage("motion-%d" % n)
            report = previous.root / "provenance" / (entry["format"] + "-" + entry["action"][len(entry["format"]) + 1:] + ".json")
            options = read_json(report) if report.exists() else None
            parts = motion_tool.motion_import(".pipeline").import_file(
                current, sources / entry["source"]["file"], entry["format"], output,
                take=options["source"]["take"] if options else 0, title=entry["title"],
                bgm=sources / entry["bgm"]["file"] if entry["bgm"] else None,
                bgm_start=entry["bgm"]["offset_s"] if entry["bgm"] else None,
                foot_lock=options["tracks"]["body"]["foot_lock"] if options else True)
        except IMPORT_ERRORS as error:
            shutil.rmtree(work / ("motion-%d" % n), ignore_errors=True)
            failures.append((("motion", entry), "%s: %s" % (type(error).__name__, error)))
        else:
            overlay = output; applied.append(("motion", entry))
            entry["action"], entry["clip"] = parts["action"]["id"], parts["action"]["clip"]
    if overlay is not None:
        try: target.publish_overlay(base.id, overlay, built_from=built_from)
        except ValueError as error:
            failures += [(record, "publish_failed: %s" % error) for record in applied]
    when = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    for (kind, record), reason in failures:
        print("%s: %s import %s not carried over: %s" % (base.id, kind, record if kind == "outfit" else record["title"], reason), file=sys.stderr)
        if kind == "outfit":
            for entry in (outfit_index or {}).get("imports", []):
                if entry["appearance"] == record and entry["removed_at"] is None: entry.update(removed_at=when, migration_failure=reason)
        else: record["removed_at"] = when
    if outfit_index is not None: write_json(outfits, outfit_index)
    if motion_index is not None: take.check_index(motion_index); write_json(motions, motion_index)
    return failures


def seeded_file(package, owner, output):
    """Write the new package file output: package without its voice model, with owner's voice component and model files
    when owner has them."""
    definition, names = without_voice_model(package)
    document = json.loads(definition or package.root.joinpath("character.json").read_bytes())
    extra = []
    if owner is not None and owner.voice_files:
        document["components"]["voice"] = owner.components["voice"]
        extra.append((owner, sorted(owner.voice_files)))
    write_package(package, output, json_bytes(document), names, extra)


def merge_seed(seed_catalog, seed_build, existing_catalog, existing_sha256, output, progress=None):
    """seed_build: the build number of the app whose seed this is.
    progress(done, total): called before the first character is installed and after each one; not called when output exists."""
    progress = progress or (lambda done, total: None)
    # The \\?\ form on Windows, as Library's root: the stage beside output holds the overlays.
    seed_catalog, existing_catalog, output = map(lambda p: Path(long_path(Path(p).resolve())), (seed_catalog, existing_catalog, output))
    need(digest(existing_catalog) == existing_sha256, 'existing_catalog_changed')
    if output.exists():
        marker = read_json(output / 'distribution-seed.json')
        need(marker.get('seed_build') == seed_build and marker.get('previous_catalog_sha256') == existing_sha256,
             'seed_generation_collision')
        result = Library(output).snapshot(); Library(output).packages()
        return result
    seed = Library(seed_catalog.parent, seed_catalog.name)
    existing = Library(existing_catalog.parent, existing_catalog.name)
    previous = {p.id: p for p in existing.packages()}
    seeded = {p.id: p for p in seed.packages()}
    selected = dict(previous, **seeded)
    old_default = existing.snapshot().get('default_character')
    default = old_default if old_default in selected else seed.snapshot()['default_character']
    output.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix='.seed-', dir=output.parent))
    try:
        # Install the default first: Library's atomic publisher preserves it.
        target = Library(stage)
        progress(0, len(selected))
        for done, cid in enumerate([default] + sorted(set(selected) - {default}), 1):
            package, owner = selected[cid], previous.get(cid)
            # A voice stays on its owner's devices: the seed's packages are distributed and carry none; the owner's own stays.
            if cid in seeded and (package.voice_files or owner is not None and owner.voice_files):
                staged = stage / ('.seeded' + SUFFIX)
                seeded_file(package, owner, staged)
                target.install(staged); staged.unlink()
            else: target.install(package.path)
            progress(done, len(selected))
        # Every character's, a removed one's too: removal keeps its import records and sources.
        for role in sorted((existing.root / 'user').iterdir()) if (existing.root / 'user').is_dir() else ():
            if existing.imports_dir(role.name).is_dir():
                shutil.copytree(existing.imports_dir(role.name), target.imports_dir(role.name), symlinks=True, copy_function=clone_or_copy)
        if (existing.root / 'mmd-library').is_dir():
            shutil.copytree(existing.root / 'mmd-library', stage / 'mmd-library', symlinks=True, copy_function=clone_or_copy)
        work = stage / '.reapply'; failed = {}
        for package in target.packages():
            old = previous.get(package.id)
            if old is None or not old.has_overlay(): continue
            # An overlay belongs to its version; another version's is rebuilt from the import records.
            if old.version == package.version: target.publish_overlay(package.id, old.overlay); continue
            work.mkdir(exist_ok=True)
            failures = reapply(target, package, old, work)
            if failures: failed[package.id] = [reason for _, reason in failures]
            shutil.rmtree(work)
        need(digest(existing_catalog) == existing_sha256, 'existing_catalog_changed')
        write_json(stage / 'distribution-seed.json', dict(schema='endfield-distribution-seed/v1',
            seed_build=seed_build, previous_catalog_sha256=existing_sha256, imports_not_carried_over=failed))
        stage.rename(output)
        return Library(output).snapshot()
    finally:
        if stage.exists(): shutil.rmtree(stage)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ['seed-catalog', 'existing-catalog', 'output']: parser.add_argument('--' + key, type=Path, required=True)
    for key in ['seed-build', 'existing-sha256']: parser.add_argument('--' + key, required=True)
    args = parser.parse_args()
    try:
        # packaged.ts `PROGRESS` reads these lines while the merge runs.
        result = merge_seed(args.seed_catalog, args.seed_build, args.existing_catalog, args.existing_sha256, args.output,
                            lambda done, total: print('progress %d %d' % (done, total), flush=True))
        print(json.dumps(dict(revision=result['revision'], ids=[x['id'] for x in result['characters']])))
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr); raise SystemExit(2)
