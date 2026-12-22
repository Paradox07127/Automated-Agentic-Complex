"""Turn a user's own 3D model into a character: inspect tells what a file holds and which characters can lend it their motions and
light; build converts it into a package file and leaves the library alone; rebuild converts the source the library keeps of an
installed one again; clean deletes the directories earlier runs left. Companion's import runs it by script path and installs the
result with character_tool install --model.

On success stdout ends with one JSON result line, after build's and rebuild's progress lines; on failure the last stderr line is
{"ok": false, "reason", "detail"}. A reason is a code of protocol/errors, with what exactly is wrong after a colon where there are
several (unsupported_model:missing_bone).
"""
import argparse
from collections import namedtuple
from contextlib import contextmanager
import datetime
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import stat
import sys
import tempfile
import threading
import time
import zipfile
import zlib

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character_library import ID, SUFFIX, VERSION, Library, Package, PackageError, _plain_entry, merged_entries, own_model, package_failure, read_json, version_key, write_json
from character_tool import BAD_PACKAGE, MAX_PICTURE, WORK
from infra.platform import lock_file, long_path, machine_memory, own_memory, plain_path
from motion.zip_import import AUDIO, Failure, fail
from motion_tool import Progress, content_module

# Each stage's share of the progress bar, in order: roughly its share of a timed conversion.
STAGES = (("read", .15), ("textures", .25), ("motions", .4), ("package", .2))
SCHEMA = "endfield-model-import/v1"
SOURCE = "source.zip"
MODELS = (".pmx", ".vrm", ".glb", ".gltf", ".fbx")
SINGLE = {SUFFIX: "package", **dict.fromkeys(MODELS, "model"), ".vmd": "dance", **dict.fromkeys(AUDIO, "dance"), ".bvh": "motion", ".vrma": "motion"}
ARCHIVES = (".rar", ".7z", ".lzh", ".tar", ".gz")
# How long a command may take, in seconds, and how much memory it may hold, in bytes: this much or 3/4 of the machine's.
SECONDS = dict(inspect=300, build=1800, rebuild=1800)
MAX_MEMORY = 12 * 1024**3
# How much of the model's own text a report carries: characters of a name and of a longer text, items of a list.
NAME, TEXT, ITEMS = 200, 2000, 200
# The importer's codes about a picture; their detail names it.
TEXTURE = ("image", "image_format", "external_image", "images_too_large")
# What a reader raises for a file it cannot make sense of.
BAD_FILE = (ValueError, LookupError, TypeError, AttributeError, ArithmeticError)
# Names Windows keeps for devices, which no directory can have.
DEVICES = re.compile("con|prn|aux|nul|com[0-9]|lpt[0-9]")
# A persona card that says nothing.
CARD = dict(identity="", personality="", relationship="", knowledge=dict(knows="", does_not_know=""), tone_rules=[], catchphrases=[], do_dont=[], examples=[],
            post_history_instructions="")


def failure(error):
    """(reason, detail) of an error."""
    if isinstance(error, Failure): return error.reason, str(error)
    code, _, rest = str(error).partition(":")
    if isinstance(error, ValueError) and code in ("unsupported_model", "unsupported_base"):
        own, _, detail = rest.partition(":")
        return ("unsupported_texture", detail or own) if own in TEXTURE else (code + ":" + own, detail)
    if isinstance(error, PackageError): code, detail = package_failure(error); return code, detail or ""
    return "internal", "%s: %s" % (type(error).__name__, error)


def opened(path):
    """The model_import.source.Source of a file, a folder or a ZIP."""
    return content_module("model_import.formats").opened(path)


def load(files, member):
    """The Model of the file member of a Source."""
    try: return content_module("model_import.formats").taken(files, member)
    except BAD_FILE as error:
        if isinstance(error, ValueError) and str(error).startswith("unsupported_model:"): raise
        fail("unsupported_model:bad_file", "%s: %s" % (type(error).__name__, error))


Held = namedtuple("Held", "kind models member also bytes", defaults=([], None, [], 0))


