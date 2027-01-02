"""Import, rebuild and remove EFMI mod appearances of an installed character; the shell runs it by script path.

On success stdout ends with one JSON result line, after import's progress lines; on failure the last stderr line is
{"ok": false, "reason", "detail"}. A mod is a folder or a ZIP of one; the library keeps a copy of its folder, from which a later package gets the outfit.
"""
import argparse
import contextlib
import filecmp
import os
from pathlib import Path
import re
import shutil
import sys
from types import SimpleNamespace

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character import pack_rows
from character_library import Library, PackageError, PackagePath, file_manager_file, need_space, read_json, refused_read, relative, walk_error, write_json
from fsutil import replace
from infra.platform import long_path
from motion.zip_import import Failure, fail
from motion_tool import Progress, content_module, now, publishing, tool_main
from package_format import blob_names, file_names
from resource_store import clone_or_copy

# What a malformed import or a file missing from it raises.
IMPORT_ERRORS = (Failure, ValueError, LookupError, TypeError, FileNotFoundError)
# The mod folder being imported, in Library.staging's directory.
SOURCE = ".source"
# What model_import/source.py refuses a ZIP with, as an import's reason.
ZIP_REASONS = {**dict.fromkeys(("path_drive", "path_absolute", "path_parent", "link"), "unsafe_path"), **dict.fromkeys(("too_many_files", "too_large"), "mod_too_large"),
               **dict.fromkeys(("archive", "unreadable"), "bad_zip"),
               **dict.fromkeys(("archive_names", "duplicate_name"), "bad_names"), "encrypted": "encrypted"}
# Each has its own text in web/src/pages/character/labels.ts.
IMPORT_REASONS = (
    "unsupported_mod", "unsafe_path", "unmapped_component", "texture_mismatch",
    "nothing_to_import", "not_this_character", "unsupported_texture_format", "unsupported_geometry",
    "geometry_invalid", "channel_unresolved", "geometry_too_large", "ambiguous_ini", "absent_template_mesh",
    "duplicate_submesh", "skin_matrices_layout", "texture_size", "mod_too_large", "validate_failed",
)
STAGES = (("read", .2), ("compose", .25), ("write", .25), ("publish", .3))


def find(library, character):
    package = library.package(character)
    if package is None: fail("internal", "unknown_character: " + character)
    return package


def imported(package): return [entry["appearance"] for entry in records(package)]


def records(package):
    """Import records of package's outfits, as run_import writes them. An id names folders that are deleted (source_dir), and a
    package may come from anybody: a row with an id import_outfit does not give is no outfit."""
    if not package.render_enabled: return []
    rows = read_json(package.resolve(package.native_entry["presentation"]))["appearances"]
    return [dict(appearance=row["id"], name=row.get("name") or row["id"], folder=(row.get("source") or {}).get("folder", ""),
                 created_at=(row.get("source") or {}).get("imported_at", ""), removed_at=None) for row in rows
            if row.get("kind") == "imported" and re.fullmatch("mod_[a-z0-9_-]+", row["id"])]


def inside(folder, name):
    try: return folder / relative(name)
    except PackageError as error: fail("unsupported_mod", "%s: %r" % (error, name))


def documents(package):
    root = package.root
    d = SimpleNamespace(entry=package.native_entry)
    d.source_name, d.graph_name, d.pack_name = (d.entry[k]["file"] for k in ("source", "graph", "presentation"))
    d.source, d.graph, d.pack = (read_json(root / name) for name in (d.source_name, d.graph_name, d.pack_name))
    d.palette_name = pack_rows.single(d.pack, "animation", "palette_contract")
    d.palette = read_json(pack_rows.resolve(root, d.palette_name))
    d.settings_name = "interaction/mod-settings.json"
    d.settings = read_json(root / d.settings_name) if pack_rows.listed(d.pack, "interaction", "mod-settings.json") else None
    # What an outfit hangs its own swinging bones in. A folder keep_made wrote for one without any lacks them.
    archive = d.entry["actor_archive"]["file"]
    d.rig_name = read_json(root / archive).get("rig", {}).get("file") if (root / archive).is_file() else None
    d.cloth_name = "interaction/actor-cloth.json"
    d.rig, d.cloth = (read_json(root / name) if name and (root / name).is_file() else None for name in (d.rig_name, d.cloth_name))
    d.hung = False
    return d


