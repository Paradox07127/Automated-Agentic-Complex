"""Import and remove EFMI mod appearances: import publishes the overlay of one installed character with the mod's textures and geometry
as a new imported appearance, remove publishes it without one; Companion's outfit import runs it by script path.

On success stdout ends with one JSON result line, after import's progress lines; on failure the last stderr line is {"ok": false, "reason", "detail"}.
The mod's files are never kept: the library records only its folder name, name and time.
"""
import argparse
import datetime
import functools
import importlib
import json
from pathlib import Path
import shutil
import sys
from types import SimpleNamespace

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character import pack_rows
from character_library import Library, PackageError, read_json, relative, write_json
from infra.platform import lock_file
from motion.zip_import import Failure, fail
from motion_tool import Progress

INDEX_SCHEMA = "endfield-outfit-imports/v1"
# Each stage's share of the import's progress bar, in order: roughly its share of a timed outfit import.
STAGES = (("read", .2), ("compose", .25), ("write", .25), ("publish", .3))
# The importer's ValueError messages start with one of these reasons; any other message is a mod it cannot import.
IMPORT_REASONS = ("unsupported_mod", "merged_skeleton", "unsafe_path", "unmapped_component", "bone_out_of_range",
                  "missing_channel", "texture_mismatch", "nothing_to_import", "not_this_character",
                  "unsupported_texture_format", "unsupported_geometry", "geometry_invalid", "channel_unresolved",
                  "geometry_too_large", "ambiguous_ini", "absent_template_mesh", "absent_template_submesh", "index_format",
                  "unknown_bone", "duplicate_bone", "duplicate_submesh", "graph_store_missing", "skin_matrices_layout",
                  "channel_size", "texture_size", "buffer_size", "mod_too_large", "duplicate_appearance",
                  "invalid_mapping", "invalid_slot_hints", "invalid_lod1_bones", "invalid_mod_settings")


@functools.cache
def importer():
    """The importer package: the app's runtime/content when it is there, else the dev checkout's agentic_complex_build."""
    content = AGENTD.parent / "content"
    if (content / "import_outfit.py").is_file():
        sys.path[:0] = [str(AGENTD.parent), str(content)]
        return "content"
    sys.path.insert(0, str(AGENTD.parents[1] / "characters"))
    return "agentic_complex_build"


def outfit_module(name): return importlib.import_module(importer() + "." + name)


def find(library, character):
    package = library.package(character)
    if package is None: fail("internal", "unknown_character: " + character)
    return package


def imported(package):
    """The ids of package's kind=imported appearances, in pack order."""
    if not package.render_enabled: return []
    pack = read_json(package.resolve(package.native_entry["presentation"]))
    return [a["id"] for a in pack["appearances"] if a.get("kind") == "imported"]


def named_files(value):
    """Every "file" string anywhere in a JSON document."""
    if isinstance(value, list): return set().union(*map(named_files, value))
    if not isinstance(value, dict): return set()
    return set().union({value["file"]} if isinstance(value.get("file"), str) else set(), *map(named_files, value.values()))


def inside(folder, name):
    """folder / name for a name a package document gives: one that could leave folder fails as unsupported_mod."""
    try: return folder / relative(name)
    except PackageError as error: fail("unsupported_mod", "%s: %r" % (error, name))


def documents(package):
    """The documents package's appearances live in, by their entry names, read from package (its overlay over its file)."""
    root = package.root
    d = SimpleNamespace(entry=package.native_entry)
    d.source_name, d.graph_name, d.pack_name = (d.entry[k]["file"] for k in ("source", "graph", "presentation"))
    d.source, d.graph, d.pack = (read_json(root / name) for name in (d.source_name, d.graph_name, d.pack_name))
    d.palette_name = pack_rows.single(d.pack, "animation", "palette_contract")
    d.palette = read_json(pack_rows.resolve(root, d.palette_name))
    d.settings_name = "interaction/mod-settings.json"
    d.settings = read_json(root / d.settings_name) if pack_rows.listed(d.pack, "interaction", "mod-settings.json") else None
    # (appearance, manifest draw indices removed, each pass id's geometry meshes before) of each appearance strip removed, in order.
    d.dropped = []
    return d


