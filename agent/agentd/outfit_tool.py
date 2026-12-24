"""Import and remove EFMI mod appearances of an installed character; the shell runs it by script path.

On success stdout ends with one JSON result line, after import's progress lines; on failure the last stderr line is
{"ok": false, "reason", "detail"}. A mod is a folder or a ZIP of one; the library keeps a copy of its folder, from which a later package gets the outfit.
"""
import argparse
import contextlib
import filecmp
import json
import os
from pathlib import Path
import re
import shutil
import sys
from types import SimpleNamespace

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character import pack_rows
from character_library import Library, PackageError, PackagePath, file_manager_file, need_space, read_json, relative, write_json
from fsutil import replace
from infra.platform import lock_file, long_path, plain_path
from motion.zip_import import Failure, fail
from motion_tool import Progress, content_module, now, publishing, unexpected
from package_format import file_names
from resource_store import clone_or_copy

# What a malformed import or a file missing from it raises.
IMPORT_ERRORS = (Failure, ValueError, LookupError, TypeError, FileNotFoundError)
# The mod folder being imported, in the directory outfit changes are staged in.
SOURCE = ".source"
# What model_import/source.py refuses a ZIP with, as an import's reason.
ZIP_REASONS = {**dict.fromkeys(("path_drive", "path_absolute", "path_parent", "link"), "unsafe_path"), **dict.fromkeys(("too_many_files", "too_large"), "mod_too_large"),
               **dict.fromkeys(("archive", "unreadable"), "bad_zip"),
               **dict.fromkeys(("archive_names", "duplicate_name"), "bad_names"), "encrypted": "encrypted"}
