"""Local data-only character package CLI, also used by Companion's import action."""
import argparse
import json
from pathlib import Path
import shutil
import sys
import tempfile
import zipfile
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves the script's folder off the path
from character import pack_rows
from character_library import Library, Package, need, package_failure, package_sources, read_json, version_key

# What a malformed package or archive raises: ValueError (PackageError among them) for what the library checks, the
# rest for a character.json or zip member the checks do not reach.
BAD_PACKAGE = (OSError, ValueError, zipfile.BadZipFile, zlib.error, KeyError, TypeError, AttributeError)
# The prefix of the directories the import tools make in the scratch directory the shell gives them.
WORK = "character-import-"
# The most bytes of a picture the import window shows; a larger one counts as none.
MAX_PICTURE = 8 * 1024**2


def reason(error, where):
    """`<code>: <detail>` on one line (package_failure); where, the path the command read, is the detail of a bare code."""
    code, detail = package_failure(error)
    return f"{code}: {detail or where}"


def contents(package, scratch):
    """What the import window shows of package beside Library.check's row. Its pictures are written into a new directory in scratch,
    which model_tool clean deletes; one that is missing or too large is null."""
    components, root = package.components, package.root
    pack = read_json(package.resolve(package.native_entry["presentation"])) if package.render_enabled else {}
    def rows(section, name, key):
        path = pack_rows.find(root, pack, section, name)
        return read_json(path)[key] if path is not None else []
    art = {name: components["ui"][name] for name in ("head", "portrait") if name in components.get("ui", {})}
    pictures = dict(head=None, portrait=None)
    if art:
        scratch.mkdir(parents=True, exist_ok=True); folder = Path(tempfile.mkdtemp(prefix=WORK, dir=scratch))
        for name, ref in art.items():
            try: data = package.resolve(ref).read_bytes()
            except (OSError, ValueError): continue
            if len(data) <= MAX_PICTURE: path = folder / (name + Path(ref["file"]).suffix); path.write_bytes(data); pictures[name] = str(path)
    voice = components.get("voice") or {}
    return dict(**pictures, profile=[{key: field.get(key) for key in ("key", "label", "value")} for field in package.game_data()["fields"]]
                if package.game_ref is not None else [],
                appearances=[dict(id=a["id"], name=a.get("name")) for a in pack.get("appearances", [])],
                motions=sum(len(rows(section, "actions.json", "actions")) for section in ("animation", "interaction")),
                expressions=sum(pose.get("adaptable") is True for pose in rows("animation", "expression-availability.json", "poses")),
                voice_languages=sorted(voice["model"]["languages"]) if "model" in voice else [voice["language"]] if voice else [],
                persona=package.card()["identity"], bytes=package.path.stat().st_size, origin=package.document.get("origin"))