def inventory(path):
    """{name: bytes} of the files in a folder or ZIP but for the hidden ones and links, as model_import.source reads them."""
    source = content_module("model_import.source"); found = {}
    if path.is_dir():
        for top, folders, names in os.walk(path):
            folders[:] = [name for name in folders if not source.hidden(name)]
            for file in (Path(top) / name for name in names if not source.hidden(name)):
                if file.is_file() and not source.linked(file): found[file.relative_to(path).as_posix()] = file.stat().st_size
                if len(found) > source.MAX_FILES: fail("unsupported_model:too_many_files", len(found))
        return found
    try:
        with zipfile.ZipFile(path) as archive: return {item.filename: item.file_size for item in archive.infolist() if not item.is_dir() and not source.hidden(item.filename)}
    except zipfile.BadZipFile as error: fail("unsupported_archive", error)


def contained(path, names):
    """The kinds of import whose tool finds its files among names, those of the folder or ZIP path; the first is what it is imported as."""
    suffixes, folder, mod = {PurePosixPath(name).suffix.lower() for name in names}, path.is_dir(), content_module("efmi_mod")
    # character_tool takes the packages right in a folder, outfit_tool a folder with a mod in it; neither opens a ZIP.
    package = folder and any("/" not in name and name.lower().endswith(SUFFIX) for name in names)
    outfit = folder and any(mod.loaded_ini(PurePosixPath(name).name) and not any(map(mod.excluded, PurePosixPath(name).parts)) for name in names)
    return [kind for kind, found in (("package", package), ("model", suffixes.intersection(MODELS)), ("dance", ".vmd" in suffixes), ("outfit", outfit)) if found]


def holds(path, member=None):
    """What path is imported as (kind, None for nothing known); for a model the model files in it, the one to import, which is member or else the
    first that has a body, what that can be imported as besides, and the bytes of all files."""
    suffix = path.suffix.lower()
    if suffix in ARCHIVES: fail("unsupported_archive", path.name)
    if path.is_dir() or suffix == ".zip":
        names = inventory(path); kinds = contained(path, names)
        kind = kinds[0] if kinds else None; also = [kind for kind in kinds[1:] if kind == "dance"]; single = False
    else: kind, also, single = SINGLE.get(suffix), [], True
    if kind != "model": return Held(kind)
    files = opened(path)
    if member is not None and member not in files.models: fail("unsupported_model:member", member)
    motion = False
    for name in files.models if member is None else [member]:
        body, moves = carries(files, name); motion |= moves
        # motion_tool reads such a file alone, not in a folder or ZIP.
        if body or member is not None: return Held(kind, files.models, name, also + ["motion"] * (moves and single), sum(names.values()) if path.is_dir() else path.stat().st_size)
        # A Source counts what it read against one import's limit.
        files.sizes.clear()
    if motion and single: return Held("motion")
    fail("unsupported_model:" + ("motion" if motion else "no_mesh"), path.name)


def carries(files, member):
    """(whether a model file has a body, whether it has a motion)."""
    suffix = PurePosixPath(member).suffix.lower()
    if suffix not in (".glb", ".gltf", ".fbx"): return True, False
    try: doc = (content_module("model_import.fbx").document(files.file(member)) if suffix == ".fbx" else content_module("model_import.glb").document(files, member))["json"]
    except ValueError as error: code = failure(error)[0]; return code not in ("unsupported_model:motion", "unsupported_model:no_mesh"), code == "unsupported_model:motion"
    moves = bool(doc.get("animations")); return bool(doc.get("skins") or doc.get("meshes") and not moves), moves


def about(files, member):
    """(vrm1 or vrm0, the Info) of a VRM file whose bones, meshes and textures need not read."""
    vrm = content_module("model_import.vrm"); source = content_module("model_import.glb").document(files, member); doc = source["json"]; found = doc.get("extensions", {}); modern = "VRMC_vrm" in found
    bare = dict(source, json=dict({key: doc[key] for key in ("images", "textures", "bufferViews") if key in doc}, nodes=[], extensions={}))
    meta = found["VRMC_vrm" if modern else "VRM"].get("meta", {})
    read = vrm.modern if modern else vrm.legacy
    return "vrm1" if modern else "vrm0", read(bare, dict(meta=meta, humanoid=dict(humanBones={}))).info


def kinds(model):
    """The kinds of piece (model_import.kit) model has."""
    parts = content_module("model_import.parts")
    return {parts.KINDS[kind] for decision in parts.decide(model) for kind in set(decision.kinds.tolist())}


