"""Turn a user's own 3D model into a character: inspect tells what a file holds and which characters can lend it
their motions and light; build converts it into a package file and leaves the library alone;
rebuild converts the source the library keeps of an installed one again. The shell runs it by script path, installs the result with character_tool
install --model, and deletes --scratch after the run, however it ended.

On success stdout ends with one JSON result line, after build's and rebuild's progress lines; on failure the last stderr
line is {"ok": false, "reason", "detail"}, reason a code of protocol/errors, with what exactly is wrong after a colon
where there are several (unsupported_model:missing_bone).
"""
import argparse
from collections import namedtuple
from contextlib import contextmanager, suppress
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tempfile
import threading
import time
import traceback
import zipfile
import zlib

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character_library import MOVE_S, OTHER_VERSION, SUFFIX, Library, Package, PackageError, _plain_entry, not_worn, open_zip, own_model, package_failure, read_json, version_key, write_json
from character_tool import BAD_PACKAGE, MAX_PICTURE
from fsutil import replace
from infra.platform import long_path, machine_memory, own_memory, plain_path
from motion.zip_import import AUDIO, Failure, fail
from motion_tool import Progress, content_module, motion_import, now, unexpected

STAGES = (("read", .15), ("textures", .25), ("motions", .4), ("package", .2))
SCHEMA = "endfield-model-import/v1"
SOURCE = "source.zip"
MODELS = (".pmx", ".vrm", ".glb", ".gltf", ".fbx")
SINGLE = {SUFFIX: "package", **dict.fromkeys(MODELS, "model"), ".vmd": "dance", **dict.fromkeys(AUDIO, "dance"), ".bvh": "motion", ".vrma": "motion"}
ARCHIVES = (".rar", ".7z", ".lzh", ".tar", ".gz")
SECONDS = dict(inspect=300, build=1800, rebuild=1800)
MAX_MEMORY = 12 * 1024**3  # bytes; at most 3/4 of the machine's
# The model's own text in a report: characters of a name and of a longer text, items of a list.
NAME, TEXT, ITEMS = 200, 2000, 200
TEXTURE = ("image", "image_format", "external_image", "images_too_large")
BAD_FILE = (ValueError, LookupError, TypeError, AttributeError, ArithmeticError)
DEVICES = re.compile("con|prn|aux|nul|com[0-9]|lpt[0-9]")
CARD = dict(identity="", personality="", relationship="", knowledge=dict(knows="", does_not_know=""), tone_rules=[], catchphrases=[], do_dont=[], examples=[],
            post_history_instructions="")
COPIES = ("persona", "voice")  # what a new character can take of its base beside the body's


def failure(error):
    if isinstance(error, Failure): return error.reason, str(error)
    code, _, rest = str(error).partition(":")
    if isinstance(error, ValueError) and code in ("unsupported_model", "unsupported_base"):
        own, _, detail = rest.partition(":")
        return ("unsupported_texture", detail or own) if own in TEXTURE else (code + ":" + own, detail)
    if isinstance(error, PackageError): code, detail = package_failure(error); return code, detail or ""
    return unexpected(error)


def opened(path):
    return content_module("model_import.formats").opened(path)


def load(files, member):
    try: return content_module("model_import.formats").taken(files, member)
    except BAD_FILE as error:
        if isinstance(error, ValueError) and str(error).startswith("unsupported_model:"): raise
        fail("unsupported_model:bad_file", "%s: %s" % (type(error).__name__, error))


Held = namedtuple("Held", "kind models member also bytes", defaults=([], None, [], 0))


def inventory(path):
    source = content_module("model_import.source"); found = {}
    if path.is_dir():
        for top, folders, names in os.walk(path):
            folders[:] = [name for name in folders if not source.hidden(name)]
            for file in (Path(top) / name for name in names if not source.hidden(name)):
                if file.is_file() and not source.linked(file): found[file.relative_to(path).as_posix()] = file.stat().st_size
                if len(found) > source.MAX_FILES: fail("unsupported_model:too_many_files", len(found))
        return found
    try:
        with open_zip(path) as archive: items = [item for item in archive.infolist() if not item.is_dir()]
    except zipfile.BadZipFile as error: fail("unsupported_model:archive", error)
    for item in items:
        name = item.filename
        # Without the UTF-8 flag zipfile reads cp437, where the second byte of some Chinese and Japanese letters is a backslash.
        for encoding in source.ENCODINGS if not item.flag_bits & 0x800 else ():
            with suppress(UnicodeError):
                name = item.orig_filename.split("\0")[0].encode("cp437").decode(encoding).replace("\\", "/")
                if not source.hidden(name): break
        if not source.hidden(name): found[name] = item.file_size
    return found


