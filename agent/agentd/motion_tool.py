"""Import, list, rename and remove one character's motions and keep the shared MMD
library; the shell runs it by script path. Each edit but a new name publishes the character rebuilt with it.

On success stdout ends with one JSON result line; import, mmd-media and mmd-sync first emit progress lines. On failure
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
import signal
import stat
import struct
import sys

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character_library import LAST, Library, PackageError, _plain_entry, package_failure, read_json, write_json
from infra.platform import lock_file, plain_path
from motion.zip_import import AUDIO, Failure, classify, extract, fail, placed, walk

# The host refuses a character with more action rows, or more motion media tracks, than these.
HOST_ROWS = 192
HOST_TRACKS = 128
SOURCE_REASONS = ("unsupported_format", "bad_source", "bad_vmd", "no_animation", "unmapped_skeleton", "too_long")
VMD_STAGES = (("read", .05), ("sample", .05), ("retarget", .35), ("write", .3), ("publish", .25))
TAKE_STAGES = (("read", .05), ("retarget", .45), ("write", .3), ("publish", .2))
MEDIA_STAGES = (("read", .05), ("write", .6), ("publish", .35))
SYNC_ENTRIES = .85
MMD_BINS = 600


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


def source_failure(error):
    reason = str(error).split(":")[0]
    fail(reason if reason in SOURCE_REASONS else "bad_source", error)


def find(library, character):
    package = library.package(character)
    if package is None: fail("internal", "unknown_character: " + character)
    if not package.render_enabled: fail("unsupported_character", character + " is text-only: it has no body to move")
    return package


def pack_folder(package):
    runtime = package.root / Path(package.native_ref["file"]).parent
    return runtime, (runtime / package.native_entry["presentation"]["file"]).parent


def vmd_reports(package):
    read = motion_import(".take").read_report
    return {report["action"]["id"]: report for report in map(read, (package.root / "provenance").glob("vmd-*.json"))}


def animation_rows(package): return read_json(pack_folder(package)[1] / "animation/actions.json")["actions"]


def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def precheck(package, source, take=0):
    runtime, pack = pack_folder(package)
    rows = sum(len(read_json(pack / section / "actions.json")["actions"]) for section in ("animation", "interaction"))
    if rows >= HOST_ROWS: fail("too_many_actions", "%s already has %d action rows; the host loads at most %d" % (package.id, rows, HOST_ROWS))
    media = pack / "animation/motion-media.json"
    tracks = len(read_json(media)["tracks"]) if media.exists() else 0
    if tracks >= HOST_TRACKS: fail("too_many_media", "%s already has %d motion media tracks; the host loads at most %d" % (package.id, tracks, HOST_TRACKS))
    try: fmt = motion_import(".formats").detect(source)
    except ValueError as error: fail("unsupported_format", error)
    if fmt == "vmd":
        try: motion = content_module("import_vmd").checked_vmd(source)
        except ValueError as error: fail("bad_vmd", error)
        seconds = content_module("mmd.io").last_frame(motion) / 30
        limit = motion_import(".take").MAX_SECONDS
        if seconds > limit: fail("too_long", "the motion lasts %.1f s; at most %d s" % (seconds, limit))
        if seconds <= 0: fail("bad_vmd", "the motion has a single frame")
    else:
        try: motion_import(".pipeline").probe_file(source, fmt, take)
        except ValueError as error: source_failure(error)
    if fmt == "generated": return fmt
    rig = read_json(package.root / read_json(runtime / package.native_entry["actor_archive"]["file"])["rig"]["file"])
    source = content_module("mmd.skeleton").MmdSkeleton()
    try:
        humanoid = content_module("mmd.native_rig").package_humanoid(package)
        content_module("stance").Rig(rig, humanoid)
        content_module("mmd.retarget").VmdToNative(content_module("mmd.native_rig").NativeRig(rig, humanoid), content_module("mmd.rig_math").Retarget, source)
    except (KeyError, ValueError) as error: fail("missing_bones", "%s's rig cannot take MMD motion: %r" % (package.id, error))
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


@contextlib.contextmanager
def import_lock(library):
    stages = library.root / ".vmd-stage"; stages.mkdir(exist_ok=True)
    with (stages / ".lock").open("a", encoding="utf-8") as lock:
        try: lock_file(lock, blocking=False)
        except BlockingIOError: fail("busy", "another motion import is running in " + plain_path(library.root))
        library.settle()
        yield stages


def unexpected(error):
    """(reason, detail) of an error that is no Failure."""
    code = package_failure(error)[0]
    return code if code in ("disk_full", "file_in_use") else "internal", "%s: %s" % (type(error).__name__, error)


def on_stage(package, stage):
    shutil.rmtree(stage, ignore_errors=True)
    return content_module("package_copy").overlay_stage(package, stage)


@contextlib.contextmanager
def publishing(library, package, stages, same_change=False):
    stage, built_from = stages / package.id, package.key_text
    with library.remembered(package) as undo:
        try:
            yield on_stage(package, stage), stage
            library.publish_overlay(package.id, stage, built_from=built_from, undo=LAST if same_change else undo)
        finally: shutil.rmtree(stage, ignore_errors=True)


def music(path):
    """path, the music a user named, or None; bad_source unless it is a regular file, no link, of an audio suffix and
    within prepare_music's size limit."""
    if path is None: return None
    if path.is_symlink() or not path.is_file(): fail("bad_source", "the music is no regular file: " + str(path))
    if path.suffix.lower() not in AUDIO: fail("bad_source", "the music is no audio file: " + str(path))
    limit = content_module("import_vmd").MAX_MUSIC_BYTES
    if path.stat().st_size > limit: fail("bad_source", "the music is over %d MiB: %s" % (limit // 1024 ** 2, path))
    return path


def finite(seconds):
    """--bgm-start: any finite number of seconds; a negative one starts the music after that much silence."""
    if seconds is not None and not math.isfinite(seconds): fail("bad_source", "--bgm-start must be a finite number of seconds")


def vmd_info(path):
    io, import_vmd = content_module("mmd.io"), content_module("import_vmd")
    try: motion = import_vmd._read_checked_vmd_raw(path)
    except (struct.error, IndexError, ValueError) as error: raise ValueError(error) from error
    frames = io.last_frame(motion) if motion.bones or motion.morphs else max((key[0] for key in motion.cameras), default=0)
    return dict(bones=len(motion.bones), cameras=len(motion.cameras), morphs=len({key.name for key in motion.morphs}),
                model=motion.model, frames=frames)


def inputs(args, paths):
    if paths == [args.source]: body, morph, camera, bgm, start, warnings = args.source, args.morph, args.camera, args.bgm, args.bgm_start, []
    else:
        found = classify(paths, vmd_info); chosen = found["suggested"]
        pick = lambda kind, key: Path(found[kind][chosen[key]]["path"]) if chosen[key] is not None else None
        body = pick("bodies", "body")
        morph, camera, bgm = args.morph or pick("faces", "face"), args.camera or pick("cameras", "camera"), args.bgm or pick("audio", "audio")
        start = chosen["bgm_start_s"] if args.bgm_start is None else args.bgm_start
        left = [item["name"] for kind in ("bodies", "faces", "cameras", "audio") for item in found[kind]
                if Path(item["path"]) not in (body, morph, camera, bgm)]
        warnings = ["ignored_file: " + name for name in sorted(left + [item["name"] for item in found["ignored"]])]
    return body, morph, camera, music(bgm), start if bgm else None, warnings


def mmd_rows(package):
    reports = vmd_reports(package)
    return {row["id"]: row for row in animation_rows(package) if row["id"] in reports}


def music_changed(report, entry):
    audio = report["tracks"]["audio"]
    baked = (audio["source"], audio["offset_s"]) if audio else None
    named = (entry["bgm"]["file"], 0.0 if entry["bgm"]["offset_s"] is None else entry["bgm"]["offset_s"]) if entry["bgm"] else None
    return baked != named


VMD_INPUTS = ("source", "morph", "camera")
TAKE_INPUTS = ("format", "source", "take")
MMD_FIELDS = {"id", "title", "duration_s", "created_at", "removed_at", *VMD_INPUTS, "bgm", "foot_lock", "has_face", "project", "failures"}


def inputs_of(entry, keys):
    value = lambda key: (entry[key] and entry[key]["file"]) if key in VMD_INPUTS else entry[key]
    return dict({key: value(key) for key in keys},
                bgm=(entry["bgm"]["file"], entry["bgm"]["offset_s"]) if entry["bgm"] else None, foot_lock=entry["foot_lock"])


def load_mmd(library):
    """The library's index; `unread` holds the rows that lack a field, which no command shows, changes or drops."""
    path = library.root / "mmd-library/index.json"
    doc = read_json(path) if path.exists() else dict(schema=motion_import(".take").MMD_SCHEMA, entries=[])
    rows = doc["entries"] + doc.get("unread", [])
    readable = lambda row: isinstance(row, dict) and MMD_FIELDS <= row.keys()
    doc["entries"], doc["unread"] = [row for row in rows if readable(row)], [row for row in rows if not readable(row)]
    if doc["unread"]: print("mmd-library: %d entries cannot be read" % len(doc["unread"]), file=sys.stderr)
    return doc


def live_entry(doc, action):
    """The library entry of action, None when there is none or it is removed."""
    return next((e for e in doc["entries"] if e["id"] == action and e["removed_at"] is None), None)


def unnamed(sources, live):
    """Delete the files of sources that live does not name; one in use stays until the next time."""
    for path in sources.iterdir():
        if path.is_file() and path.name not in live:
            with contextlib.suppress(OSError): path.unlink()


def save_mmd(library, doc):
    folder = library.root / "mmd-library"
    sources = folder / "sources"; sources.mkdir(parents=True, exist_ok=True)
    write_json(folder / "index.json", doc)
    reclaim_mmd(sources, doc)


def reclaim_mmd(sources, doc):
    # Nobody knows which files an unread row keeps.
    if doc["unread"]: return
    live = {entry[key]["file"] for entry in doc["entries"] if entry["removed_at"] is None
            for key in (*VMD_INPUTS, "bgm") if entry[key] is not None}
    unnamed(sources, live)


def entry_paths(library, entry):
    """The kept body, face, camera and music files of a library entry, None where it has none."""
    sources = library.root / "mmd-library/sources"
    return {key: sources / entry[key]["file"] if entry[key] else None for key in (*VMD_INPUTS, "bgm")}


def mmd_list(args):
    library = Library(args.library)
    # The library's own lock, held while an overlay is published, not the import lock: an import or sync takes minutes.
    with library._locked():
        doc = load_mmd(library)
        packages = [(package, mmd_rows(package), vmd_reports(package))
                    for package in library.packages() if package.render_enabled]
        entries = []
        for entry in sorted(doc["entries"], key=lambda e: e["created_at"]):
            if entry["removed_at"] is not None: continue
            characters = []
            for package, rows, reports in packages:
                failure = entry["failures"].get(package.id)
                failed = failure is not None and failure["package_key"] == package.key_text
                if entry["id"] in rows: state = "pending" if music_changed(reports[entry["id"]], entry) else "baked"
                else: state = "failed" if failed else "pending"
                characters.append(dict(id=package.id, state=state, reason=failure["reason"] if state == "failed" else None))
            project = entry["project"] or dict(title=None, role=None)
            entries.append(dict(id=entry["id"], title=entry["title"], duration_s=entry["duration_s"],
                                has_bgm=entry["bgm"] is not None, has_camera=entry["camera"] is not None, has_face=entry["has_face"],
                                project=project["title"], role=project["role"], created_at=entry["created_at"], characters=characters))
    return dict(ok=True, entries=entries)


def mouth_lane(face, mids):
    import numpy as np
    lane = np.zeros(len(mids))
    for curve in face["curves"]:
        if "mouth" not in curve["control"].lower(): continue
        keys = curve["curve"]["m_Curve"]
        lane = np.maximum(lane, np.abs(np.interp(mids, [k["time"] for k in keys], [k["value"] for k in keys])))
    return np.clip(lane, 0, 1).tolist()


def loudness_lane(path, duration, bins):
    import numpy as np
    import wave
    with path.open("rb") as stream, wave.open(stream, "rb") as audio:
        rate, channels = audio.getframerate(), audio.getnchannels()
        edges = np.round(np.arange(bins + 1) * duration * rate / bins).astype(int)
        sums, counts, done = np.zeros(bins), np.zeros(bins), 0
        while done < edges[-1]:
            power = np.square(np.frombuffer(audio.readframes(min(rate, edges[-1] - done)), "<i2").astype(float)).reshape(-1, channels).mean(axis=1)
            if not len(power): break
            slices = np.searchsorted(edges, done + np.arange(len(power)), side="right") - 1
            sums += np.bincount(slices, power, bins); counts += np.bincount(slices, minlength=bins); done += len(power)
    rms = np.sqrt(np.divide(sums, counts, out=np.zeros(bins), where=counts > 0))
    return (rms / rms.max() if rms.max() > 0 else rms).tolist()


def mmd_detail(args):
    library = Library(args.library)
    entry = live_entry(load_mmd(library), args.action)
    if entry is None: fail("unknown_action", args.action)
    current = library.package(args.character)
    package = next((p for p in ([current] if current else []) + library.packages()
                    if p.render_enabled and args.action in mmd_rows(p)), None)
    if package is None: fail("not_baked", args.action)
    tracks = vmd_reports(package)[args.action]["tracks"]
    pack = pack_folder(package)[1]
    face = read_json(pack / tracks["face"]["file"]) if tracks["face"] else None
    camera = read_json(pack / tracks["camera"]["file"]) if tracks["camera"] else None
    media = pack / "animation/motion-media.json"
    track = next((t for t in read_json(media)["tracks"] if t["action"] == args.action), {}) if media.exists() else {}
    bins, duration = MMD_BINS, entry["duration_s"]
    mids = [(i + .5) * duration / bins for i in range(bins)]
    return dict(ok=True, detail=dict(
        id=entry["id"], source=entry["source"]["name"] if entry["source"] else None,
        face=dict(mapped=tracks["face"]["mapped"], unmapped=tracks["face"]["unmapped"], blink_from_dance=face["pause_auto_blink"])
        if face else None,
        camera=dict(cuts=[round(frame / camera["frame_rate"], 3) for frame in tracks["camera"]["cuts"]], fov_deg=[min(camera["fov_deg"]), max(camera["fov_deg"])])
        if camera else None,
        bgm=dict(name=entry["bgm"]["name"], offset_s=entry["bgm"]["offset_s"]) if entry["bgm"] else None,
        lanes=dict(bins=bins, mouth=mouth_lane(face, mids) if face else None,
                   loudness=loudness_lane(package.root / track["audio"]["file"], duration, bins) if "audio" in track else None)))


def mmd_sync(args):
    library = Library(args.library)
    with import_lock(library) as stages:
        package = find(library, args.character)
        # key_text reads the live overlay, so it is taken before anything is staged.
        built_from = package.key_text
        stage = stages / package.id
        def terminated(signum, frame): raise SystemExit(143)
        previous = signal.signal(signal.SIGTERM, terminated)
        try:
            shutil.rmtree(stage, ignore_errors=True); stage.mkdir()
            doc = load_mmd(library)
            original = json.dumps(doc, sort_keys=True)
            current = package
            rows = mmd_rows(package)
            reports = vmd_reports(package)
            result = dict(ok=True, character=package.id, version=package.version, baked=[], music=[], removed=[], failed=[])
            live = {entry["id"] for entry in doc["entries"] if entry["removed_at"] is None}
            named = {entry["id"] for entry in doc["entries"]}
            work = [(entry["id"], entry) for entry in doc["entries"]] + [(action, None) for action in rows if action not in named and not doc["unread"]]
            total = len(work)
            bar = Progress(total=total, done=0); bar.show("read", 0)
            for n, (action, entry) in enumerate(work, 1):
                operations = []
                if entry is None or entry["removed_at"] is not None:
                    if action in rows and action not in live: operations = ["removed"]
                elif action in rows:
                    if music_changed(reports[action], entry): operations = ["music"]
                else:
                    failure = entry["failures"].get(package.id)
                    if failure is None or failure["package_key"] != package.key_text: operations = ["baked"]
                for operation in operations:
                    output = stage / ("%d-%s" % (n, operation))
                    try:
                        staged = on_stage(current, output)
                        if operation == "baked":
                            paths = entry_paths(library, entry)
                            precheck(staged, paths["source"])
                            try:
                                motion_import(".pipeline").import_file(staged, paths["source"], "vmd", output,
                                    title=entry["title"], bgm=paths["bgm"], bgm_start=entry["bgm"]["offset_s"] if entry["bgm"] else None,
                                    foot_lock=entry["foot_lock"], camera=paths["camera"], morph=paths["morph"],
                                    progress=bar.span(VMD_STAGES[1:4], SYNC_ENTRIES * (n - 1) / total, SYNC_ENTRIES * n / total),
                                    identity=action[len("mmd_"):])
                            except ValueError as error: source_failure(error)
                        elif operation == "music":
                            motion_import(".edit").edit_package(staged, output, action=action, music=dict(
                                source=entry_paths(library, entry)["bgm"], start=entry["bgm"]["offset_s"] if entry["bgm"] else None))
                        else:
                            motion_import(".edit").edit_package(staged, output, action=action)
                    except (Failure, PackageError) as error:
                        reason = error.reason if isinstance(error, Failure) else str(error)
                        if entry is not None:
                            entry["failures"][package.id] = dict(reason=reason, detail=str(error), package_key=package.key_text)
                        result["failed"].append(dict(id=action, reason=reason, detail=str(error)))
                        shutil.rmtree(output, ignore_errors=True)
                        break
                    current = staged
                    if entry is not None: entry["failures"].pop(package.id, None)
                    result[operation].append(action)
                bar.counts["done"] = n; bar.show(bar.printed["stage"] if "baked" in operations else "write", SYNC_ENTRIES * n / total)
            if current is not package:
                bar.show("publish", SYNC_ENTRIES)
                published = library.publish_overlay(package.id, current.overlay, built_from=built_from, undo=LAST)
                for entry in doc["entries"]:
                    failure = entry["failures"].get(package.id)
                    if failure is not None and failure["package_key"] == built_from and \
                            not (result["removed"] and failure["reason"] in ("too_many_actions", "too_many_media")):
                        failure["package_key"] = published.key_text
            if json.dumps(doc, sort_keys=True) != original: save_mmd(library, doc)
            bar.show("publish", 1)
            return result
        finally:
            shutil.rmtree(stage, ignore_errors=True)
            signal.signal(signal.SIGTERM, previous)


def run(args):
    finite(args.bgm_start)
    bar = Progress(); bar.show("read", 0)
    library = Library(args.library)
    package = find(library, args.character)
    zipped = args.source.suffix.lower() == ".zip"
    if not zipped:
        body, morph, camera, bgm, bgm_start, ignored = inputs(args, [args.source, *args.extra])
        fmt = precheck(package, body, args.take)
    title = args.title or args.source.stem
    take = motion_import(".take")
    with import_lock(library) as stages, library.remembered(package) as undo:
        built_from = package.key_text
        stage = stages / package.id
        unpacked = stages / (package.id + "-inputs")
        glb = stages / (package.id + "-glb")
        shutil.rmtree(unpacked, ignore_errors=True); shutil.rmtree(glb, ignore_errors=True)
        kept_music = None
        try:
            if zipped:
                body, morph, camera, bgm, bgm_start, ignored = inputs(args, [*extract(args.source, unpacked), *args.extra])
                fmt = precheck(package, body, args.take)
            if fmt in ("gltf", "vrma"):
                glb.mkdir()
                try: body = motion_import(".gltf").packed(body, glb)
                except ValueError as error: source_failure(error)
            progress = bar.span(VMD_STAGES if fmt == "vmd" else TAKE_STAGES)
            progress("read", 1)
            shared = load_mmd(library) if fmt == "vmd" else None
            sources = library.root / "mmd-library/sources" if fmt == "vmd" else library.imports_dir(package.id) / "motion"
            sources.mkdir(parents=True, exist_ok=True)
            imports = library.read_imports(package.id, "motion", take.INDEX_SCHEMA) if fmt != "vmd" else None
            name = lambda path: path and kept_name(path, sources)
            identity, reserved, music_source = None, (), bgm
            present = {row["id"] for section in ("animation", "interaction")
                       for row in read_json(pack_folder(package)[1] / section / "actions.json")["actions"]}
            if fmt == "vmd":
                given = dict(source=name(body), morph=name(morph), camera=name(camera),
                             bgm=(name(bgm), bgm_start) if bgm else None, foot_lock=True)
                same = next((e for e in shared["entries"] if e["removed_at"] is None and inputs_of(e, VMD_INPUTS) == given), None)
                if same is not None and same["id"] in present: fail("already_imported", "%s already has %s" % (package.id, same["id"]))
                copy = content_module("package_copy")
                taken_names = content_module("import_vmd").taken_names
                names = taken_names(package)
                taken = {e["id"].casefold() for e in shared["entries"]} | names
                held = names.union(*(taken_names(p) for p in library.packages() if p.render_enabled))
                free = lambda s: ("mmd_" + s).casefold() not in held and ("imported_vmd_" + s).casefold() not in held
                if same is None: same = next((e for e in shared["entries"] if e["removed_at"] is not None and inputs_of(e, VMD_INPUTS) == given
                                              and free(e["id"][len("mmd_"):])), None)
                identity = same["id"][len("mmd_"):] if same is not None else copy.unique(copy.slug(body.stem, "vmd"),
                    lambda s: ("mmd_" + s).casefold() in taken or ("imported_vmd_" + s).casefold() in taken)
                if bgm:
                    fresh = not (sources / name(bgm)).exists()
                    music_source = sources / keep(bgm, sources)
                    kept_music = music_source if fresh else None
            else:
                given = dict(format=fmt, source=name(body), take=args.take,
                             bgm=(name(bgm), bgm_start) if bgm else None, foot_lock=True)
                if any(e["removed_at"] is None and e["action"] in present and inputs_of(e, TAKE_INPUTS) == given for e in imports["imports"]):
                    fail("already_imported", "%s already has an import of %s" % (package.id, body.name))
                waiting = {e["was"]: inputs_of(e, TAKE_INPUTS) == given for e in imports["imports"] if e["action"] is None and e.get("was")}
                identity = next((was.removeprefix(fmt + "_") for was, mine in waiting.items() if mine), None)
                reserved = [was for was, mine in waiting.items() if not mine]
            staged = on_stage(package, stage)
            try:
                parts = motion_import(".pipeline").import_file(
                    staged, body, fmt, stage, take=args.take, title=title, bgm=music_source, bgm_start=bgm_start,
                    camera=camera, morph=morph, progress=progress, identity=identity, reserved=reserved)
            except ValueError as error:
                if "motion_already_imported" in str(error): fail("already_imported", error)
                source_failure(error)
            progress("publish", 0)
            kept = lambda path: dict(file=keep(path, sources), name=path.name) if path else None
            created = now()
            if fmt == "vmd":
                record = dict(id=parts["action"]["id"], title=title, duration_s=parts["action"]["duration_s"], created_at=created,
                              removed_at=None, source=kept(body), morph=kept(morph), camera=kept(camera),
                              bgm=dict(file=music_source.name, name=bgm.name, offset_s=bgm_start) if bgm else None, foot_lock=True,
                              has_face=parts["tracks"]["face"] is not None,
                              project=dict(title=args.project, role=args.role, place_frame=placed(body)[1]) if args.project is not None else None,
                              failures={})
            else:
                record = dict(action=parts["action"]["id"], clip=parts["action"]["clip"], format=parts["format"], title=title,
                              source=kept(body), take=args.take, foot_lock=True,
                              bgm=dict(kept(bgm), offset_s=bgm_start) if bgm else None,
                              zip=kept(args.source) if zipped else None,
                              created_at=created, removed_at=None)
            if fmt == "vmd":
                # mmd-sync removes an imported row no library entry names, so the entry is saved before the row is published.
                before = json.loads(json.dumps(shared))
                entry = live_entry(shared, record["id"])
                if entry is None: shared["entries"] = [e for e in shared["entries"] if e["id"] != record["id"]] + [record]
                else: entry["failures"].pop(package.id, None)
                save_mmd(library, shared)
                kept_music = None
            try: library.publish_overlay(package.id, stage, built_from=built_from, undo=LAST if args.same_change else undo)
            except Exception:
                if fmt == "vmd":
                    try: held = library.package(package.id)
                    except (PackageError, OSError): held = None
                    if held is None or record["id"] not in mmd_rows(held): save_mmd(library, before)
                raise
            kept_music = None
        finally:
            if kept_music is not None: kept_music.unlink(missing_ok=True)
            shutil.rmtree(stage, ignore_errors=True)
            shutil.rmtree(unpacked, ignore_errors=True); shutil.rmtree(glb, ignore_errors=True)
        if fmt != "vmd":
            # One of the same inputs waited for a package that can take it.
            imports["imports"] = [e for e in imports["imports"] if inputs_of(e, TAKE_INPUTS) != given] + [record]
            write_json(sources / "imports.json", imports)
    progress("publish", 1)
    return take.build_result(character=package.id, version=package.version, created_at=created,
                             **dict(parts, warnings=parts["warnings"] + ignored))


def mmd_scan(args):
    source, unpack = args.source.resolve(), args.unpack_to.resolve()
    if unpack.exists(): fail("bad_source", "--unpack-to already exists: " + str(unpack))
    files, zips = [], 0
    for path in (source, *(extra.resolve() for extra in args.extra)):
        if path.is_dir(): files += walk(path)
        elif path.suffix.lower() == ".zip": files += extract(path, unpack / str(zips)); zips += 1
        elif path.is_file(): files.append(path)
        else: fail("bad_source", "no such file or folder: " + str(path))
    root = source if source.is_dir() else unpack if source.suffix.lower() == ".zip" else source.parent
    return dict(ok=True, title=source.name if source.is_dir() else source.stem, root=str(root), **classify(files, vmd_info))


def mmd_media(args):
    finite(args.bgm_start)
    bgm = music(args.bgm)
    progress = Progress().span(MEDIA_STAGES); progress("read", 0)
    library = Library(args.library)
    package = find(library, args.character)
    with import_lock(library) as stages:
        shared = load_mmd(library)
        entry = live_entry(shared, args.action)
        if entry is None: fail("unknown_action", args.action + " is not in the MMD library")
        bgm_start = args.bgm_start if bgm else None
        progress("read", 1)
        sources = library.root / "mmd-library/sources"; sources.mkdir(parents=True, exist_ok=True)
        kept = keep(bgm, sources) if bgm else None
        # A dance her package lacks is published too, for undo.
        with publishing(library, package, stages) as (staged, stage):
            if args.action in mmd_rows(package):
                progress("write", 0)
                try: motion_import(".edit").edit_package(staged, stage, action=args.action, music=dict(source=kept and sources / kept, start=bgm_start))
                except PackageError as error:
                    if str(error) in ("unknown_action", "not_imported", "outside_package"): fail(str(error), error)
                    raise
                progress("publish", 0)
        entry["bgm"] = dict(file=kept, name=bgm.name, offset_s=bgm_start) if bgm else None
        entry["failures"] = {}
        save_mmd(library, shared)
    progress("publish", 1)
    return dict(ok=True, character=package.id, version=package.version,
                action=dict(id=entry["id"], title=entry["title"], duration_s=entry["duration_s"], has_bgm=bgm is not None))


def reclaim(sources, imports):
    live = {entry[key]["file"] for entry in imports["imports"]
            for key in ("source", "bgm", "zip") if entry[key] is not None}
    unnamed(sources, live | {"imports.json"})


def sweep(library, report):
    """Delete the copies of motions and dances no record names, which a killed import leaves; the caller holds import_lock's lock."""
    plain = lambda path: all(_plain_entry(p, stat.S_ISDIR) for p in (path, *path.parents) if p.is_relative_to(library.root))
    folders = [(library.root / "mmd-library/sources", lambda folder: reclaim_mmd(folder, load_mmd(library))),
               *((folder, lambda folder: reclaim(folder, library.read_imports(folder.parents[1].name, "motion"))) for folder in library.root.glob("user/*/imports/motion"))]
    for folder, clear in folders:
        if not plain(folder): continue
        try: clear(folder)
        except (OSError, ValueError, LookupError, TypeError) as error: report("library prune left %s: %s" % (plain_path(folder), error))


def named(index, rows, key, action, title):
    """Gives action its new name in the import records index: in its row, else beside them for a motion her package came with."""
    doc = read_json(index) if index.exists() else {"schema": motion_import(".take").INDEX_SCHEMA, rows: []}
    entry = next((e for e in doc[rows] if e[key] == action and e["removed_at"] is None), None)
    if entry is not None: entry["title"] = title
    elif rows == "imports": doc.setdefault("titles", {})[action] = title
    index.parent.mkdir(parents=True, exist_ok=True); write_json(index, doc)


def rename(args):
    """The name is a record beside the package: nothing that shows her reads the package again."""
    library = Library(args.library)
    package = find(library, args.character)
    title = args.title.strip()
    if not 1 <= len(title) <= 64: fail("bad_title", "bad_title")
    with import_lock(library):
        kept = library.undo_dir / str(library.snapshot()["revision"])  # a new name is no change: undo leaves it
        dances = load_mmd(library)
        entry = live_entry(dances, args.action)
        if entry is not None:
            entry["title"] = title; save_mmd(library, dances)
            if (kept / "mmd-library").is_dir(): named(kept / "mmd-library/index.json", "entries", "id", args.action, title)
        else:
            if not any(row["id"] == args.action for row in animation_rows(package)): fail("unknown_action", args.action)
            if motion_import(".edit").imported_report(package, args.action)[0] is None: fail("not_imported", args.action)
            named(library.import_index(package.id, "motion"), "imports", "action", args.action, title)
            if (kept / package.id).is_dir(): named(kept / package.id / "motion/imports.json", "imports", "action", args.action, title)
    return dict(ok=True, character=package.id, version=package.version, id=args.action, title=title)


def remove(args):
    library = Library(args.library)
    package = find(library, args.character)
    result = dict(ok=True, character=package.id, version=package.version, id=args.action)
    with import_lock(library) as stages:
        shared = load_mmd(library)
        entry = live_entry(shared, args.action)
        if entry is not None and not any(row["id"] == args.action for row in animation_rows(package)):
            with publishing(library, package, stages, args.same_change): pass  # for undo
            entry["removed_at"] = now(); save_mmd(library, shared)
            return result
        with publishing(library, package, stages, args.same_change) as (staged, stage):
            try: motion_import(".edit").edit_package(staged, stage, action=args.action)
            except PackageError as error:
                if str(error) in ("unknown_action", "not_imported", "outside_package"): fail(str(error), error)
                raise
        if entry is not None: entry["removed_at"] = now(); save_mmd(library, shared)
        index = library.import_index(package.id, "motion")
        if index.exists():
            imports = read_json(index)
            imports["imports"] = [e for e in imports["imports"] if e["action"] != args.action]
            imports.get("titles", {}).pop(args.action, None)
            write_json(index, imports)
            reclaim(index.parent, imports)
    return result


def drop_chains(library, package, rewrote):
    """Drops the chain edits an earlier version kept in package's import records and, rewrote, wrote into its overlay."""
    with import_lock(library) as stages:
        if rewrote:
            with publishing(library, package, stages, same_change=True) as (staged, stage): motion_import(".edit").drop_chains(staged, stage)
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
    for entry in load_mmd(library)["entries"]:
        if entry["removed_at"] is None: created.setdefault(entry["id"], entry["created_at"])
    titles = library.motion_titles(package.id)
    motions = [dict(id=row["id"], clip=reports[row["id"]]["clip"], title=titles.get(row["id"], row["name"]), format=reports[row["id"]]["format"],
                    duration_s=row["duration"], has_bgm=reports[row["id"]]["has_bgm"], created_at=created.get(row["id"]),
                    warnings=reports[row["id"]]["warnings"]) for row in animation_rows(package) if row["id"] in reports]
    return dict(ok=True, character=package.id, version=package.version, motions=motions)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    def command(name, *paths, ids=("character",)):
        sub = commands.add_parser(name)
        for path in paths: sub.add_argument("--" + path, type=Path, required=True)
        for key in ids: sub.add_argument("--" + key, required=True)
        return sub

    def same_change(sub): sub.add_argument("--same-change", action="store_true", help="undo takes it back together with the last change")

    sub = command("import", "library", "source")
    sub.add_argument("--bgm", type=Path); sub.add_argument("--title")
    sub.add_argument("--take", type=int, default=0, help="which of the file's motions, from 0")
    sub.add_argument("--bgm-start", type=float)
    sub.add_argument("--extra", type=Path, action="append", default=[])
    sub.add_argument("--morph", type=Path); sub.add_argument("--camera", type=Path)
    sub.add_argument("--project"); sub.add_argument("--role")
    same_change(sub)
    command("mmd-scan", "source", "unpack-to", ids=()).add_argument("--extra", type=Path, action="append", default=[])
    sub = command("mmd-media", "library", ids=("character", "action"))
    music = sub.add_mutually_exclusive_group(required=True)
    music.add_argument("--bgm", type=Path); music.add_argument("--no-bgm", action="store_true")
    sub.add_argument("--bgm-start", type=float)
    for name in ("list", "mmd-sync"): command(name, "library")
    command("mmd-list", "library", ids=())
    command("mmd-detail", "library", ids=("character", "action"))
    same_change(command("remove", "library", ids=("character", "action")))
    command("rename", "library", ids=("character", "action", "title"))
    args = parser.parse_args()
    try:
        print(json.dumps({"import": run, "list": list_motions, "rename": rename, "remove": remove,
                          "mmd-sync": mmd_sync, "mmd-list": mmd_list,
                          "mmd-detail": mmd_detail, "mmd-scan": mmd_scan, "mmd-media": mmd_media}[args.command](args), ensure_ascii=False))
        return 0
    except Failure as error: reason, detail = error.reason, str(error)
    except Exception as error: reason, detail = unexpected(error)
    print(json.dumps(dict(ok=False, reason=reason, detail=detail), ensure_ascii=False), file=sys.stderr)
    return 2


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