def lent(package):
    """(why package cannot be a base, else None; the kinds of piece it has shaders for; its number of motions)."""
    if own_model(package.document): return "imported", set(), 0
    if not package.render_enabled: return "no_body", set(), 0
    source, manifest = (read_json(package.resolve(package.native_entry[key])) for key in ("source", "actor_archive"))
    with merged_entries(package, {row["file"] for row in manifest["clips"]}) as entries:
        # The storage forms model_import.build.move_clips refuses.
        old = any("base" in document or document.get("curves") for document in (json.loads(bytes(data)) for data in entries.values())); count = len(entries)
    return "clip" if old else None, set(content_module("model_import.kit").borrowed(source)), count


def bases(library, wanted, current):
    """(a row for each installed character as the base of a model with the kinds of piece wanted, the id of the one to start with: current, else the
    usable one with the most motions, else None)."""
    snapshot = library.snapshot(); rows, motions = [], {}
    for entry in snapshot["characters"]:
        name, lacks = entry["id"], []
        try:
            package = Package(library.root / entry["package"]); name = package.name
            reason, lends, motions[entry["id"]] = lent(package)
            lacks = sorted(wanted - lends) if reason is None else []
        except BAD_PACKAGE: reason = "damaged"
        rows.append(dict(id=entry["id"], name=name, usable=reason is None and not lacks, reason=reason or ("no_material" if lacks else None), lacks=lacks))
    usable = [row["id"] for row in rows if row["usable"]]; current = current or snapshot.get("default_character")
    return rows, current if current in usable else max(usable, key=motions.get, default=None)


# What the run made and a failed one deletes; ENDING is taken by the thread that says how the run ends.
MADE, ENDING = [], threading.Lock()


@contextmanager
def working(scratch):
    """A new directory in scratch, which also takes every temporary file of the block. It stays when the block succeeds, for the
    shell to read, and goes when it fails; clean leaves it alone while the block runs."""
    scratch = Path(long_path(scratch.resolve())); scratch.mkdir(parents=True, exist_ok=True)
    folder, before = Path(tempfile.mkdtemp(prefix=WORK, dir=scratch)), tempfile.tempdir; MADE.append(folder)
    try:
        with (folder / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock, blocking=False); tempfile.tempdir = str(folder)
            yield folder
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    finally: tempfile.tempdir = before


def told(reason, detail):
    """Print the failure line; the shell reads only the end of stderr."""
    print(json.dumps(dict(ok=False, reason=reason, detail=str(detail)[:TEXT]), ensure_ascii=False), file=sys.stderr, flush=True)