def extend_frame(d, package):
    import vulkan_frame
    root, stage, name = package.root, package.overlay, d.entry["vulkan_frame"]["file"]
    named = set()
    # A package exported with an imported outfit has its draws in the table it ships.
    if any(a.get("kind") == "imported" for a in d.pack["appearances"] + package.shipped(d.pack_name)["appearances"]):
        table = vulkan_frame.rebuild(root, d.entry, content_module("package_copy").Entries(package).put)
        inside(stage, name).parent.mkdir(parents=True, exist_ok=True); inside(stage, name).write_bytes(table)
        named = blob_names(table) | {name}
    else: inside(stage, name).unlink(missing_ok=True)
    for path in [p for p in (stage / "vulkan").rglob("*") if p.is_file()]:
        if path.relative_to(stage).as_posix() not in named: path.unlink()


def finish(d, package):
    for name, document in ((d.source_name, d.source), (d.graph_name, d.graph), (d.palette_name, d.palette), (d.pack_name, d.pack)):
        write_json(inside(package.overlay, name), document)
    if d.hung:
        for name, document in ((d.rig_name, d.rig), (d.cloth_name, d.cloth)): write_json(inside(package.overlay, name), document)
    if "vulkan_frame" in d.entry: extend_frame(d, package)


def unimport(package, appearances):
    compose = content_module("outfit_compose")
    d, stage = documents(package), package.overlay
    before = set(file_names([d.source, d.graph]))
    settings = d.settings
    for appearance in appearances:
        emptied = compose.remove_appearance(d.source, d.graph, d.palette, d.pack, appearance, settings)
        if d.rig and d.cloth: d.hung |= compose.remove_chains(d.rig, d.cloth, appearance)
        inside(stage, "provenance/outfit-" + appearance + ".json").unlink(missing_ok=True)
        if emptied: inside(stage, d.settings_name).unlink(missing_ok=True); settings = None
    if settings is not None: write_json(inside(stage, d.settings_name), settings)
    for name in before - set(file_names([d.source, d.graph])): inside(stage, name).unlink(missing_ok=True)
    finish(d, package)


def strip(package, output, appearances):
    staged = content_module("package_copy").overlay_stage(package, output)
    unimport(staged, appearances)
    return staged


def carry_file(source, target):
    """target becomes the file source, by a second name of one file where the volume has them: neither is written to again."""
    target.parent.mkdir(parents=True, exist_ok=True)
    path = source._file() if isinstance(source, PackagePath) else source
    if path is not None:
        try: os.link(path, target); return
        except OSError: pass
    target.write_bytes(source.read_bytes())


def graft(package, donor, appearance):
    """Write appearance of donor, a package or the files keep_made kept, into package's overlay."""
    compose = content_module("outfit_compose")
    overlay = package.overlay
    d, old = documents(package), documents(donor)
    before = set(file_names([d.source, d.graph]))
    settings = compose.graft_appearance(d.source, d.graph, d.palette, d.pack, (old.source, old.graph, old.palette, old.pack), appearance,
                                        d.settings, old.settings)
    if d.rig and old.rig and old.cloth: d.hung = compose.graft_chains(d.rig, d.cloth, old.rig, old.cloth, appearance)
    report = "provenance/outfit-" + appearance + ".json"
    # Without its report an outfit is whole but for the warnings of its import.
    if (donor.root / relative(report)).is_file():
        inside(overlay, report).parent.mkdir(parents=True, exist_ok=True)
        inside(overlay, report).write_bytes((donor.root / relative(report)).read_bytes())
    if settings is not None: write_json(inside(overlay, d.settings_name), settings)
    for name in set(file_names([d.source, d.graph])) - before:
        if not (package.root / relative(name)).is_file(): carry_file(donor.root / name, inside(overlay, name))
    finish(d, package)


def source_dir(library, character, appearance):
    """Where the mod folder of an outfit is kept."""
    return library.imports_dir(character) / "outfit" / appearance.removeprefix("mod_")


def made_dir(library, character, appearance):
    """Where the finished files of an outfit character's package lacks are kept when its mod folder is not."""
    return library.imports_dir(character) / "outfit" / (appearance.removeprefix("mod_") + ".made")