def contained(path, names):
    suffixes, folder, mod = {PurePosixPath(name).suffix.lower() for name in names}, path.is_dir(), content_module("efmi_mod")
    package = folder and any("/" not in name and name.lower().endswith(SUFFIX) for name in names)
    outfit = any(mod.loaded_ini(PurePosixPath(name).name) and not any(map(mod.excluded, PurePosixPath(name).parts)) for name in names)
    return [kind for kind, found in (("package", package), ("model", suffixes.intersection(MODELS)), ("dance", ".vmd" in suffixes), ("outfit", outfit)) if found]


def holds(path, member=None):
    """What path is imported as (kind, None for nothing known); for a model also the model files in it, the one to
    import (member, or else the first with a body), what else that can be imported as, and the bytes of all files."""
    suffix = path.suffix.lower()
    if suffix in ARCHIVES and not path.is_dir(): fail("unsupported_archive", path.name)
    if path.is_dir() or suffix == ".zip":
        names = inventory(path); kinds = contained(path, names)
        kind = kinds[0] if kinds else None; also = [other for other in kinds[1:] if kind != "package" and other != "model"]; single = False
    else: kind, also, single = SINGLE.get(suffix), [], True
    if kind != "model": return Held(kind, also=also)
    files = opened(path)
    if member is not None and member not in files.models: fail("unsupported_model:member", member)
    motion = False
    for name in files.models if member is None else [member]:
        body, moves = carries(files, name); motion |= moves
        if body or member is not None: return Held(kind, files.models, name, also + ["motion"] * (moves and single), sum(names.values()) if path.is_dir() else path.stat().st_size)
        files.sizes.clear()
    if motion and single: return Held("motion")
    if also: return Held(also[0], also=also[1:])
    fail("unsupported_model:" + ("motion" if motion else "no_mesh"), path.name)


def carries(files, member):
    suffix = PurePosixPath(member).suffix.lower()
    if suffix not in (".glb", ".gltf", ".fbx"): return True, False
    try: doc = (content_module("model_import.fbx").document(files.file(member)) if suffix == ".fbx" else content_module("model_import.glb").document(files, member))["json"]
    except ValueError as error: code = failure(error)[0]; return code not in ("unsupported_model:motion", "unsupported_model:no_mesh"), code == "unsupported_model:motion"
    moves, drawn = bool(doc.get("animations")), [node for node in doc.get("nodes", []) if "mesh" in node]
    return any(not moves or "skin" in node for node in drawn), moves


def about(files, member):
    vrm = content_module("model_import.vrm"); source = content_module("model_import.glb").document(files, member); doc = source["json"]; found = doc.get("extensions", {}); modern = "VRMC_vrm" in found
    bare = dict(source, json=dict({key: doc[key] for key in ("images", "textures", "bufferViews") if key in doc}, nodes=[], extensions={}))
    meta = found["VRMC_vrm" if modern else "VRM"].get("meta", {})
    read = vrm.modern if modern else vrm.legacy
    return "vrm1" if modern else "vrm0", read(bare, dict(meta=meta, humanoid=dict(humanBones={}))).info


def pieces(model):
    """(what each piece of model was taken for, the kinds of piece it has)."""
    parts = content_module("model_import.parts"); decisions = parts.decide(model)
    return decisions, {parts.KINDS[kind] for decision in decisions for kind in set(decision.kinds.tolist())}


def lent(package, model=None, decisions=()):
    """(why package cannot be a base, else None; the kinds of piece it has shaders for; its number of motions; whether it has
    materials for model's pieces)."""
    if own_model(package.document): return "imported", set(), 0, False
    if not package.render_enabled: return "no_body", set(), 0, False
    source, manifest = (read_json(package.resolve(package.native_entry[key])) for key in ("source", "actor_archive"))
    kit, materials = content_module("model_import.kit"), False
    with suppress(*BAD_PACKAGE): materials = model is not None and kit.lends(source, model, decisions, lambda r: package.resolve(r).read_bytes())
    return None, set(kit.borrowed(source)), len(manifest["clips"]), materials


