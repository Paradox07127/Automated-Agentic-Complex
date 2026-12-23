"""Import and remove EFMI mod appearances of an installed character; the shell runs it by script path.

On success stdout ends with one JSON result line, after import's progress lines; on failure the last stderr line is
{"ok": false, "reason", "detail"}. The mod's files are never kept: the library records only its folder name, name and
time.
"""
import argparse
import contextlib
import json
import os
from pathlib import Path
import shutil
import sys
from types import SimpleNamespace

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character import pack_rows
from character.outfit_reasons_generated import IMPORT_REASONS
from character_library import Library, PackageError, PackagePath, read_json, relative, write_json
from infra.platform import lock_file, plain_path
from motion.zip_import import Failure, fail
from motion_tool import Progress, content_module, on_stage

# What a malformed import or a file missing from it raises.
IMPORT_ERRORS = (Failure, ValueError, LookupError, TypeError, FileNotFoundError)
STAGES = (("read", .2), ("compose", .25), ("write", .25), ("publish", .3))


def find(library, character):
    package = library.package(character)
    if package is None: fail("internal", "unknown_character: " + character)
    return package


def imported(package):
    if not package.render_enabled: return []
    pack = read_json(package.resolve(package.native_entry["presentation"]))
    return [a["id"] for a in pack["appearances"] if a.get("kind") == "imported"]


def named_files(value):
    if isinstance(value, list): return set().union(*map(named_files, value))
    if not isinstance(value, dict): return set()
    return set().union({value["file"]} if isinstance(value.get("file"), str) else set(), *map(named_files, value.values()))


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
    if any(a.get("kind") == "imported" for a in d.pack["appearances"]):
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
    before = named_files([d.source, d.graph])
    settings = d.settings
    for appearance in appearances:
        geometry = {p["id"]: [g["mesh"] for g in p.get("geometry") or []] for p in d.graph["passes"]}
        draws, emptied = compose.remove_appearance(d.source, d.graph, d.palette, d.pack, appearance, settings)
        d.dropped.append((appearance, draws, geometry))
        inside(stage, "provenance/outfit-" + appearance + ".json").unlink(missing_ok=True)
        if emptied: inside(stage, d.settings_name).unlink(missing_ok=True); settings = None
    if settings is not None: write_json(inside(stage, d.settings_name), settings)
    for name in before - named_files([d.source, d.graph]): inside(stage, name).unlink(missing_ok=True)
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
    before = named_files([d.source, d.graph])
    settings = compose.graft_appearance(d.source, d.graph, d.palette, d.pack, (old.source, old.graph, old.palette, old.pack), appearance,
                                        d.settings, old.settings)
    report = "provenance/outfit-" + appearance + ".json"
    inside(overlay, report).parent.mkdir(parents=True, exist_ok=True)
    inside(overlay, report).write_bytes((donor.root / relative(report)).read_bytes())
    if settings is not None: write_json(inside(overlay, d.settings_name), settings)
    for name in named_files([d.source, d.graph]) - before:
        if not (package.root / relative(name)).is_file(): carry_file(donor.root / name, inside(overlay, name))
    finish(d, package)


def made_dir(library, character, appearance):
    """Where the finished files of an outfit character's package lacks are kept."""
    return library.imports_dir(character) / "outfit" / (appearance.removeprefix("mod_") + ".made")


def keep_made(library, package, appearance):
    """Keep what graft reads of package's appearance."""
    folder, d, prefix = made_dir(library, package.id, appearance), documents(package), "outfit:" + appearance + "/"
    shutil.rmtree(folder, ignore_errors=True)
    draws = {n for n, draw in enumerate(d.source["draws"]) if draw["mesh"].startswith(prefix)}
    own = [x for x in (*d.source["draws"], *d.source.get("texture_variants", []), *(g for p in d.graph["passes"] for g in p.get("geometry", [])))
           if x["mesh"].startswith(prefix)]
    own += [x for field in ("state_overrides", "overrides") for x in d.graph["frame_inputs"][field] if x["draw_index"] in draws]
    for table in (d.graph["sampler_overrides"], *(p.get(field, {}) for p in d.graph["passes"] for field in ("texture_bindings", "sampler_overrides"))):
        own += [value for key, value in table.items() if key.startswith("draw:") and int(key.split(":")[1]) in draws]
    names = {d.source_name, d.graph_name, d.pack_name, d.palette_name, "provenance/outfit-" + appearance + ".json"} | named_files(own)
    if d.settings is not None: names.add(d.settings_name)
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