def donor(library, character, appearance, previous):
    """What character's outfit is grafted from: its finished files where they are kept, else previous, the package that has it. A
    package with an outfit of that id beside them came with its own, and the user's waits."""
    kept = made_dir(library, character, appearance)
    return SimpleNamespace(root=kept, native_entry=read_json(kept / "entry.json")) if (kept / "entry.json").is_file() else previous


def unkept(library, character):
    """The names of the user's outfits character's package lacks and nothing is kept to make again from."""
    present = imported(library.package(character))
    return [entry["name"] for entry in library.read_imports(character, "outfit")["imports"] if entry["removed_at"] is None
            and entry["appearance"] not in present and not source_dir(library, character, entry["appearance"]).is_dir()
            and not (made_dir(library, character, entry["appearance"]) / "entry.json").is_file()]


def keep_made(folder, package, appearance):
    """Keep what graft reads of package's appearance, whole or not at all."""
    d, prefix = documents(package), "outfit:" + appearance + "/"
    draws = {n for n, draw in enumerate(d.source["draws"]) if draw["mesh"].startswith(prefix)}
    own = [x for x in (*d.source["draws"], *d.source.get("texture_variants", []), *(g for p in d.graph["passes"] for g in p.get("geometry", [])))
           if x["mesh"].startswith(prefix)]
    own += [x for field in ("state_overrides", "overrides") for x in d.graph["frame_inputs"][field] if x["draw_index"] in draws]
    for table in (d.graph["sampler_overrides"], *(p.get(field, {}) for p in d.graph["passes"] for field in ("texture_bindings", "sampler_overrides"))):
        own += [value for key, value in table.items() if key.startswith("draw:") and int(key.split(":")[1]) in draws]
    names, report = {d.source_name, d.graph_name, d.pack_name, d.palette_name} | set(file_names(own)), "provenance/outfit-" + appearance + ".json"
    if d.settings is not None: names.add(d.settings_name)
    if d.rig and d.cloth: names |= {d.entry["actor_archive"]["file"], d.rig_name, d.cloth_name}
    if (package.root / relative(report)).is_file(): names.add(report)
    for name in names: carry_file(package.root / relative(name), inside(folder, name))
    write_json(folder / "entry.json", d.entry)


@contextlib.contextmanager
def undone(overlay):
    """When the block fails, overlay is as before it: an import adds files and rewrites only the documents and the frame table."""
    files = {path for path in overlay.rglob("*") if path.is_file()}
    written = {path: path.read_bytes() for path in files if path.suffix == ".json" or path.is_relative_to(overlay / "vulkan")}
    try: yield
    except BaseException:
        for path in overlay.rglob("*"):
            if path.is_file() and path not in files: path.unlink()
        for path, data in written.items(): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data)
        raise


def make(package, source, record, progress=None):
    """Write the outfit of record into package's overlay from its mod folder source, which is named after it (new_id); the report."""
    report = content_module("import_outfit").import_outfit(package, source, name=record["name"], progress=progress)
    if report["appearance"]["id"] != record["appearance"]: raise ValueError("validate_failed: %s came out as %s" % (record["appearance"], report["appearance"]["id"]))
    # The user's name of the folder, not the kept copy's.
    report["source"]["folder"] = record["folder"]
    write_json(package.overlay / ("provenance/outfit-" + record["appearance"] + ".json"), report)
    pack = package.native_entry["presentation"]["file"]
    document = read_json(package.root / pack)
    next(row for row in document["appearances"] if row["id"] == record["appearance"])["source"]["folder"] = record["folder"]
    write_json(package.overlay / pack, document)
    return report


def carry(library, package, previous, record, moves):
    """Write the outfit of record into package's overlay: from its finished files or previous, the package that has it (donor), else
    from its mod folder. One of IMPORT_ERRORS says why package cannot take it: its overlay is as before, and what the outfit is made of
    is kept."""
    appearance = record["appearance"]
    entry, source = made_dir(library, package.id, appearance) / "entry.json", source_dir(library, package.id, appearance)
    try:
        if not package.render_enabled: fail("unsupported_character", "text-only")
        if previous is None and not entry.is_file(): fail("not_imported", "no file of it is kept")
        with undone(package.overlay): graft(package, donor(library, package.id, appearance, previous), appearance)
    except IMPORT_ERRORS as error:
        if refused_read(error): raise
        if source.is_dir() and package.render_enabled:
            with undone(package.overlay): make(package, source, record)
            return
        if previous is not None and not entry.is_file():
            folder = package.overlay.parent / entry.parent.name
            keep_made(folder, previous, appearance)
            moves[entry.parent] = folder
        raise


