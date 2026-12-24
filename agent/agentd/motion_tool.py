"""Import, list, rename and remove one character's motions; the shell runs it by script path. Each edit but a new name publishes the
character rebuilt with it. MMD dances are dance_tool's.

On success stdout ends with one JSON result line; import first emits progress lines. On failure
the last stderr line is {"ok": false, "reason", "detail"}.
"""
import argparse
import contextlib
import datetime
import filecmp
import functools
import importlib
import json
import math
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character_library import LAST, Library, PackageError, _plain_entry, link, package_failure, read_json, write_json
from infra.platform import plain_path
from motion.zip_import import AUDIO, Failure, fail
from resource_store import clone_or_copy

# The host refuses a character with more action rows, or more motion media tracks, than these.
HOST_ROWS = 192
HOST_TRACKS = 128
SOURCE_REASONS = ("unsupported_format", "bad_source", "bad_vmd", "vmd_incomplete", "vmd_old", "no_animation", "unmapped_skeleton", "too_long",
                  "music_unreadable", "music_format", "music_too_large", "music_decoder")
TAKE_STAGES = (("read", .05), ("retarget", .45), ("write", .3), ("publish", .2))
MAX_TITLE = 64


class Progress:
    def __init__(self, **counts): self.counts, self.printed = counts, None

    def span(self, stages, start=0.0, end=1.0):
        at, spans = start, {}
        for name, share in stages: spans[name] = (at, (end - start) * share); at += spans[name][1]
        return lambda stage, fraction: self.show(stage, spans[stage][0] + spans[stage][1] * fraction)

    def show(self, stage, fraction):
        line = dict(event="progress", stage=stage, fraction=round(min(fraction, 1.0), 3), **self.counts)
        if self.printed is not None:
            line["fraction"] = max(line["fraction"], self.printed["fraction"])
            if (stage == self.printed["stage"] and line["fraction"] - self.printed["fraction"] < .005 and line["fraction"] < 1
                    and self.counts.items() <= self.printed.items()): return
        self.printed = line
        print(json.dumps(line), flush=True)


@functools.cache
def importer():
    content, characters = AGENTD.parent / "content", AGENTD.parents[1] / "characters"
    packaged = (content / "import_vmd.py").is_file()
    sys.path[:0] = [str(AGENTD.parent), str(content)] if packaged else [str(characters)]
    if packaged:
        for variable, name, _ in importlib.import_module("content.native_library").TARGETS.values():
            os.environ.setdefault(variable, str(AGENTD.parent / "tools" / name))
    return "content" if packaged else "agentic_complex_build"


def content_module(name):
    return importlib.import_module(importer() + "." + name)


def motion_import(suffix): return content_module("motion_import" + suffix)


def source_failure(error, otherwise="bad_source"):
    reason = str(error).split(":")[0]
    fail(reason if reason in SOURCE_REASONS else otherwise, error)


def find(library, character):
    package = library.package(character)
    if package is None: fail("internal", "unknown_character: " + character)
    if not package.render_enabled: fail("unsupported_character", character + " is text-only: it has no body to move")
    return package


def pack_folder(package):
    runtime = package.root / Path(package.native_ref["file"]).parent
    return runtime, (runtime / package.native_entry["presentation"]["file"]).parent


def animation_rows(package): return read_json(pack_folder(package)[1] / "animation/actions.json")["actions"]


def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def room(package):
    """Refuses a motion for which package has no room."""
    _, pack = pack_folder(package)
    rows = sum(len(read_json(pack / section / "actions.json")["actions"]) for section in ("animation", "interaction"))
    if rows >= HOST_ROWS: fail("too_many_actions", "%s already has %d action rows; the host loads at most %d" % (package.id, rows, HOST_ROWS))
    media = pack / "animation/motion-media.json"
    tracks = len(read_json(media)["tracks"]) if media.exists() else 0
    if tracks >= HOST_TRACKS: fail("too_many_media", "%s already has %d motion media tracks; the host loads at most %d" % (package.id, tracks, HOST_TRACKS))