# Each has its own text in web/src/pages/character/labels.ts.
IMPORT_REASONS = (
    "unsupported_mod", "merged_skeleton", "unsafe_path", "unmapped_component", "missing_channel", "texture_mismatch",
    "nothing_to_import", "not_this_character", "unsupported_texture_format", "unsupported_geometry",
    "geometry_invalid", "channel_unresolved", "geometry_too_large", "ambiguous_ini", "absent_template_mesh",
    "absent_template_submesh", "index_format", "unknown_bone", "duplicate_bone", "duplicate_submesh",
    "skin_matrices_layout", "channel_size", "texture_size", "buffer_size", "mod_too_large", "encrypted", "bad_zip", "bad_names",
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
    d.dropped = []
    return d


def extend_frame(d, package):
    import vulkan_outfit
    root, stage, name = package.root, package.overlay, d.entry["vulkan_frame"]["file"]
    named = set()
    # A package exported with an imported outfit has its draws in the table it ships.
    if any(a.get("kind") == "imported" for a in d.pack["appearances"] + package.shipped(d.pack_name)["appearances"]):
        rig = read_json(root / read_json(root / d.entry["actor_archive"]["file"])["rig"]["file"])
        table = (root / name).read_bytes()
        for appearance, removed, geometry in d.dropped: table = vulkan_outfit.drop(table, appearance, removed, geometry)
        table = vulkan_outfit.extend(table, d.source, d.graph, d.palette, d.pack, rig, lambda r: (root / r["file"]).read_bytes(),
                                     content_module("package_copy").Entries(package).put)
        if d.dropped: table = vulkan_outfit.prune(table, d.source)
        inside(stage, name).parent.mkdir(parents=True, exist_ok=True); inside(stage, name).write_bytes(table)
        named = vulkan_outfit.blob_names(table) | {name}
    else: inside(stage, name).unlink(missing_ok=True)
    for path in [p for p in (stage / "vulkan").rglob("*") if p.is_file()]:
        if path.relative_to(stage).as_posix() not in named: path.unlink()


def finish(d, package):
    for name, document in ((d.source_name, d.source), (d.graph_name, d.graph), (d.palette_name, d.palette), (d.pack_name, d.pack)):
        write_json(inside(package.overlay, name), document)
    if "vulkan_frame" in d.entry: extend_frame(d, package)


def unimport(package, appearances):
    compose = content_module("outfit_compose")
    d, stage = documents(package), package.overlay
    before = set(file_names([d.source, d.graph]))
    settings = d.settings
    for appearance in appearances:
        geometry = {p["id"]: [g["mesh"] for g in p.get("geometry") or []] for p in d.graph["passes"]}
        draws, emptied = compose.remove_appearance(d.source, d.graph, d.palette, d.pack, appearance, settings)
        d.dropped.append((appearance, draws, geometry))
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


def unkept(library, character):
    """The names of the user's outfits character's package lacks and nothing is kept to make again from."""
    present = imported(library.package(character))
    return [entry["name"] for entry in library.read_imports(character, "outfit")["imports"] if entry["removed_at"] is None
            and entry["appearance"] not in present and not source_dir(library, character, entry["appearance"]).is_dir()
            and not (made_dir(library, character, entry["appearance"]) / "entry.json").is_file()]


def keep_made(library, package, appearance):
    """Keep what graft reads of package's appearance, whole or not at all."""
    folder, d, prefix = made_dir(library, package.id, appearance), documents(package), "outfit:" + appearance + "/"
    shutil.rmtree(folder, ignore_errors=True)
    draws = {n for n, draw in enumerate(d.source["draws"]) if draw["mesh"].startswith(prefix)}
    own = [x for x in (*d.source["draws"], *d.source.get("texture_variants", []), *(g for p in d.graph["passes"] for g in p.get("geometry", [])))
           if x["mesh"].startswith(prefix)]
    own += [x for field in ("state_overrides", "overrides") for x in d.graph["frame_inputs"][field] if x["draw_index"] in draws]
    for table in (d.graph["sampler_overrides"], *(p.get(field, {}) for p in d.graph["passes"] for field in ("texture_bindings", "sampler_overrides"))):
        own += [value for key, value in table.items() if key.startswith("draw:") and int(key.split(":")[1]) in draws]
    names, report = {d.source_name, d.graph_name, d.pack_name, d.palette_name} | set(file_names(own)), "provenance/outfit-" + appearance + ".json"
    if d.settings is not None: names.add(d.settings_name)
    if (package.root / relative(report)).is_file(): names.add(report)
    try:
        for name in names: carry_file(package.root / relative(name), inside(folder, name))
        write_json(folder / "entry.json", d.entry)
    except BaseException: shutil.rmtree(folder, ignore_errors=True); raise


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


def carry(library, package, previous, record):
    """Write the outfit of record into package's overlay: from previous, the package that has it, or its finished files, else from
    its mod folder. One of IMPORT_ERRORS says why package cannot take it: its overlay is as before, and what the outfit is made of
    is kept."""
    appearance = record["appearance"]
    entry, source = made_dir(library, package.id, appearance) / "entry.json", source_dir(library, package.id, appearance)
    try:
        if not package.render_enabled: fail("unsupported_character", "text-only")
        if previous is None and not entry.is_file(): fail("not_imported", "no file of it is kept")
        with undone(package.overlay): graft(package, previous or SimpleNamespace(root=entry.parent, native_entry=read_json(entry)), appearance)
    except IMPORT_ERRORS:
        if source.is_dir() and package.render_enabled:
            with undone(package.overlay): make(package, source, record)
            return
        if previous is not None: keep_made(library, previous, appearance)
        raise


@contextlib.contextmanager
def locked(library):
    """The directory to stage an outfit change of library in, for the one that runs."""
    stages = library.root / ".outfit-stage"; stages.mkdir(exist_ok=True)
    with (stages / ".lock").open("a", encoding="utf-8") as lock:
        try: lock_file(lock, blocking=False)
        except BlockingIOError: fail("busy", "another outfit import is running in " + plain_path(library.root))
        library.settle()
        shutil.rmtree(stages / SOURCE, ignore_errors=True)  # of an import that was killed
        try: yield stages
        finally: shutil.rmtree(stages / SOURCE, ignore_errors=True)


def refused(error):
    reason = str(error).split(":")[0]
    fail(reason if reason in (*IMPORT_REASONS, "disk_full") else "unsupported_mod", error)


def mod_files(source):
    """The files of the mod folder source, without links and a file manager's own."""
    files = []
    for folder, folders, names in os.walk(source):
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


def new_id(library, package, folder, records):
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
    package = find(library, args.character)
    module, present = content_module("import_outfit"), imported(package)
    with locked(library) as stages:
        zipped = args.source.is_file(); source = unpacked(args.source, stages) if zipped else Path(long_path(args.source.resolve()))
        try: mod = module.eff_mod.load_eff(source) if module.is_eff(source) else module.efmi_mod.load_mod(source)
        except ValueError as error: refused(error)
        folder = args.source.stem if mod.root.name == ".zip" else mod.root.name
        imports = library.read_imports(package.id, "outfit")
        records = {entry["appearance"]: entry for entry in imports["imports"]}
        if args.appearance and args.appearance not in records: fail("not_imported", args.appearance)
        folders = {entry["appearance"]: path for entry in records.values() if (path := source_dir(library, package.id, entry["appearance"])).is_dir()}
        same = next((entry for a, entry in records.items() if a != args.appearance and (args.appearance or a in present)
                     and (same_files(mod.root, folders[a]) if a in folders else entry["folder"] == folder)), None)
        if same is not None: fail("duplicate_appearance", same["name"])
        name, names = args.name or getattr(mod, "name", None) or getattr(mod, "id", None) or folder, {entry["name"] for entry in records.values()}
        record = records.get(args.appearance) or dict(
            appearance=new_id(library, package, folder, imports["imports"]), created_at=now(), removed_at=None,
            name=content_module("package_copy").unique(name, lambda name: name in names, " "))
        beside = [] if args.appearance else ["beside:" + entry["name"] for entry in records.values() if entry["folder"] == folder or entry["name"] == name][-1:]
        record["folder"] = folder
        kept = source_dir(library, package.id, record["appearance"])
        copy, warnings = stages / SOURCE / kept.name, []
        if zipped: replace(mod.root, copy)
        else:
            copy.mkdir(parents=True)
            try: copy_source(mod.root, copy)
            except ValueError as error: refused(error)
        # An outfit her package has only gets its folder back, published too, for undo.
        with publishing(library, package, stages) as (staged, _):
            if record["appearance"] not in present:
                try: warnings = beside + make(staged, copy, record, progress)["warnings"]
                except ValueError as error: refused(error)
                progress("publish", 0)
        kept.parent.mkdir(parents=True, exist_ok=True)
        shutil.rmtree(kept, ignore_errors=True); os.rename(copy, kept)
        imports["imports"] = list(dict(records, **{record["appearance"]: record}).values())
        write_json(library.import_index(package.id, "outfit"), imports)
        shutil.rmtree(made_dir(library, package.id, record["appearance"]), ignore_errors=True)
    progress("publish", 1)
    return dict(ok=True, character=package.id, version=package.version, made=record["appearance"] not in present,
                appearance=dict(id=record["appearance"], name=record["name"]), warnings=warnings)


def run_remove(args):
    library = Library(args.library)
    package = find(library, args.character)
    with locked(library) as stages:
        imports = library.read_imports(package.id, "outfit")
        kept = [entry for entry in imports["imports"] if entry["appearance"] != args.appearance]
        present = args.appearance in imported(package)
        if not present and len(kept) == len(imports["imports"]): fail("not_imported", "%s has no imported appearance %s" % (package.id, args.appearance))
        # One her package lacks is published too, for undo.
        with publishing(library, package, stages) as (staged, _):
            if present: unimport(staged, [args.appearance])
        if len(kept) < len(imports["imports"]): write_json(library.import_index(package.id, "outfit"), dict(imports, imports=kept))
        for folder in (source_dir, made_dir): shutil.rmtree(folder(library, package.id, args.appearance), ignore_errors=True)
    return dict(ok=True, character=package.id, version=package.version, appearance=dict(id=args.appearance))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("import")
    for name in ("library", "source"): sub.add_argument("--" + name, type=Path, required=True)
    sub.add_argument("--character", required=True)
    sub.add_argument("--name"); sub.add_argument("--appearance", help="the outfit of the user this is the folder of")
    sub = commands.add_parser("remove")
    sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--character", required=True); sub.add_argument("--appearance", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps({"import": run_import, "remove": run_remove}[args.command](args), ensure_ascii=False))
        return 0
    except Failure as error: reason, detail = error.reason, str(error)
    except Exception as error: reason, detail = unexpected(error)
    print(json.dumps(dict(ok=False, reason=reason, detail=detail), ensure_ascii=False), file=sys.stderr)
    return 2


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