def refused(error):
    reason = str(error).split(":")[0]
    fail(reason if reason in (*IMPORT_REASONS, "disk_full") else "unsupported_mod", error)


def mod_files(source):
    """The files of the mod folder source, without links and a file manager's own."""
    files = []
    for folder, folders, names in os.walk(source, onerror=walk_error):
        folders[:] = [name for name in folders if not (path := Path(folder, name)).is_symlink() and not path.is_junction()]
        files += [path for name in names if not file_manager_file(name) and not (path := Path(folder, name)).is_symlink()]
    return files


def same_files(one, other):
    one, other = ({path.relative_to(folder): path for path in mod_files(folder)} for folder in (one, other))
    return one.keys() == other.keys() and all(filecmp.cmp(path, other[name], shallow=False) for name, path in one.items())


def copy_source(source, target):
    """target: a copy of the mod folder source."""
    files = mod_files(source)
    need_space(target.parent, sum(path.stat().st_size for path in files))
    for path in files:
        copy = target / path.relative_to(source)
        copy.parent.mkdir(parents=True, exist_ok=True); clone_or_copy(path, copy)


def unpacked(source, stages):
    """The mod folder of the ZIP source, unpacked in stages: its one folder at the top, else the whole of it."""
    root = Path(long_path((stages / SOURCE / ".zip").resolve()))
    try: content_module("model_import.source").unpack(source, root)
    except ValueError as error: fail(ZIP_REASONS.get(str(error).split(":")[1], "unsupported_mod"), error)
    top = list(root.iterdir())
    return top[0] if len(top) == 1 and top[0].is_dir() else root


def new_id(package, folder, records):
    """The id import_outfit gives an outfit whose folder is named after it, apart from every outfit of the user."""
    copy = content_module("package_copy")
    pack = read_json(package.resolve(package.native_entry["presentation"]))
    taken = {row["id"].casefold() for row in pack["appearances"]} | {entry["appearance"] for entry in records}
    name = copy.slug(folder, "outfit")
    # Room for unique's number within the length slug leaves.
    if "mod_" + name in taken: name = copy.unique(name[:copy.SLUG_MAX - 4].rstrip("_"), lambda name: "mod_" + name in taken)
    return "mod_" + name


def run_import(args):
    """Import the mod source, a folder or a ZIP: as the outfit appearance when it is given, else as a new one:  another mod, or
    another version of one the user has, may have a folder of the same name."""
    progress = Progress().span(STAGES); progress("read", 0)
    library = Library(args.library)
    module = content_module("import_outfit")
    with library.staging() as stages:
        package = find(library, args.character)
        present = {entry["appearance"]: entry for entry in records(package)}
        zipped = args.source.is_file(); source = unpacked(args.source, stages) if zipped else Path(long_path(args.source.resolve()))
        try: mod = module.eff_mod.load_eff(source) if module.is_eff(source) else module.efmi_mod.load_mod(source)
        except ValueError as error: refused(error)
        folder = args.source.stem if mod.root.name == ".zip" else mod.root.name
        imports = library.read_imports(package.id, "outfit")
        known = {entry["appearance"]: entry for entry in imports["imports"]}
        # One her package came with has no record before its first update.
        if args.appearance in present: known.setdefault(args.appearance, present[args.appearance])
        if args.appearance and args.appearance not in known: fail("not_imported", args.appearance)
        folders = {entry["appearance"]: path for entry in known.values() if (path := source_dir(library, package.id, entry["appearance"])).is_dir()}
        same = next((entry for a, entry in known.items() if a != args.appearance and (args.appearance or a in present)
                     and (same_files(mod.root, folders[a]) if a in folders else entry["folder"] == folder)), None)
        if same is not None: fail("duplicate_appearance", same["name"])
        worn = {**present, **known}.values()
        name, names = getattr(mod, "name", None) or getattr(mod, "id", None) or folder, {entry["name"] for entry in worn}
        record = known.get(args.appearance) or dict(
            appearance=new_id(package, folder, imports["imports"]), created_at=now(), removed_at=None,
            name=content_module("package_copy").unique(name, lambda name: name in names, " "))
        beside = [] if args.appearance else ["beside:" + entry["name"] for entry in worn if entry["folder"] == folder or entry["name"] == name][-1:]
        record["folder"] = folder
        kept = source_dir(library, package.id, record["appearance"])
        copy, warnings = stages / SOURCE / kept.name, []
        if zipped: replace(mod.root, copy)
        else:
            copy.mkdir(parents=True)
            try: copy_source(mod.root, copy)
            except ValueError as error: refused(error)
        imports["imports"] = list(dict(known, **{record["appearance"]: record}).values())
        # An outfit her package has only gets its folder back, published too, for undo.
        with publishing(library, package, stages, imports=("outfit", imports, copy, kept)) as (staged, _):
            if record["appearance"] not in present:
                try: warnings = beside + make(staged, copy, record, progress)["warnings"]
                except ValueError as error: refused(error)
                progress("publish", 0)
    progress("publish", 1)
    return dict(ok=True, character=package.id, version=package.version, made=record["appearance"] not in present,
                appearance=dict(id=record["appearance"], name=record["name"]), warnings=warnings)