def extend_frame(d, package):
    """Carry the appearances d's documents gained and lost into package's Windows frame table, the gained as import_outfit
    does, writing it into package's overlay stage, where the entries under vulkan/ the table no longer names are deleted.
    Without imported appearances left the package's own table holds: the stage keeps no table and nothing under vulkan/."""
    vulkan_outfit = importlib.import_module("vulkan_outfit")
    root, stage, name = package.root, package.overlay, d.entry["vulkan_frame"]["file"]
    named = set()
    if any(a.get("kind") == "imported" for a in d.pack["appearances"]):
        rig = read_json(root / read_json(root / d.entry["actor_archive"]["file"])["rig"]["file"])
        table = (root / name).read_bytes()
        for appearance, removed, geometry in d.dropped: table = vulkan_outfit.drop(table, appearance, removed, geometry)
        table = vulkan_outfit.extend(table, d.source, d.graph, d.palette, d.pack, rig, lambda r: (root / r["file"]).read_bytes(),
                                     outfit_module("package_copy").Entries(package).put)
        if d.dropped: table = vulkan_outfit.prune(table, d.source)
        inside(stage, name).parent.mkdir(parents=True, exist_ok=True); inside(stage, name).write_bytes(table)
        named = vulkan_outfit.blob_names(table) | {name}
    else: inside(stage, name).unlink(missing_ok=True)
    for path in [p for p in (stage / "vulkan").rglob("*") if p.is_file()]:
        if path.relative_to(stage).as_posix() not in named: path.unlink()


def finish(d, package):
    """Write the changed documents d of package and its Windows frame table into package's overlay stage."""
    for name, document in ((d.source_name, d.source), (d.graph_name, d.graph), (d.palette_name, d.palette), (d.pack_name, d.pack)):
        write_json(inside(package.overlay, name), document)
    if "vulkan_frame" in d.entry: extend_frame(d, package)


def unimport(package, appearances):
    """Write into package's overlay stage its documents without the imported appearances, their draws and import reports, and
    delete there the entries only they used."""
    compose = outfit_module("outfit_compose")
    d, stage = documents(package), package.overlay
    before = named_files([d.source, d.graph])
    settings = d.settings
    for appearance in appearances:
        geometry = {p["id"]: [g["mesh"] for g in p.get("geometry") or []] for p in d.graph["passes"]}
        result = compose.remove_appearance(d.source, d.graph, d.palette, d.pack, appearance, mod_settings=settings)
        d.dropped.append((appearance, result["draws"], geometry)); state = result["mod_settings"]
        inside(stage, "provenance/outfit-" + appearance + ".json").unlink(missing_ok=True)
        if state == "removed": inside(stage, d.settings_name).unlink(missing_ok=True); settings = None
    if settings is not None: write_json(inside(stage, d.settings_name), settings)
    for name in before - named_files([d.source, d.graph]): inside(stage, name).unlink(missing_ok=True)
    finish(d, package)


def strip(package, output, appearances):
    """package read with the NEW directory output as its overlay: a copy of package's overlay without the imported appearances
    (unimport)."""
    staged = outfit_module("package_copy").overlay_stage(package, output)
    unimport(staged, appearances)
    return staged


def graft(package, donor, overlay, appearances):
    """Write into overlay, the overlay stage package reads, the imported appearances of donor (a package of the same character
    built from another base), their draws, the entries they name that package lacks and their import reports."""
    compose = outfit_module("outfit_compose")
    d, old = documents(package), documents(donor)
    before = named_files([d.source, d.graph])
    settings = d.settings
    for appearance in appearances:
        settings = compose.graft_appearance(d.source, d.graph, d.palette, d.pack, (old.source, old.graph, old.palette, old.pack), appearance,
                                            mod_settings=settings, old_settings=old.settings)["mod_settings"]
        report = "provenance/outfit-" + appearance + ".json"
        inside(overlay, report).parent.mkdir(parents=True, exist_ok=True)
        inside(overlay, report).write_bytes((donor.root / relative(report)).read_bytes())
    if settings is not None: write_json(inside(overlay, d.settings_name), settings)
    for name in named_files([d.source, d.graph]) - before:
        if not (package.root / relative(name)).is_file():
            inside(overlay, name).parent.mkdir(parents=True, exist_ok=True); inside(overlay, name).write_bytes((donor.root / name).read_bytes())
    finish(d, package)