def precheck(package, source, take=0):
    runtime, _ = pack_folder(package)
    try: fmt = motion_import(".formats").detect(source)
    except ValueError as error: fail("unsupported_format", error)
    try: motion_import(".pipeline").probe_file(source, fmt, take)
    except ValueError as error: source_failure(error)
    if fmt == "generated": return fmt
    rig = read_json(package.root / read_json(runtime / package.native_entry["actor_archive"]["file"])["rig"]["file"])
    source = content_module("mmd.skeleton").MmdSkeleton()
    try:
        humanoid = content_module("mmd.native_rig").package_humanoid(package)
        content_module("stance").Rig(rig, humanoid)
        content_module("mmd.retarget").VmdToNative(content_module("mmd.native_rig").NativeRig(rig, humanoid), content_module("mmd.rig_math").Retarget, source)
    except (KeyError, ValueError) as error: fail("missing_bones", "%s's rig cannot take the motion: %r" % (package.id, error))
    return fmt


def kept_name(path, folder):
    copy, suffix = content_module("package_copy"), path.suffix.lower()
    taken = lambda stem: (folder / (stem + suffix)).exists() and not filecmp.cmp(path, folder / (stem + suffix), shallow=False)
    return copy.unique(copy.slug(path.stem, "source"), taken) + suffix


def keep(path, folder):
    name = kept_name(path, folder)
    if not (folder / name).exists():
        shutil.copyfile(path, folder / (name + ".partial")); os.replace(folder / (name + ".partial"), folder / name)
    return name


def unexpected(error):
    """(reason, detail) of an error that is no Failure."""
    code = package_failure(error)[0]
    return code if code in ("disk_full", "file_in_use") else "internal", "%s: %s" % (type(error).__name__, error)


def on_stage(package, stage):
    shutil.rmtree(stage, ignore_errors=True)
    # Keys and music are most of the size, and nothing here writes over them: where the volume makes no clones, a copy takes seconds.
    bulk = lambda source, target: (link if Path(source).suffix in (".keys", ".wav") else clone_or_copy)(source, target)
    return content_module("package_copy").overlay_stage(package, stage, bulk)


@contextlib.contextmanager
def publishing(library, package, stages, same_change=False):
    stage, built_from = stages / "overlay", package.key_text
    with library.remembered(package) as undo:
        yield on_stage(package, stage), stage
        library.publish_overlay(package.id, stage, built_from=built_from, undo=LAST if same_change else undo)


def music(path):
    if path is not None and path.suffix.lower() not in AUDIO: fail("music_format", path.name)
    return path


def finite(seconds):
    """--bgm-start: any finite number of seconds; a negative one starts the music after that much silence."""
    if seconds is not None and not math.isfinite(seconds): fail("bad_source", "--bgm-start must be a finite number of seconds")




@contextlib.contextmanager
def recorded(library, package, action, has):
    """Around a publication and the import records its body writes before it, so a tool killed between the two leaves none that is wrong
    for good. A publication that fails puts the records back unless package has action (has) or lacks it as it was to."""
    path = library.import_index(package.id, "motion")
    before = read_json(path) if path.exists() else None
    try: yield
    except Exception:
        try: made = any(row["id"] == action for row in animation_rows(library.package(package.id))) == has
        except (PackageError, OSError): made = False
        if not made:
            if before is not None: write_json(path, before)
            else: path.unlink(missing_ok=True)
        raise


def inputs_of(entry):
    return dict(format=entry["format"], source=entry["source"]["file"], take=entry["take"],
                bgm=(entry["bgm"]["file"], entry["bgm"]["offset_s"]) if entry["bgm"] else None, foot_lock=entry["foot_lock"])


def unnamed(sources, live):
    """Delete the files of sources that live does not name; one in use stays until the next time."""
    for path in sources.iterdir():
        if path.is_file() and path.name not in live:
            with contextlib.suppress(OSError): path.unlink()


def run(args):
    finite(args.bgm_start)
    bar = Progress(); bar.show("read", 0)
    library = Library(args.library)
    package = find(library, args.character)
    title, body, bgm = args.title or args.source.stem, args.source, music(args.bgm)
    room(package)
    fmt = precheck(package, body, args.take)
    if bgm:
        try: content_module("import_vmd").check_music(bgm)
        except ValueError as error: source_failure(error, "music_unreadable")
    with tempfile.TemporaryDirectory(prefix="agentic-complex-import-") as scratch:
        if fmt in ("gltf", "vrma"):
            try: body = motion_import(".gltf").packed(body, Path(scratch))
            except ValueError as error: source_failure(error)
        return add_take(args, library, package, bar, fmt, body, bgm, args.bgm_start if bgm else None, title)