def bases(library, wanted, current, model=None, decisions=()):
    snapshot = library.snapshot(); rows, motions = [], {}
    for entry in snapshot["characters"]:
        if "worn_by" in entry: continue
        name, lacks, voice, materials = entry["id"], [], False, False
        try:
            package = Package(library.root / entry["package"]); name, voice = package.name, package.voice_enabled
            reason, lends, motions[entry["id"]], materials = lent(package, model, decisions)
            lacks = sorted(wanted - lends) if reason is None else []
        except BAD_PACKAGE as error: reason = "outdated" if str(error) == OTHER_VERSION else "damaged"
        rows.append(dict(id=entry["id"], name=name, usable=reason is None and not lacks, reason=reason or ("no_material" if lacks else None), lacks=lacks, voice=voice, materials=materials))
    usable = [row["id"] for row in rows if row["usable"]]; current = current or snapshot.get("default_character")
    return rows, current if current in usable else max(usable, key=motions.get, default=None)


ENDING = threading.Lock()


@contextmanager
def working(scratch):
    scratch = Path(long_path(scratch.resolve())); scratch.mkdir(parents=True, exist_ok=True)
    folder, before = Path(tempfile.mkdtemp(dir=scratch)), tempfile.tempdir; tempfile.tempdir = str(folder)
    try: yield folder
    finally: tempfile.tempdir = before


def told(reason, detail):
    """Print the failure line; the shell reads only the end of stderr."""
    print(json.dumps(dict(ok=False, reason=reason, detail=str(detail)[:TEXT]), ensure_ascii=False), file=sys.stderr, flush=True)