def compose(sources, default, output):
    """A new library at output holding the package files sources, default its default character."""
    output = Path(output)
    need(not output.is_symlink(), "output_already_exists")
    if output.exists():
        need(output.is_dir() and not any(output.iterdir()), "output_already_exists")
        output.rmdir()
    output.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=".compose-", dir=output.parent))
    try:
        library = Library(stage)
        for source in sources: library.install(source)
        snapshot = library.publish(library.packages(), default=default)
        stage.rename(output)
        return snapshot
    finally:
        if stage.exists(): shutil.rmtree(stage)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("install", "validate"):
        sub = commands.add_parser(name); sub.add_argument("source", type=Path)
        if name == "install":
            sub.add_argument("--library", type=Path, required=True)
            sub.add_argument("--replace", action="store_true", help="replace the installed package of the same id, whatever its version")
            sub.add_argument('--repair', action='store_true', help='recheck that the selected installed package is damaged before replacing it')
            sub.add_argument("--expect", metavar="ID", help="refuse a source that names another character than ID, the one the user confirmed")
            sub.add_argument("--model", type=Path, help="the directory model_tool made with this package, kept in the library with it")
    sub = commands.add_parser("export", help="write the installed character's package, with the user's changes, to a new file")
    sub.add_argument("character"); sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--output", type=Path, required=True)
    sub = commands.add_parser('damage'); sub.add_argument('--library', type=Path, required=True)
    sub = commands.add_parser('prune'); sub.add_argument('--catalog', type=Path, required=True)
    sub = commands.add_parser('startup'); sub.add_argument('--catalog', type=Path, required=True)
    sub.add_argument('--character')
    sub = commands.add_parser("remove"); sub.add_argument("character"); sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--cleanup", nargs=2, metavar=("STATE_DIR", "INTENT"))
    sub.add_argument('--damaged', action='store_true', help='remove the damaged package of character')
    sub = commands.add_parser("check", help="what install would do with each package among the sources (package_sources)")
    sub.add_argument("sources", type=Path, nargs="+"); sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--scratch", type=Path, help="also tell what each package holds, its pictures written here")
    sub = commands.add_parser("unpacked", help="keep (on) or delete and stop writing (off) the .unpacked directories beside the package files")
    sub.add_argument("--library", type=Path, required=True); sub.add_argument("state", choices=("on", "off"))
    sub = commands.add_parser("compose")
    sub.add_argument("--package", type=Path, action="append", default=[])
    sub.add_argument("--default")
    sub.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == "install":
            library = Library(args.library)
            need(args.expect is None or Package(args.source).id == args.expect, "invalid_package: the source changed after it was checked")
            doc, lost = library.install(args.source, replace=args.replace, repair=args.repair, model=args.model,
                                        progress=lambda stage, fraction: print(json.dumps(dict(event="progress", stage=stage, fraction=fraction)), flush=True))
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]], not_carried_over=lost)
        elif args.command == "compose":
            doc = compose(args.package, args.default, args.output)
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]])
        elif args.command == "unpacked":
            doc = Library(args.library).keep_unpacked(args.state == "on")
            result = dict(revision=doc["revision"], unpacked=args.state)
        elif args.command == 'damage': result = Library(args.library).damaged_entries()
        elif args.command == 'prune':
            result = {'status': Library.prune(args.catalog, lambda line: print(line, file=sys.stderr))}
        elif args.command == 'startup':
            from brain.characters import Repository
            repository = Repository(args.catalog)
            result = {'character': repository.startup(args.character)}
        elif args.command == "remove":
            doc = Library(args.library).remove(args.character, args.cleanup, damaged=args.damaged)
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]])
        elif args.command == "check":
            library, result, seen = Library(args.library), [], set()
            for picked in args.sources:
                try: sources = package_sources([picked])
                except OSError as error: sources = []; result.append(dict(source=str(picked), error=reason(error, picked)))
                for source in [s for s in sources if s not in seen]:
                    seen.add(source)
                    try: result.append(dict(source=str(source), **library.check(source), **(contents(Package(source), args.scratch) if args.scratch else {})))
                    except BAD_PACKAGE as error: result.append(dict(source=str(source), error=reason(error, source)))
            # One install per character: of the versions picked, the highest, a copy of the installed one last; the rest are refused
            # here, not by the install after it.
            highest = {}
            rank = lambda row: (version_key(row["incoming_version"]), row["relation"] != "same")
            for row in result:
                if "id" in row and (row["id"] not in highest or rank(row) > rank(highest[row["id"]])):
                    highest[row["id"]] = row
            result = [row if "id" not in row or highest[row["id"]] is row else
                      dict(source=row["source"], error="duplicate_character_in_selection: " + row["id"] + " " + row["incoming_version"]) for row in result]
        elif args.command == "export":
            from character_library import export_package
            from outfit_tool import imported, strip
            package = Library(args.library).package(args.character)
            need(package is not None, "unknown_character: " + args.character)
            # A mod's appearance stays on this machine: the export is a stripped copy.
            stripped = imported(package)
            if stripped:
                with tempfile.TemporaryDirectory(prefix="endfield-export-") as temporary:
                    export_package(strip(package, Path(temporary) / "overlay", stripped), args.output)
            else: export_package(package, args.output)
            result = dict(file=str(args.output), stripped_appearances=stripped)
        else:
            package = Package(args.source); result = dict(id=package.id, version=package.version, capabilities=package.capabilities)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except BAD_PACKAGE as error:
        where = next(getattr(args, name) for name in ("source", "output", "library", "catalog") if getattr(args, name, None) is not None)
        print(reason(error, where), file=sys.stderr); return 2


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
