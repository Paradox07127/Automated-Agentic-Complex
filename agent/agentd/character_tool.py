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
from character_library import CatalogSyncUnconfirmed, Library, Package, PackageError, need, package_failure, package_sources, version_key

# What a malformed package or archive raises: PackageError and ValueError for what the library checks, the rest for a
# character.json or zip member the checks do not reach.
BAD_PACKAGE = (PackageError, OSError, ValueError, zipfile.BadZipFile, zlib.error, KeyError, TypeError, AttributeError)


def reason(error, where):
    """`<code>: <detail>` on one line (package_failure); where, the path the command read, is the detail of a bare code."""
    code, detail = package_failure(error)
    return f"{code}: {detail or where}"
import resource_store


def compose(sources, default, output):
    output = Path(output)
    need(not output.is_symlink(), "output_already_exists")
    if output.exists():
        need(output.is_dir() and not any(output.iterdir()), "output_already_exists")
        output.rmdir()
    output.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=".compose-", dir=output.parent))
    try:
        def copy_payload_file(source, destination):
            resource_store.link_or_copy(source, destination)
            shutil.copymode(source, destination)
        packages = []
        for source in sources:
            package = Package(source)
            need(not any(path.is_symlink() for path in package.root.rglob("*")), "runtime_symlink")
            destination = stage / "packages" / package.id / package.version
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(package.root, destination, copy_function=copy_payload_file)
            packages.append(Package(destination, deep=False))
        snapshot = Library(stage).publish(packages, default=default)
        stage.rename(output)
        return snapshot
    finally:
        if stage.exists(): shutil.rmtree(stage)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("install", "validate", "export"):
        sub = commands.add_parser(name); sub.add_argument("source", type=Path)
        if name == "install":
            sub.add_argument("--library", type=Path, required=True)
            sub.add_argument("--validate-with", type=Path)
            sub.add_argument("--confirmation", help="candidate and target fingerprints from a confirmed check")
            sub.add_argument("--replace", action="store_true", help="replace the installed package of the same id, whatever its version")
            sub.add_argument('--repair', action='store_true', help='recheck that the selected installed package is damaged before replacing it')
        if name == "export": sub.add_argument("--output", type=Path, required=True)
    sub = commands.add_parser("list"); sub.add_argument("--library", type=Path, required=True)
    sub = commands.add_parser('damage'); sub.add_argument('--library', type=Path, required=True)
    sub = commands.add_parser('prune'); sub.add_argument('--catalog', type=Path, required=True)
    sub = commands.add_parser('startup'); sub.add_argument('--catalog', type=Path, required=True)
    sub.add_argument('--character')
    sub = commands.add_parser("remove"); sub.add_argument("character"); sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--cleanup", nargs=2, metavar=("STATE_DIR", "INTENT"))
    sub.add_argument('--damaged-selection', metavar='SELECTION')
    sub = commands.add_parser("check", help="what install would do with each package among the sources (package_sources); writes nothing")
    sub.add_argument("sources", type=Path, nargs="+"); sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--include-confirmation", action="store_true", help="include candidate and target fingerprints")
    sub = commands.add_parser("compose")
    sub.add_argument("--package", type=Path, action="append", default=[])
    sub.add_argument("--default")
    sub.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == "install":
            need(args.validate_with is not None, "load_failed: host executable is not configured")
            library = Library(args.library)
            doc = library.import_path(args.source, validate_with=args.validate_with, replace=args.replace, repair=args.repair,
                                      confirmation=args.confirmation, progress=lambda stage, fraction: print(json.dumps(dict(event="progress", stage=stage, fraction=fraction)), flush=True))
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]])
        elif args.command == "compose":
            doc = compose(args.package, args.default, args.output)
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]])
        elif args.command == "list": result = Library(args.library).entries()
        elif args.command == 'damage': result = Library(args.library).damaged_entries()
        elif args.command == 'prune':
            result = {'status': Library.prune(args.catalog, lambda line: print(line, file=sys.stderr))}
        elif args.command == 'startup':
            from brain.characters import Repository
            repository = Repository(args.catalog, isolate_damage=True)
            result = {'character': repository.startup(args.character)}
        elif args.command == "remove":
            doc = Library(args.library).remove(args.character, args.cleanup, damaged_selection=args.damaged_selection)
            result = dict(revision=doc["revision"], ids=[x["id"] for x in doc["characters"]])
        elif args.command == "check":
            library, result, seen = Library(args.library), [], set()
            for picked in args.sources:
                try: sources = package_sources([picked])
                except OSError as error: sources = []; result.append(dict(source=str(picked), error=reason(error, picked)))
                for source in [s for s in sources if s not in seen]:
                    seen.add(source)
                    try: result.append(dict(source=str(source), **library.check(source, include_confirmation=args.include_confirmation)))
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
            # A mod's appearance stays on this machine: the export is a stripped copy.
            stripped = imported(Package(args.source))
            if stripped:
                with tempfile.TemporaryDirectory(prefix="endfield-export-") as temporary:
                    export_package(strip(args.source, Path(temporary) / "package", stripped, bump=False).root, args.output)
            else: export_package(args.source, args.output)
            result = dict(file=str(args.output), stripped_appearances=stripped)
        else:
            package = Package(args.source); result = dict(id=package.id, sha256=package.sha256, capabilities=package.document["capabilities"])
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except BAD_PACKAGE as error:
        if isinstance(error, CatalogSyncUnconfirmed) and error.receipt is not None:
            print(json.dumps(error.receipt, ensure_ascii=False), flush=True)
        where = next(getattr(args, name) for name in ("source", "output", "library", "catalog") if getattr(args, name, None) is not None)
        print(reason(error, where), file=sys.stderr); return 2


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