def run_rebuild(args):
    """Make an outfit again, in its place among her looks, from the mod folder kept of it."""
    progress = Progress().span(STAGES); progress("read", 0)
    library = Library(args.library)
    with library.staging() as stages:
        package = find(library, args.character)
        record = next((entry for entry in library.read_imports(package.id, "outfit")["imports"] if entry["appearance"] == args.appearance), None)
        if args.appearance not in imported(package): fail("not_imported", args.appearance)
        source = source_dir(library, package.id, args.appearance)
        if record is None or not source.is_dir(): fail("no_source", args.appearance)
        pack = package.native_entry["presentation"]["file"]; before = read_json(package.root / pack)["appearances"]
        with publishing(library, package, stages) as (staged, _):
            unimport(staged, [args.appearance])
            try: warnings = make(staged, source, record, progress)["warnings"]
            except ValueError as error: refused(error)
            document, order = read_json(staged.root / pack), {row["id"]: n for n, row in enumerate(before)}
            document["appearances"].sort(key=lambda row: order[row["id"]]); n = order[args.appearance]
            document["appearances"][n]["source"]["imported_at"] = before[n]["source"]["imported_at"]
            write_json(staged.overlay / pack, document)
            progress("publish", 0)
    progress("publish", 1)
    return dict(ok=True, character=package.id, version=package.version, appearance=dict(id=args.appearance, name=record["name"]), warnings=warnings)


def reclaim(library, character):
    """Delete the folders of outfits character's records do not name; the caller holds the lock of the library, without which an
    undo loses what it puts back."""
    index = library.import_index(character, "outfit")
    if not index.is_file(): return
    live = {folder(library, character, entry["appearance"]).name for entry in library.read_imports(character, "outfit")["imports"] for folder in (source_dir, made_dir)}
    for path in index.parent.iterdir():
        if path.name not in live: shutil.rmtree(path, ignore_errors=True)


def run_remove(args):
    library = Library(args.library)
    with library.staging() as stages:
        package = find(library, args.character)
        imports = library.read_imports(package.id, "outfit")
        kept = [entry for entry in imports["imports"] if entry["appearance"] != args.appearance]
        present = args.appearance in imported(package)
        if not present and len(kept) == len(imports["imports"]): fail("not_imported", "%s has no imported appearance %s" % (package.id, args.appearance))
        # One her package lacks is published too, for undo.
        with publishing(library, package, stages, imports=("outfit", dict(imports, imports=kept)) if len(kept) < len(imports["imports"]) else None) as (staged, _):
            if present: unimport(staged, [args.appearance])
        with library._locked():
            library._settle()
            reclaim(library, package.id)
    return dict(ok=True, character=package.id, version=package.version, appearance=dict(id=args.appearance))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("import")
    for name in ("library", "source"): sub.add_argument("--" + name, type=Path, required=True)
    sub.add_argument("--character", required=True)
    sub.add_argument("--appearance", help="the outfit of the user this is the folder of")
    for command in ("rebuild", "remove"):
        sub = commands.add_parser(command)
        sub.add_argument("--library", type=Path, required=True)
        sub.add_argument("--character", required=True); sub.add_argument("--appearance", required=True)
    args = parser.parse_args()
    return tool_main(lambda: {"import": run_import, "rebuild": run_rebuild, "remove": run_remove}[args.command](args))


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