def watch(seconds, done):
    """Until the event done, end this process as a failed run once it takes longer than seconds or holds too much memory. It may be in a native call,
    which no exception interrupts."""
    end, most = time.monotonic() + seconds, min(MAX_MEMORY, machine_memory() * 3 // 4)
    while not done.wait(1):
        if time.monotonic() > end: why = "timeout", "%d s" % seconds
        elif own_memory() > most: why = "too_large", "memory"
        else: continue
        with ENDING:
            if done.is_set(): return
            # The command still runs and may write a file meanwhile.
            for _ in range(5):
                for folder in MADE: shutil.rmtree(folder, ignore_errors=True)
            told("unsupported_model:" + why[0], why[1])
            os._exit(2)


def short(value, length=NAME):
    """The model's own text as a report carries it."""
    return value[:length] if isinstance(value, str) else value


def listed(values):
    """The list of the model's own texts as a report carries it, each once."""
    return list(dict.fromkeys(map(short, values)))[:ITEMS]


def run_inspect(args):
    with working(args.scratch) as folder: out = inspected(args, folder)
    if out.get("info", {}).get("thumbnail") is None: shutil.rmtree(folder, ignore_errors=True)
    return out


def inspected(args, folder):
    path = args.source
    try: held = holds(path, args.member)
    except (Failure, ValueError) as error: return dict(kind=None, error=dict(zip(("code", "detail"), failure(error))))
    if held.kind is None: return dict(kind=None, error=dict(code="unsupported_model:unknown_file", detail=path.name))
    if held.kind != "model": return dict(kind=held.kind)
    member = held.member
    out = dict(kind=held.kind, **(dict(also=held.also) if held.also else {}), format=PurePosixPath(member).suffix.lower()[1:],
               members=sorted({member, *held.models[:ITEMS - 1]}), member=member,
               info=dict(name=None, author=None, version=None, comment=None, license={}, may_change=None, thumbnail=None),
               body=dict(bones=False, missing=[], expressions=0, eyes=False, swings=False), left_out=[], missing_textures=[], triangles=0, bytes=held.bytes)
    model, info, wanted, files = None, None, set(), opened(path)
    if out["format"] == "vrm":
        try: out["format"], info = about(files, member)
        except BAD_FILE: pass  # load names what is wrong
    try:
        model = load(files, member); info = model.info
        content_module("model_import.chains").grow(model)
        wanted = kinds(model)
    except (Failure, ValueError) as error:
        code, detail = failure(error); out["error"] = dict(code=code, detail=detail[:TEXT])
        if code == "unsupported_model:missing_bone": out["body"]["missing"] = detail.split(",")
    if model is not None:
        gaze = content_module("model_import.model").GAZE
        out["body"].update(bones=True, expressions=sum(bool(e.binds) and name not in gaze for name, e in model.expressions.items()),
                           eyes=any(float(mesh.gaze.max(initial=0)) > 0 for mesh in model.meshes), swings=bool(model.springs))
        # A reader records a texture it did not find as missing_texture:<name>.
        lost = [code for code in model.left_out if code.startswith("missing_texture:")]
        out.update(left_out=listed(code for code in model.left_out if not code.startswith("missing_texture:")), missing_textures=listed(code.partition(":")[2] for code in lost),
                   triangles=sum(len(mesh.triangles) for mesh in model.meshes))
    if info is not None:
        out["info"].update({key: short(getattr(info, key)) for key in ("name", "author", "version", "may_change")}, comment=short(info.comment, TEXT), license={key: short(value, TEXT) for key, value in info.license.items()})
        if info.thumbnail is not None and len(info.thumbnail) <= MAX_PICTURE:
            picture = folder / ("thumbnail.png" if info.thumbnail.startswith(b"\x89PNG") else "thumbnail.jpg"); picture.write_bytes(info.thumbnail)
            out["info"]["thumbnail"] = plain_path(picture)
    out["bases"], out["base"] = bases(Library(args.library), wanted, args.character)
    return out


def new_id(library, name):
    """An id for a character called name that no installed character, alias or directory of the library has."""
    stem = re.sub("[^a-z0-9]+", "", name.lower())[:32]
    if not re.search("[a-z]", stem) or DEVICES.fullmatch(stem): stem = "model_%08x" % zlib.crc32(name.encode())
    used, n, found = taken(library), 1, stem
    while found in used: n += 1; found = stem + str(n)
    return found


def taken(library):
    """Every id a new character cannot have: those of the catalog with their aliases, and those whose imports the library still keeps."""
    snapshot = library.snapshot(); installed, _ = library._survivors(snapshot, None)
    return {name for package in installed for name in (package.id, *package.aliases)} | {row["id"] for row in snapshot["unread"] if isinstance(row, dict) and isinstance(row.get("id"), str)} | \
        {path.name for top in ("packages", "user") if (library.root / top).is_dir() for path in (library.root / top).iterdir()}


def convert(library, args, folder, source, member, name, base, character, version, replaces=None):
    """Write the package of the model file member of source to args.out, and in the run's directory folder a copy of what it was made from with the
    index install keeps with it; replaces: the installed package file (its catalog name) this one is made to replace."""
    progress = Progress().span(STAGES); progress("read", 0)
    if args.out.exists(): fail("output_already_exists", args.out)
    installed = library.package(base)
    if installed is None: fail("missing_base", base)
    # The base's own package file: the user's imports on it stay with it.
    package = Package(installed.path); reason, lends, _ = lent(package)
    if reason is not None: fail("unsupported_base:" + reason, base)
    keep = folder / "model"; keep.mkdir()
    files = opened(source); model = load(files, member)
    # build.write grows them too, which changes nothing in a model that has them.
    content_module("model_import.chains").grow(model); lacks = kinds(model) - lends
    if lacks: fail("unsupported_base:no_material", ",".join(sorted(lacks)))
    # Every file the model took; its names may be none a directory of this system can hold.
    with zipfile.ZipFile(keep / SOURCE, "w") as archive:
        for used in files.used: archive.writestr(used, files.file(used))
    part = folder / ("package" + SUFFIX)
    report = content_module("model_import.build").write(package, model, character, name, CARD, part, version=version, tell=lambda stage: progress(stage, 0))
    Package(part)
    write_json(keep / "imports.json", dict(schema=SCHEMA, name=name, member=member, base=dict(id=package.id, version=package.version),
                                           author=model.info.author, license=model.info.license, may_change=model.info.may_change, version=version, replaces=replaces,
                                           created_at=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    # Another run may have written it since.
    try: args.out.open("xb").close()
    except FileExistsError: fail("output_already_exists", args.out)
    try: os.replace(part, args.out)
    except BaseException:
        args.out.unlink(missing_ok=True)
        raise
    progress("package", 1)
    return dict(ok=True, character=character, name=name, version=version, base=package.id, package=str(args.out), model=plain_path(keep), bytes=args.out.stat().st_size,
                left_out=listed(report["left_out"]))


def run_build(args):
    library = Library(args.library); name = args.name.strip()
    if not name: fail("missing_display_name", "--name is empty")
    if args.id is not None and (not ID.fullmatch(args.id) or args.id in taken(library)): fail("invalid_character_id", args.id)
    if not VERSION.fullmatch(args.version): fail("invalid_character_version", args.version)
    with working(args.scratch) as folder:
        held = holds(args.source, args.member)
        if held.kind != "model": fail("unsupported_model:member", args.member or args.source.name)
        return convert(library, args, folder, args.source, held.member, name, args.base, args.id or new_id(library, name), args.version)


def run_rebuild(args):
    library = Library(args.library); package = library.package(args.character)
    if package is None: fail("unknown_character", args.character)
    index = library.import_index(package.id, "model"); installed = package.path.relative_to(library.root).as_posix()
    kept = read_json(index) if _plain_entry(library.imports_dir(package.id), stat.S_ISDIR) and index.exists() else {}
    if kept.get("package") != installed: fail("unsupported_model:no_source", package.id)
    major, minor, patch = version_key(package.version)
    with working(args.scratch) as folder:
        return convert(library, args, folder, index.parent / SOURCE, kept["member"], kept["name"], args.base or kept["base"]["id"],
                       package.id, "%d.%d.%d" % (major, minor, patch + 1), installed)


def run_clean(args):
    """Delete the directories the import tools left in the scratch directory, but for one a run still works in."""
    removed = 0
    for folder in args.scratch.glob(WORK + "*"):
        if not _plain_entry(folder, stat.S_ISDIR): continue
        try:
            with (folder / ".lock").open("a", encoding="utf-8") as lock: lock_file(lock, blocking=False)
        except BlockingIOError: continue
        shutil.rmtree(long_path(folder.resolve()), ignore_errors=True); removed += not folder.exists()
    return dict(ok=True, removed=removed)


def terminated(signum, frame): raise SystemExit(143)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("inspect", "build", "rebuild", "clean"):
        sub = commands.add_parser(command)
        if command in ("inspect", "build"): sub.add_argument("source", type=Path); sub.add_argument("--member", help="the model file in source, where it holds several")
        if command == "rebuild": sub.add_argument("character")
        if command != "clean": sub.add_argument("--library", type=Path, required=True)
        sub.add_argument("--scratch", type=Path, required=True)
        if command == "inspect": sub.add_argument("--character", help="the current character, the base to start with; else the library's default")
        if command in ("build", "rebuild"):
            sub.add_argument("--base", required=command == "build", help="the installed character whose shaders, light and motions it takes")
            sub.add_argument("--out", type=Path, required=True, help="the new package file, on the volume of --scratch")
        if command == "build": sub.add_argument("--name", required=True); sub.add_argument("--id"); sub.add_argument("--version", default="1.0.0")
    args = parser.parse_args(argv)
    signal.signal(signal.SIGTERM, terminated); done, failed = threading.Event(), None
    if args.command in SECONDS: threading.Thread(target=watch, args=(SECONDS[args.command], done), daemon=True).start()
    try: result = dict(inspect=run_inspect, build=run_build, rebuild=run_rebuild, clean=run_clean)[args.command](args)
    except Exception as error: failed = failure(error)
    finally:
        with ENDING: done.set()
    if failed is not None: told(*failed); return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