def watch(seconds, done):
    """Until the event done, end this process as a failed run once it takes longer than seconds or holds too much
    memory: it may be in a native call, which no exception interrupts."""
    end, most = time.monotonic() + seconds, min(MAX_MEMORY, machine_memory() * 3 // 4)
    while not done.wait(1):
        if time.monotonic() > end: why = "timeout", "%d s" % seconds
        elif own_memory() > most: why = "too_large", "memory"
        else: continue
        with ENDING:
            if done.is_set(): return
            told("unsupported_model:" + why[0], why[1])
            os._exit(2)


def short(value, length=NAME):
    return value[:length] if isinstance(value, str) else value


def listed(values):
    return list(dict.fromkeys(map(short, values)))[:ITEMS]


def run_inspect(args):
    with working(args.scratch) as folder: return inspected(args, folder)


def takes(path):
    """The motions of a file, unless the first is its only one."""
    try: found = motion_import(".pipeline").probe_file(path)["takes"]
    except (*BAD_FILE, OSError): return {}  # its import says why
    return dict(takes=[dict(index=take["index"], name=short(str(take["name"])), duration_s=take["duration_s"]) for take in found]) if len(found) > 1 or found[0]["index"] else {}


def inspected(args, folder):
    path = args.source
    try: held = holds(path, args.member)
    except (Failure, ValueError) as error: return dict(kind=None, error=dict(zip(("code", "detail"), failure(error))))
    if held.kind is None: return dict(kind=None, error=dict(code="unsupported_model:unknown_file", detail=path.name))
    several = takes(path) if "motion" in (held.kind, *held.also) else {}
    if held.kind != "model": return dict(kind=held.kind, also=held.also, **several)
    member = held.member
    out = dict(kind=held.kind, **(dict(also=held.also) if held.also else {}), **several, format=PurePosixPath(member).suffix.lower()[1:],
               members=sorted({member, *held.models[:ITEMS - (member not in held.models[:ITEMS])]}), member=member,
               info=dict(name=None, author=None, version=None, comment=None, license={}, may_change=None, thumbnail=None),
               body=dict(bones=False, missing=[], expressions=0, eyes=False, swings=False, physics=False, garments=False), left_out=[], missing_textures=[], triangles=0, bytes=held.bytes)
    model, info, wanted, decisions, files = None, None, set(), (), opened(path)
    if out["format"] == "vrm":
        try: out["format"], info = about(files, member)
        except BAD_FILE: pass
    try:
        model = load(files, member); info = model.info; physics, model.rigid = model.rigid is not None, None
        content_module("model_import.chains").grow(model)
        decisions, wanted = pieces(model)
    except (Failure, ValueError) as error:
        code, detail = failure(error); out["error"] = dict(code=code, detail=detail[:TEXT])
        if code == "unsupported_model:missing_bone": out["body"]["missing"] = detail.split(",")
    if model is not None:
        gaze = content_module("model_import.model").GAZE
        out["body"].update(bones=True, expressions=sum(bool(e.binds) and name not in gaze for name, e in model.expressions.items()),
                           eyes=any(float(mesh.gaze.max(initial=0)) > 0 for mesh in model.meshes), swings=bool(model.springs), physics=physics,
                           garments={"cloth", "skin"} <= wanted)  # without both nothing tells what would be bare
        # A reader records a texture it did not find as missing_texture:<name>.
        lost = [code for code in model.left_out if code.startswith("missing_texture:")]
        out.update(left_out=listed(code for code in model.left_out if not code.startswith("missing_texture:")), missing_textures=listed(code.partition(":")[2] for code in lost),
                   triangles=sum(len(mesh.triangles) for mesh in model.meshes))
    if info is not None:
        out["info"].update({key: short(getattr(info, key)) for key in ("name", "author", "version", "may_change")}, comment=short(info.comment, TEXT), license={key: short(value, TEXT) for key, value in info.license.items()})
        if info.thumbnail is not None and len(info.thumbnail) <= MAX_PICTURE:
            picture = folder / ("thumbnail.png" if info.thumbnail.startswith(b"\x89PNG") else "thumbnail.jpg"); picture.write_bytes(info.thumbnail)
            out["info"]["thumbnail"] = plain_path(picture)
    out["bases"], out["base"] = bases(Library(args.library), wanted, args.character, model, decisions)
    return out


def new_id(library, name):
    stem = re.sub("[^a-z0-9]+", "", name.lower())[:32]
    if not re.search("[a-z]", stem) or DEVICES.fullmatch(stem): stem = "model_%08x" % zlib.crc32(name.encode())
    used, n, found = taken(library), 1, stem
    while found in used or DEVICES.fullmatch(found): n += 1; found = stem + str(n)
    return found


def taken(library):
    snapshot, looks = library.snapshot(), set()
    # A look is chosen by its id among the outfits of the character who wears it.
    for entry in not_worn(snapshot["characters"]):
        with suppress(*BAD_PACKAGE):
            package = library.load_entry(entry)
            if package.render_enabled: looks.update(row["id"] for row in read_json(package.resolve(package.native_entry["presentation"]))["appearances"])
    return looks | {row["id"] for row in snapshot["characters"]} | {row["id"] for row in snapshot["unread"] if isinstance(row, dict) and isinstance(row.get("id"), str)} | \
        {path.name for top in ("packages", "user") if (library.root / top).is_dir() for path in (library.root / top).iterdir()}


def named(card, name):
    """The persona card with name in every language."""
    return dict(card, name=name, **({"i18n": {code: {key: value for key, value in said.items() if key != "name"} for code, said in card["i18n"].items()}} if "i18n" in card else {}))


def convert(library, args, folder, source, member, name, base, character, version, worn, copies, materials, physics, garments, replaces=None):
    """Convert the model member of source, with the body of the installed character base, or None for one of its own.
    garments: the user confirmed that it is of an adult, whose clothes can be pulled off."""
    progress = Progress().span(STAGES); progress("read", 0)
    if args.out.exists(): fail("output_already_exists", args.out)
    if base is None:
        if worn or copies or materials: fail("missing_base", "--base")
        package = None
    else:
        installed = library.package(base)
        if installed is None: fail("missing_base", base)
        package = Package(installed.path); reason, lends, *_ = lent(package)
        if reason is not None: fail("unsupported_base:" + reason, base)
    keep = folder / "model"; keep.mkdir()
    files = opened(source); model = load(files, member)
    if not physics: model.rigid = None
    if package is not None:
        content_module("model_import.chains").grow(model); lacks = pieces(model)[1] - lends
        if lacks: fail("unsupported_base:no_material", ",".join(sorted(lacks)))
    # Every file the model took; its names may be none a directory of this system can hold.
    with zipfile.ZipFile(keep / SOURCE, "w") as archive:
        for used in files.used: archive.writestr(used, files.file(used))
    had = ()
    if replaces is not None:
        with suppress(*BAD_PACKAGE), zipfile.ZipFile(library.root / replaces) as old: had = json.loads(old.read("interaction/mod-settings.json"))["appearances"]["default"]["settings"]
    part = folder / ("package" + SUFFIX)
    tell = lambda stage, part=0: progress(stage, part)  # noqa: E731
    if package is None: report = content_module("model_import.own_build").write(model, character, name, named(CARD, name), part, version=version, had=had, garments=garments, tell=tell)
    else:
        card, lore = (package.card(), read_json(package.resolve(package.lore_ref))) if "persona" in copies else (CARD, None)
        report = content_module("model_import.build").write(package, model, character, name, named(card, name), part, version=version, had=had, lore=lore,
                                                            voice=package.components.get("voice") if "voice" in copies else None, worn=worn, materials=materials, garments=garments, tell=tell)
    Package(part)
    write_json(keep / "imports.json", dict(schema=SCHEMA, name=name, member=member, **(dict(base=dict(id=package.id, version=package.version)) if package else {}),
                                           author=model.info.author, license=model.info.license, may_change=model.info.may_change, version=version, replaces=replaces, worn=worn, copies=copies, materials=materials, physics=physics, garments=garments,
                                           created_at=now()))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    # Another run may have written it since.
    try: args.out.open("xb").close()
    except FileExistsError: fail("output_already_exists", args.out)
    try: replace(part, args.out, MOVE_S)
    except BaseException:
        args.out.unlink(missing_ok=True)
        raise
    progress("package", 1)
    return dict(ok=True, character=character, name=name, version=version, base=package.id if package else None, package=str(args.out), model=plain_path(keep), bytes=args.out.stat().st_size,
                left_out=listed(report["left_out"]))


def run_build(args):
    library = Library(args.library); name = args.name.strip()
    if not name: fail("missing_display_name", "--name is empty")
    with working(args.scratch) as folder:
        held = holds(args.source, args.member)
        if held.kind != "model": fail("unsupported_model:member", args.member or args.source.name)
        return convert(library, args, folder, args.source, held.member, name, args.base or None, new_id(library, name), "1.0.0", args.worn, args.copy, args.materials, args.physics, args.garments)


def run_rebuild(args):
    library = Library(args.library); installed = next((row for row in library.snapshot()["characters"] if row["id"] == args.character), None)
    if installed is None: fail("unknown_character", args.character)
    index = library.import_index(args.character, "model")
    kept = read_json(index) if _plain_entry(library.imports_dir(args.character), stat.S_ISDIR) and index.exists() else {}
    if kept.get("package") != installed["package"]: fail("unsupported_model:no_source", args.character)
    major, minor, patch = version_key(installed["version"]); base = kept.get("base", {}).get("id") if args.base is None else args.base or None
    with working(args.scratch) as folder:
        return convert(library, args, folder, index.parent / SOURCE, kept["member"], kept["name"], base,
                       args.character, "%d.%d.%d" % (major, minor, patch + 1), kept.get("worn", False), kept.get("copies", []) if base else [], base is not None and kept.get("materials", False), kept.get("physics", False) if args.physics is None else args.physics,
                       kept.get("garments", False) if args.garments is None else args.garments, installed["package"])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("inspect", "build", "rebuild"):
        sub = commands.add_parser(command)
        if command in ("inspect", "build"): sub.add_argument("source", type=Path); sub.add_argument("--member", help="the model file in source, where it holds several")
        if command == "rebuild": sub.add_argument("character")
        sub.add_argument("--library", type=Path, required=True)
        sub.add_argument("--scratch", type=Path, required=True)
        if command == "inspect": sub.add_argument("--character", help="the current character, the base to start with; else the library's default")
        if command in ("build", "rebuild"):
            sub.add_argument("--base", help="the installed character whose shaders, light and motions it takes, empty for none; without it a build takes none's, and a rebuild does as before")
            sub.add_argument("--out", type=Path, required=True, help="the new package file, on the volume of --scratch")
            sub.add_argument("--physics", action=argparse.BooleanOptionalAction, default=False if command == "build" else None,
                             help="hair, cloth and body swing by the file's own rigid bodies and joints; a rebuild without either stays as it was")
            sub.add_argument("--garments", action=argparse.BooleanOptionalAction, default=False if command == "build" else None,
                             help="the clothes can be pulled off, and the user confirms that the character is an adult; a rebuild without either stays as it was")
        if command == "build":
            sub.add_argument("--name", required=True)
            sub.add_argument("--worn", action="store_true", help="a look of the base, not a character of its own")
            sub.add_argument("--copy", action="append", default=[], choices=COPIES, help="take the base's persona and lore, or its voice, too")
            sub.add_argument("--materials", action="store_true", help="draw what is painted with the base's textures with the base's materials")
    args = parser.parse_args(argv)
    done, failed = threading.Event(), None
    threading.Thread(target=watch, args=(SECONDS[args.command], done), daemon=True).start()
    try: result = dict(inspect=run_inspect, build=run_build, rebuild=run_rebuild)[args.command](args)
    except Exception as error:
        failed = failure(error)
        if failed[0] == "internal": traceback.print_exc()  # the shell records its place
    finally:
        with ENDING: done.set()
    if failed is not None: told(*failed); return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
