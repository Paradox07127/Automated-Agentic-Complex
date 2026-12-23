"""The character package CLI the shell and the release tools run."""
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
from character_library import LAST, NEW, SUFFIX, UNDO_S, Library, Package, export_package, need, package_failure, read_json, version_key

BAD_PACKAGE = (OSError, ValueError, zipfile.BadZipFile, zlib.error, KeyError, TypeError, AttributeError)
WORK = "character-import-"
MAX_PICTURE = 8 * 1024**2  # bytes of a picture the import window shows; a larger one counts as none


def reason(error, where):
    code, detail = package_failure(error)
    return f"{code}: {detail or where}"


def contents(package, scratch):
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


def package_files(path):
    if not path.is_dir(): return [path]
    return [child for child in sorted(path.iterdir(), key=lambda child: child.name)
            if child.suffix.lower() == SUFFIX and child.is_file() and not child.is_symlink()]


def compose(sources, default, output):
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
            sub.add_argument("--same-change", action="store_true", help="undo takes it back together with the last change")
    sub = commands.add_parser("export", help="write the installed character's package, with the user's changes, to a new file")
    sub.add_argument("character"); sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--output", type=Path, required=True)
    sub = commands.add_parser("last-change", help="the change undo takes back, with the disk space it takes"); sub.add_argument("--library", type=Path, required=True)
    sub = commands.add_parser("undo", help="put back what the last change started from"); sub.add_argument("--library", type=Path, required=True); sub.add_argument("--change", required=True, help="its id, as last-change gave it")
    sub.add_argument("--state-dir", type=Path, help="agentd's, whose open deletion of a removed character's memories goes first")
    sub = commands.add_parser('damage'); sub.add_argument('--library', type=Path, required=True)
    sub = commands.add_parser('prune'); sub.add_argument('--catalog', type=Path, required=True)
    sub = commands.add_parser("remove"); sub.add_argument("character"); sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--cleanup", nargs=2, metavar=("STATE_DIR", "INTENT"))
    sub.add_argument('--damaged', action='store_true', help='remove the damaged package of character')
    sub.add_argument("--same-change", action="store_true", help="undo takes it back together with the last change")
    sub = commands.add_parser("check", help="what install would do with each package among the sources, files or folders")
    sub.add_argument("sources", type=Path, nargs="+"); sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--scratch", type=Path, help="also tell what each package holds, its pictures written here")
    sub = commands.add_parser("compose")
    sub.add_argument("--package", type=Path, action="append", default=[])
    sub.add_argument("--default")
    sub.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == "install":
            library = Library(args.library)
            doc, lost, chains_left = library.install(args.source, replace=args.replace, repair=args.repair, model=args.model, expect=args.expect,
                                        undo=LAST if args.same_change else NEW,
                                        progress=lambda stage, fraction: print(json.dumps(dict(event="progress", stage=stage, fraction=fraction)), flush=True))
            import outfit_tool
            gone = outfit_tool.unkept(library, Package(args.source).id) if lost else []
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]], not_carried_over=[name for name in lost if name not in gone],
                          not_kept=[name for name in lost if name in gone], chain_edits_not_carried_over=chains_left)
        elif args.command == "compose":
            doc = compose(args.package, args.default, args.output)
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]])
        elif args.command == "last-change":
            library = Library(args.library); change = library.last_change(); now = {e["id"]: e for e in library.snapshot()["characters"]}
            kind = lambda c: "imported" if c["entry"] is None else "removed" if c["character"] not in now else \
                "updated" if now[c["character"]]["package"] != c["entry"]["package"] else "edited"
            result = dict(change=change and dict(id=change["id"], until=change["at"] + UNDO_S, bytes=library.undo_bytes(),
                                                 characters=[dict(id=c["character"], name=c["name"], kind=kind(c)) for c in change["changes"]]))
        elif args.command == "undo":
            doc, change = Library(args.library).undo(args.change, args.state_dir)
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]], undone=change["id"],
                          characters=[c["character"] for c in change["changes"]])
        elif args.command == 'damage': result = Library(args.library).damaged_entries()
        elif args.command == 'prune':
            result = {'status': Library.prune(args.catalog, lambda line: print(line, file=sys.stderr))}
        elif args.command == "remove":
            doc = Library(args.library).remove(args.character, args.cleanup, damaged=args.damaged, undo=LAST if args.same_change else NEW)
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]])
        elif args.command == "check":
            library, result, seen = Library(args.library), [], set()
            for picked in args.sources:
                try: sources = package_files(picked)
                except OSError as error: sources = []; result.append(dict(source=str(picked), error=reason(error, picked)))
                for source in [s for s in sources if s not in seen]:
                    seen.add(source)
                    try: result.append(dict(source=str(source), **library.check(source), **(contents(Package(source), args.scratch) if args.scratch else {})))
                    except BAD_PACKAGE as error: result.append(dict(source=str(source), error=reason(error, source)))
            highest = {}
            rank = lambda row: (version_key(row["incoming_version"]), row["relation"] != "same")
            for row in result:
                if "id" in row and (row["id"] not in highest or rank(row) > rank(highest[row["id"]])):
                    highest[row["id"]] = row
            result = [row if "id" not in row or highest[row["id"]] is row else
                      dict(source=row["source"], error="duplicate_character_in_selection: " + row["id"] + " " + row["incoming_version"]) for row in result]
        elif args.command == "export":
            from outfit_tool import imported, strip
            package = Library(args.library).package(args.character)
            need(package is not None, "unknown_character: " + args.character)
            # A mod's appearance stays on this machine.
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