def carry(library, package, previous, appearance):
    """Write the user's appearance into package's overlay, from previous, the package that has it, or else from its kept files.
    One of IMPORT_ERRORS says why package cannot take it: its overlay is as before, and the outfit's files are kept."""
    entry = made_dir(library, package.id, appearance) / "entry.json"
    try:
        if previous is None and not entry.is_file(): fail("not_imported", "no file of it is kept")
        with undone(package.overlay): graft(package, previous or SimpleNamespace(root=entry.parent, native_entry=read_json(entry)), appearance)
    except IMPORT_ERRORS:
        if previous is not None: keep_made(library, previous, appearance)
        raise


def locked(library, package, build, progress=lambda stage, fraction: None, record=lambda published: None):
    """build(staged) runs under the library's outfit lock."""
    stages = library.root / ".outfit-stage"; stages.mkdir(exist_ok=True)
    with (stages / ".lock").open("a", encoding="utf-8") as lock:
        try: lock_file(lock, blocking=False)
        except BlockingIOError: fail("busy", "another outfit import is running in " + plain_path(library.root))
        stage = stages / package.id
        # key_text reads the live overlay, so it is taken before the build.
        built_from = package.key_text
        try:
            build(on_stage(package, stage))
            progress("publish", 0)
            published = library.publish_overlay(package.id, stage, built_from=built_from)
            record(published)
            return published
        finally: shutil.rmtree(stage, ignore_errors=True)


def run_import(args):
    progress = Progress().span(STAGES); progress("read", 0)
    library = Library(args.library)
    package = find(library, args.character)
    report, imports = {}, library.read_imports(package.id, "outfit")
    def build(staged):
        try: report.update(content_module("import_outfit").import_outfit(staged, args.source, name=args.name,
                                                                        progress=progress))
        except ValueError as error:
            reason = str(error).split(":")[0]
            fail(reason if reason in IMPORT_REASONS else "unsupported_mod", error)
        same = next((e for e in imports["imports"] if e["appearance"] == report["appearance"]["id"]), None)
        if same is not None and same["folder"] != report["source"]["folder"]: fail("duplicate_appearance", same["name"])
    def record(published):
        entry = dict(appearance=report["appearance"]["id"], name=report["appearance"]["name"],
                     folder=report["source"]["folder"], created_at=report["source"]["imported_at"], removed_at=None)
        imports["imports"] = [e for e in imports["imports"] if e["appearance"] != entry["appearance"]] + [entry]
        write_json(library.import_index(package.id, "outfit"), imports)
        shutil.rmtree(made_dir(library, package.id, entry["appearance"]), ignore_errors=True)
    published = locked(library, package, build, progress, record)
    progress("publish", 1)
    return dict(ok=True, character=package.id, version=published.version, appearance=report["appearance"],
                warnings=report.get("warnings", []))


def run_remove(args):
    library = Library(args.library)
    package = find(library, args.character)
    index = library.import_index(package.id, "outfit")
    imports = library.read_imports(package.id, "outfit")
    kept = [entry for entry in imports["imports"] if entry["appearance"] != args.appearance]
    def forget(published):
        if len(kept) < len(imports["imports"]): write_json(index, dict(imports, imports=kept))
        shutil.rmtree(made_dir(library, package.id, args.appearance), ignore_errors=True)
    if args.appearance in imported(package): locked(library, package, lambda staged: unimport(staged, [args.appearance]), record=forget)
    elif len(kept) < len(imports["imports"]): forget(package)
    else: fail("not_imported", "%s has no imported appearance %s" % (package.id, args.appearance))
    return dict(ok=True, character=package.id, version=package.version, appearance=dict(id=args.appearance))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("import")
    for name in ("library", "source"): sub.add_argument("--" + name, type=Path, required=True)
    sub.add_argument("--character", required=True)
    sub.add_argument("--name")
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