def add_take(args, library, package, bar, fmt, body, bgm, bgm_start, title):
    take = motion_import(".take")
    with library.staging() as stages, library.remembered(package) as undo:
        built_from = package.key_text
        stage = stages / "overlay"
        progress = bar.span(TAKE_STAGES)
        progress("read", 1)
        sources = library.imports_dir(package.id) / "motion"
        sources.mkdir(parents=True, exist_ok=True)
        imports = library.read_imports(package.id, "motion", take.INDEX_SCHEMA)
        name = lambda path: path and kept_name(path, sources)
        present = {row["id"] for section in ("animation", "interaction")
                   for row in read_json(pack_folder(package)[1] / section / "actions.json")["actions"]}
        given = dict(format=fmt, source=name(body), take=args.take,
                     bgm=(name(bgm), bgm_start) if bgm else None, foot_lock=True)
        if any(e["removed_at"] is None and e["action"] in present and inputs_of(e) == given for e in imports["imports"]):
            fail("already_imported", "%s already has an import of %s" % (package.id, body.name))
        waiting = {e["was"]: inputs_of(e) == given for e in imports["imports"] if e["action"] is None and e.get("was")}
        identity = next((was.removeprefix(fmt + "_") for was, mine in waiting.items() if mine), None)
        reserved = [was for was, mine in waiting.items() if not mine]
        staged = on_stage(package, stage)
        try:
            parts = motion_import(".pipeline").import_file(
                staged, body, fmt, stage, take=args.take, title=title, bgm=bgm, bgm_start=bgm_start,
                progress=progress, identity=identity, reserved=reserved)
        except ValueError as error:
            if "motion_already_imported" in str(error): fail("already_imported", error)
            source_failure(error)
        progress("publish", 0)
        kept = lambda path: dict(file=keep(path, sources), name=path.name) if path else None
        created = now()
        record = dict(action=parts["action"]["id"], clip=parts["action"]["clip"], format=parts["format"], title=title,
                      source=kept(body), take=args.take, foot_lock=True,
                      bgm=dict(kept(bgm), offset_s=bgm_start) if bgm else None,
                      created_at=created, removed_at=None)
        with recorded(library, package, parts["action"]["id"], True):
            # One of the same inputs waited for a package that can take it; one of the same name was never published.
            imports["imports"] = [e for e in imports["imports"] if inputs_of(e) != given and e["action"] != record["action"]] + [record]
            write_json(sources / "imports.json", imports)
            library.publish_overlay(package.id, stage, built_from=built_from, undo=LAST if args.same_change else undo)
    progress("publish", 1)
    return take.build_result(character=package.id, version=package.version, created_at=created, **parts)


def reclaim(sources, imports):
    live = {entry[key]["file"] for entry in imports["imports"]
            for key in ("source", "bgm", "zip") if entry.get(key) is not None}
    unnamed(sources, live | {"imports.json"})


def sweep(library, report):
    """Delete the copies of motions no record names, which a killed import leaves; the caller holds the lock of Library.staging."""
    plain = lambda path: all(_plain_entry(p, stat.S_ISDIR) for p in (path, *path.parents) if p.is_relative_to(library.root))
    for folder in library.root.glob("user/*/imports/motion"):
        if not plain(folder): continue
        try: reclaim(folder, library.read_imports(folder.parents[1].name, "motion"))
        except (OSError, ValueError, LookupError, TypeError) as error: report("library prune left %s: %s" % (plain_path(folder), error))


def named(index, action, title):
    """Gives action its new name in the import records index: in its row, else beside them for a motion her package came with."""
    doc = read_json(index) if index.exists() else {"schema": motion_import(".take").INDEX_SCHEMA, "imports": []}
    entry = next((e for e in doc["imports"] if e["action"] == action and e["removed_at"] is None), None)
    if entry is not None: entry["title"] = title
    else: doc.setdefault("titles", {})[action] = title
    index.parent.mkdir(parents=True, exist_ok=True); write_json(index, doc)


def rename(args):
    """The name is a record beside the package: nothing that shows her reads the package again."""
    library = Library(args.library)
    package = find(library, args.character)
    title = args.title.strip()
    if not 1 <= len(title) <= MAX_TITLE: fail("bad_title", "bad_title")
    with library.staging():
        kept = library.undo_dir / str(library.snapshot()["revision"])  # a new name is no change: undo leaves it
        if not any(row["id"] == args.action for row in animation_rows(package)): fail("unknown_action", args.action)
        if motion_import(".edit").imported_report(package, args.action)[0] is None: fail("not_imported", args.action)
        named(library.import_index(package.id, "motion"), args.action, title)
        if (kept / package.id).is_dir(): named(kept / package.id / "motion/imports.json", args.action, title)
    return dict(ok=True, character=package.id, version=package.version, id=args.action, title=title)