def locked(library, package, build, progress=lambda stage, fraction: None, record=lambda published: None):
    """Under the library's outfit lock: build(staged) writes into the overlay stage of staged, package read with a new stage holding
    a copy of its overlay as its overlay; the stage is published as package's overlay and always removed, and
    record(published) writes the import records. Returns the published package."""
    stages = library.root / ".outfit-stage"; stages.mkdir(exist_ok=True)
    with (stages / ".lock").open("a", encoding="utf-8") as lock:
        try: lock_file(lock, blocking=False)
        except BlockingIOError: fail("busy", "another outfit import is running in " + str(library.root))
        stage = stages / package.id
        shutil.rmtree(stage, ignore_errors=True)  # left by a killed import
        # key_text reads the live overlay, so it is taken before the build.
        built_from = package.key_text
        try:
            build(outfit_module("package_copy").overlay_stage(package, stage))
            progress("publish", 0)
            published = library.publish_overlay(package.id, stage, built_from=built_from)
            record(published)
            return published
        finally:
            shutil.rmtree(stage, ignore_errors=True)


def run_import(args):
    progress = Progress().span(STAGES); progress("read", 0)
    library = Library(args.library)
    package = find(library, args.character)
    report = {}
    def build(staged):
        try: report.update(outfit_module("import_outfit").import_outfit(staged, args.source, name=args.name, mapping=args.map,
                                                                        progress=progress))
        except ValueError as error:
            reason = str(error).split(":")[0]
            fail(reason if reason in IMPORT_REASONS else "unsupported_mod", error)
    def record(published):
        index = library.imports_dir(package.id) / "outfit" / "imports.json"
        imports = read_json(index) if index.exists() else dict(schema=INDEX_SCHEMA, imports=[])
        imports["imports"].append(dict(appearance=report["appearance"]["id"], name=report["appearance"]["name"],
                                       folder=report["source"]["folder"], created_at=report["source"]["imported_at"], removed_at=None))
        write_json(index, imports)
    published = locked(library, package, build, progress, record)
    progress("publish", 1)
    return dict(ok=True, character=package.id, version=published.version, appearance=report["appearance"],
                warnings=report.get("warnings", []))


def run_remove(args):
    library = Library(args.library)
    package = find(library, args.character)
    if args.appearance not in imported(package): fail("not_imported", "%s has no imported appearance %s" % (package.id, args.appearance))
    def record(published):
        index = library.imports_dir(package.id) / "outfit" / "imports.json"
        if index.exists():
            imports = read_json(index)
            now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
            for entry in imports["imports"]:
                if entry["appearance"] == args.appearance and entry["removed_at"] is None: entry["removed_at"] = now
            write_json(index, imports)
    published = locked(library, package, lambda staged: unimport(staged, [args.appearance]), record=record)
    return dict(ok=True, character=package.id, version=published.version, appearance=dict(id=args.appearance))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("import")
    for name in ("library", "source"): sub.add_argument("--" + name, type=Path, required=True)
    sub.add_argument("--character", required=True)
    sub.add_argument("--name"); sub.add_argument("--map", type=Path)
    sub = commands.add_parser("remove")
    sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--character", required=True); sub.add_argument("--appearance", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps({"import": run_import, "remove": run_remove}[args.command](args), ensure_ascii=False))
        return 0
    except Failure as error: reason, detail = error.reason, str(error)
    except Exception as error: reason, detail = "internal", "%s: %s" % (type(error).__name__, error)
    print(json.dumps(dict(ok=False, reason=reason, detail=detail), ensure_ascii=False), file=sys.stderr)
    return 2


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