def remove(args):
    library = Library(args.library)
    package = find(library, args.character)
    result = dict(ok=True, character=package.id, version=package.version, id=args.action)
    with library.staging() as stages:
        index = library.import_index(package.id, "motion")
        imports = read_json(index) if index.exists() else None
        with recorded(library, package, args.action, False), publishing(library, package, stages, args.same_change) as (staged, stage):
            try: motion_import(".edit").edit_package(staged, stage, action=args.action)
            except PackageError as error:
                if str(error) in ("unknown_action", "not_imported", "outside_package"): fail(str(error), error)
                raise
            if imports is not None:
                imports["imports"] = [e for e in imports["imports"] if e["action"] != args.action]
                imports.get("titles", {}).pop(args.action, None)
                write_json(index, imports)
        # Only now: a publication that failed needs the files again.
        if imports is not None: reclaim(index.parent, imports)
    return result


def drop_chains(library, package, rewrote):
    """Drops the chain edits an earlier version kept in package's import records and, rewrote, wrote into its overlay."""
    with library.staging() as stages:
        # Undoing a change of hers would bring them back.
        undo = None if any(c["character"] == package.id for c in (library.last_change() or dict(changes=[]))["changes"]) else LAST
        if rewrote:
            stage, built_from = stages / "overlay", package.key_text
            motion_import(".edit").drop_chains(on_stage(package, stage), stage)
            library.publish_overlay(package.id, stage, built_from=built_from, undo=undo)
        elif undo is None: shutil.rmtree(library.undo_dir / str(library.snapshot()["revision"]), ignore_errors=True)
        records = library.read_imports(package.id, "motion")
        if records.pop("chain_edits", None) is not None: write_json(library.import_index(package.id, "motion"), records)


def list_motions(args):
    library = Library(args.library)
    package = find(library, args.character)
    reports = {}
    take = motion_import(".take")
    for path in sorted((package.root / "provenance").glob("*.json"), key=lambda p: p.name):
        report = take.read_report(path)
        if report.get("schema") == take.RESULT_SCHEMA:
            reports[report["action"]["id"]] = dict(clip=report["action"]["clip"], format=report["format"],
                                                   has_bgm=report["tracks"]["audio"] is not None, warnings=report["warnings"])
    created = {}
    for entry in library.read_imports(package.id, "motion")["imports"]:
        if entry["removed_at"] is None: created.setdefault(entry["action"], entry["created_at"])
    titles = library.motion_titles(package.id)
    motions = [dict(id=row["id"], clip=reports[row["id"]]["clip"], title=titles.get(row["id"], row["name"]), format=reports[row["id"]]["format"],
                    duration_s=row["duration"], has_bgm=reports[row["id"]]["has_bgm"], created_at=created.get(row["id"]),
                    warnings=reports[row["id"]]["warnings"]) for row in animation_rows(package) if row["id"] in reports]
    return dict(ok=True, character=package.id, version=package.version, motions=motions)


def tool_main(run):
    """Prints the result line of run; the exit code."""
    try:
        print(json.dumps(run(), ensure_ascii=False))
        return 0
    except Failure as error: reason, detail = error.reason, str(error)
    except Exception as error: reason, detail = unexpected(error)
    print(json.dumps(dict(ok=False, reason=reason, detail=detail), ensure_ascii=False), file=sys.stderr)
    return 2


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    def command(name, *paths, ids=("character",)):
        sub = commands.add_parser(name)
        for path in ("library", *paths): sub.add_argument("--" + path, type=Path, required=True)
        for key in ids: sub.add_argument("--" + key, required=True)
        return sub

    def same_change(sub): sub.add_argument("--same-change", action="store_true", help="undo takes it back together with the last change")

    sub = command("import", "source")
    sub.add_argument("--bgm", type=Path); sub.add_argument("--title")
    sub.add_argument("--take", type=int, default=0, help="which of the file's motions, from 0")
    sub.add_argument("--bgm-start", type=float)
    same_change(sub)
    command("list")
    same_change(command("remove", ids=("character", "action")))
    command("rename", ids=("character", "action", "title"))
    args = parser.parse_args()
    return tool_main(lambda: {"import": run, "list": list_motions, "rename": rename, "remove": remove}[args.command](args))


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
