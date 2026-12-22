"""Import, probe, list, rename and remove motions and edit motion chains: import publishes one installed character rebuilt with a
new motion in place, probe reads a motion source without a library, list shows a character's imported motions, rename and remove
publish the character rebuilt with one imported motion retitled or taken out, chain checks a motion-chain proposal or publishes
the character rebuilt with it; Companion's motion import runs it by script path.

On success stdout ends with one JSON result line; import, mmd-media (which gives a shared MMD motion other music) and mmd-sync
(which aligns a character with the shared MMD library) first emit progress lines, mmd-list shows that library, mmd-detail one dance
of it and mmd-scan sorts an MMD project's files. On failure the last stderr line is {"ok": false, "reason", "detail"}.
"""
import argparse
import contextlib
import datetime
import filecmp
import functools
import hashlib
import importlib
import json
import math
import os
from pathlib import Path
import shutil
import signal
import struct
import sys

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character_library import Library, PackageError, read_json, write_json
from infra.platform import FBX_TOOL, LZFSE_LIB, MUSIC_TOOL, lock_file, plain_path
from motion.zip_import import AUDIO, Failure, classify, extract, fail, placed, walk

# The host refuses a character with more action rows, or more motion media tracks, than these.
HOST_ROWS = 192
HOST_TRACKS = 128
# The importer's ValueError messages start with one of these reasons; any other message is a bad source.
SOURCE_REASONS = ("unsupported_format", "bad_source", "bad_vmd", "no_animation", "unmapped_skeleton", "too_long")
# A dev checkout's native tool: its .build directory, executable and sources, hashed in this order. music-decode is Windows'.
FBX_BUILD = ("fbx-motion", "fbx-motion", ("build.sh", "fbx_motion.c", "ufbx.c", "ufbx.h"))
MUSIC_BUILD = ("music-decode", "music-decode.exe", ("build_music.bat", "music_decode.cpp"))
# The model importer's FBX reader and image library, which are named on each platform as the motion importer's are.
FBX_MODEL_TOOL, IMAGE_LIB = FBX_TOOL.replace("motion", "model"), LZFSE_LIB.replace("lzfse", "image")
# Each stage's share of the progress bar, in order: roughly its share of a timed dance import.
VMD_STAGES = (("read", .05), ("sample", .05), ("retarget", .35), ("write", .3), ("publish", .25))
TAKE_STAGES = (("read", .05), ("retarget", .45), ("write", .3), ("publish", .2))
MEDIA_STAGES = (("read", .05), ("write", .6), ("publish", .35))
# mmd-sync: the entries share this much of the bar; publishing takes the rest.
SYNC_ENTRIES = .85
# mmd-detail: the dance's lanes cut it into this many equal slices.
MMD_BINS = 600


class Progress:
    """Prints JSON progress lines, with counts (mmd-sync's total and done) on each; the printed fraction never
    decreases, and a step under 0.005 within one stage with unchanged counts is not printed."""
    def __init__(self, **counts): self.counts, self.printed = counts, None

    def span(self, stages, start=0.0, end=1.0):
        """progress(stage, fraction) mapping each stage's own 0–1 onto its share of start..end."""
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


def dev_tool(characters, build):
    """The dev checkout's tool of build (FBX_BUILD or MUSIC_BUILD): .build/<directory>/<first 16 hex of the sha256 over its
    sources' bytes>/<executable>."""
    directory, executable, sources = build
    sha = hashlib.sha256()
    for name in sources: sha.update((characters / "agentic_complex_build/motion_import/native" / name).read_bytes())
    return characters / ".build" / directory / sha.hexdigest()[:16] / executable


@functools.cache
def importer():
    """The importer package: the app's runtime/content when it is there, else the dev checkout's agentic_complex_build.
    Also names the fbx-motion tool the FBX importer runs, unless AAC_FBX_TOOL already does, on Windows the music-decode
    tool prepare_music runs, unless AAC_MUSIC_TOOL already does, and in the app the LZFSE decoder library keys_v2 reads
    codec 1 keys with and the image library and fbx-model tool of the model importer, unless AAC_LZFSE_LIB, AAC_IMAGE_LIB
    and AAC_FBX_MODEL_TOOL already do (a checkout's importers build their own)."""
    content = AGENTD.parent / "content"
    if (content / "import_vmd.py").is_file():
        os.environ.setdefault("AAC_FBX_TOOL", str(AGENTD.parent / "tools" / FBX_TOOL))
        if MUSIC_TOOL: os.environ.setdefault("AAC_MUSIC_TOOL", str(AGENTD.parent / "tools" / MUSIC_TOOL))
        os.environ.setdefault("AAC_LZFSE_LIB", str(AGENTD.parent / "tools" / LZFSE_LIB))
        os.environ.setdefault("AAC_IMAGE_LIB", str(AGENTD.parent / "tools" / IMAGE_LIB))
        os.environ.setdefault("AAC_FBX_MODEL_TOOL", str(AGENTD.parent / "tools" / FBX_MODEL_TOOL))
        sys.path[:0] = [str(AGENTD.parent), str(content)]
        return "content"
    characters = AGENTD.parents[1] / "characters"
    os.environ.setdefault("AAC_FBX_TOOL", str(dev_tool(characters, FBX_BUILD)))
    if MUSIC_TOOL: os.environ.setdefault("AAC_MUSIC_TOOL", str(dev_tool(characters, MUSIC_BUILD)))
    sys.path.insert(0, str(characters))
    return "agentic_complex_build"


def content_module(name):
    """The module name (dotted) of the importer package."""
    return importlib.import_module(importer() + "." + name)


def motion_import(suffix): return content_module("motion_import" + suffix)


def package_copy(): return content_module("package_copy")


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


def vmd_reports(package): return [read_json(p) for p in sorted((package.root / "provenance").glob("vmd-*.json"), key=lambda p: p.name)]


def precheck(package, source, fmt, take):
    """Everything the importer would refuse late, checked against the installed package without writing; returns the format."""
    runtime, pack = pack_folder(package)
    rows = sum(len(read_json(pack / section / "actions.json")["actions"]) for section in ("animation", "interaction"))
    if rows >= HOST_ROWS: fail("too_many_actions", "%s already has %d action rows; the host loads at most %d" % (package.id, rows, HOST_ROWS))
    media = pack / "animation/motion-media.json"
    tracks = len(read_json(media)["tracks"]) if media.exists() else 0
    if tracks >= HOST_TRACKS: fail("too_many_media", "%s already has %d motion media tracks; the host loads at most %d" % (package.id, tracks, HOST_TRACKS))
    if fmt == "auto":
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
    if fmt == "generated": return fmt  # its keys already drive this rig
    rig = read_json(package.root / read_json(runtime / package.native_entry["actor_archive"]["file"])["rig"]["file"])
    skeleton = content_module("mmd.skeleton")
    source = skeleton.MmdSkeleton(skeleton.add_semi_standard_bones(content_module("mmd.reference").build_pmd()))
    try:
        humanoid = content_module("mmd.native_rig").package_humanoid(package)
        content_module("stance").Rig(rig, humanoid)
        content_module("mmd.retarget").VmdToNative(content_module("mmd.native_rig").NativeRig(rig, humanoid), content_module("mmd.rig_math").Retarget, source)
    except (KeyError, ValueError) as error: fail("missing_bones", "%s's rig cannot take MMD motion: %r" % (package.id, error))
    return fmt


def kept_name(path, folder):
    """The name keep gives path in folder: its stem made a slug (package_copy.slug) with its suffix lowercased, -2, -3 ...
    while a file of other bytes has that name."""
    copy, suffix = package_copy(), path.suffix.lower()
    taken = lambda stem: (folder / (stem + suffix)).exists() and not filecmp.cmp(path, folder / (stem + suffix), shallow=False)
    return copy.unique(copy.slug(path.stem, "source"), taken) + suffix


def keep(path, folder):
    """A copy of an import source in folder, under kept_name; returns that name."""
    name = kept_name(path, folder)
    if not (folder / name).exists():
        shutil.copyfile(path, folder / (name + ".partial")); os.replace(folder / (name + ".partial"), folder / name)
    return name


@contextlib.contextmanager
def import_lock(library):
    """The motion import stages directory of library, while this process holds its lock; busy while another one does."""
    stages = library.root / ".vmd-stage"; stages.mkdir(exist_ok=True)
    with (stages / ".lock").open("a", encoding="utf-8") as lock:
        try: lock_file(lock, blocking=False)
        except BlockingIOError: fail("busy", "another motion import is running in " + plain_path(library.root))
        yield stages


def on_stage(package, stage):
    """package read with the new directory stage, a copy of its overlay, as its overlay: what a writer puts there
    Library.publish_overlay publishes."""
    shutil.rmtree(stage, ignore_errors=True)  # left by a killed import
    return package_copy().overlay_stage(package, stage)


def music(path):
    """path, the music a user named, or None for None; bad_source unless it is a regular file, no link, of an audio suffix and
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
    """zip_import.classify's reading of a VMD; ValueError when it does not parse."""
    io, import_vmd = content_module("mmd.io"), content_module("import_vmd")
    try: motion = import_vmd._read_checked_vmd_raw(path)
    except (struct.error, IndexError, ValueError) as error: raise ValueError(error) from error
    frames = io.last_frame(motion) if motion.bones or motion.morphs else max((key[0] for key in motion.cameras), default=0)
    return dict(bones=len(motion.bones), cameras=len(motion.cameras), morphs=len({key.name for key in motion.morphs}),
                model=motion.model, frames=frames)


def inputs(args, paths):
    """The body, face and camera VMDs, audio, music offset and left-out-file warnings of the import; a lone non-ZIP --source is the
    body, else the files are sorted as mmd-scan sorts them and its suggestions fill what no flag names. No music, no offset."""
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
    reports = {report["action"] for report in vmd_reports(package)}
    return {row["id"]: row for row in read_json(pack_folder(package)[1] / "animation/actions.json")["actions"]
            if row["id"] in reports}


def music_changed(report, entry):
    """Whether a package's bake of a library entry, whose import report this is, plays other music than the entry names: a
    bake reads the kept copy, whose name tells its bytes; an entry's offset None starts the music with the dance, at 0."""
    baked = (report["bgm"]["source"], report["bgm"]["source_start_seconds"]) if report["bgm"] else None
    named = (entry["bgm"]["file"], 0.0 if entry["bgm"]["offset_s"] is None else entry["bgm"]["offset_s"]) if entry["bgm"] else None
    return baked != named


VMD_INPUTS = ("source", "morph", "camera")  # an MMD library entry's kept files
TAKE_INPUTS = ("format", "source", "camera", "take")  # a motion import record's format, kept files and take


def inputs_of(entry, keys):
    """What an MMD library entry or motion import record was imported from: keys (VMD_INPUTS or TAKE_INPUTS), music offset
    and foot lock; a kept file by its name."""
    value = lambda key: (entry[key] and entry[key]["file"]) if key in ("source", "morph", "camera") else entry[key]
    return dict({key: value(key) for key in keys},
                bgm=(entry["bgm"]["file"], entry["bgm"]["offset_s"]) if entry["bgm"] else None, foot_lock=entry["foot_lock"])


def load_mmd(library):
    """The shared MMD library; none reads as an empty library."""
    path = library.root / "mmd-library/index.json"
    take = motion_import(".take")
    doc = read_json(path) if path.exists() else dict(schema=take.MMD_SCHEMA, entries=[])
    take.check_mmd_index(doc)
    return doc


def save_mmd(library, doc):
    folder = library.root / "mmd-library"; folder.mkdir(exist_ok=True)
    sources = folder / "sources"; sources.mkdir(exist_ok=True)
    write_json(folder / "index.json", doc)
    live = {entry[key]["file"] for entry in doc["entries"] if entry["removed_at"] is None
            for key in ("source", "morph", "camera", "bgm") if entry[key] is not None}
    for path in sources.iterdir():
        # The index above no longer names it: one another process holds open goes at a later save.
        if path.name not in live:
            with contextlib.suppress(OSError): path.unlink()


def entry_paths(library, entry):
    """The kept body, face, camera and music files of a library entry, None where it has none."""
    sources = library.root / "mmd-library/sources"
    return {key: sources / entry[key]["file"] if entry[key] else None for key in ("source", "morph", "camera", "bgm")}


def mmd_list(args):
    library = Library(args.library)
    # The library's own lock, held while an overlay is published, not the import lock: an import or sync takes minutes.
    with library._locked():
        doc = load_mmd(library)
        packages = [(package, mmd_rows(package), {report["action"]: report for report in vmd_reports(package)})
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
    """Per slice the largest absolute weight of the face clip's mouth controls, linear between keys, clamped to 0–1."""
    import numpy as np
    lane = np.zeros(len(mids))
    for curve in face["curves"]:
        if "mouth" not in curve["control"].lower(): continue
        keys = curve["curve"]["m_Curve"]
        lane = np.maximum(lane, np.abs(np.interp(mids, [k["time"] for k in keys], [k["value"] for k in keys])))
    return np.clip(lane, 0, 1).tolist()


def loudness_lane(path, duration, bins):
    """Per slice the music's RMS over that of the loudest slice; a slice past its end is silent. The package keeps 16-bit PCM;
    path is its entry (a PackagePath)."""
    import numpy as np
    import wave
    with path.open("rb") as stream, wave.open(stream, "rb") as audio:
        rate, channels = audio.getframerate(), audio.getnchannels()
        edges = np.round(np.arange(bins + 1) * duration * rate / bins).astype(int)
        sums, counts, done = np.zeros(bins), np.zeros(bins), 0
        # A second at a time, up to the dance's end: a song runs to tens of megabytes.
        while done < edges[-1]:
            power = np.square(np.frombuffer(audio.readframes(min(rate, edges[-1] - done)), "<i2").astype(float)).reshape(-1, channels).mean(axis=1)
            if not len(power): break
            slices = np.searchsorted(edges, done + np.arange(len(power)), side="right") - 1
            sums += np.bincount(slices, power, bins); counts += np.bincount(slices, minlength=bins); done += len(power)
    rms = np.sqrt(np.divide(sums, counts, out=np.zeros(bins), where=counts > 0))
    return (rms / rms.max() if rms.max() > 0 else rms).tolist()


def mmd_detail(args):
    """mmd-detail: one shared dance as the MMD page shows it, read from --character's bake of it, else from the first character
    that baked it."""
    library = Library(args.library)
    entry = next((e for e in load_mmd(library)["entries"] if e["id"] == args.action and e["removed_at"] is None), None)
    if entry is None: fail("unknown_action", args.action)
    current = library.package(args.character)
    package = next((p for p in ([current] if current else []) + library.packages()
                    if p.render_enabled and args.action in mmd_rows(p)), None)
    if package is None: fail("not_baked", args.action)
    report = next(r for r in vmd_reports(package) if r["action"] == args.action)
    pack = pack_folder(package)[1]
    face = read_json(pack / report["face"]["file"]) if report.get("face") else None
    camera = read_json(pack / report["camera"]["file"]) if report.get("camera") else None
    media = pack / "animation/motion-media.json"
    track = next((t for t in read_json(media)["tracks"] if t["action"] == args.action), {}) if media.exists() else {}
    bins, duration = MMD_BINS, entry["duration_s"]
    mids = [(i + .5) * duration / bins for i in range(bins)]
    return dict(ok=True, detail=dict(
        id=entry["id"], source=entry["source"]["name"] if entry["source"] else None,
        face=dict(mapped=report["face"]["mapped"], unmapped=report["face"]["unmapped"], blink_from_dance=face["pause_auto_blink"])
        if face else None,
        camera=dict(cuts=[round(frame / camera["frame_rate"], 3) for frame in report["camera"]["cuts"]], fov_deg=[min(camera["fov_deg"]), max(camera["fov_deg"])])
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
            shutil.rmtree(stage, ignore_errors=True)
            stage.mkdir()
            doc = load_mmd(library)
            original = json.dumps(doc, sort_keys=True)
            current = package
            rows = mmd_rows(package)
            reports = {report["action"]: report for report in vmd_reports(package)}
            result = dict(ok=True, character=package.id, version=package.version, baked=[], renamed=[], music=[], removed=[], failed=[])
            live = {entry["id"] for entry in doc["entries"] if entry["removed_at"] is None}
            # Imported MMD rows no library entry names come last, to be removed.
            named = {entry["id"] for entry in doc["entries"]}
            work = [(entry["id"], entry) for entry in doc["entries"]] + [(action, None) for action in rows if action not in named]
            total = len(work)
            bar = Progress(total=total, done=0); bar.show("read", 0)
            for n, (action, entry) in enumerate(work, 1):
                row = rows.get(action)
                # A row with another title and other music is renamed, then given the music, on the same chain.
                operations = []
                if entry is None: operations = ["removed"]
                elif entry["removed_at"] is not None:
                    if row is not None and action not in live: operations = ["removed"]
                elif row is not None:
                    if row["name"] != entry["title"]: operations.append("renamed")
                    if music_changed(reports[action], entry): operations.append("music")
                else:
                    failure = entry["failures"].get(package.id)
                    if failure is None or failure["package_key"] != package.key_text: operations = ["baked"]
                for operation in operations:
                    # Each operation writes into a copy of the overlay the one before it wrote.
                    output = stage / ("%d-%s" % (n, operation))
                    try:
                        staged = on_stage(current, output)
                        if operation == "baked":
                            paths = entry_paths(library, entry)
                            precheck(staged, paths["source"], "vmd", 0)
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
                            motion_import(".edit").edit_package(staged, output, action=action, title=entry and entry["title"],
                                                                remove=operation == "removed")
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
            # Each bake and edit wrote into a copy of the overlay of the one before.
            if current is not package:
                bar.show("publish", SYNC_ENTRIES)
                published = library.publish_overlay(package.id, current.overlay, built_from=built_from)
                # Every failure that held for the package built from, this run's and earlier ones, holds for the new one;
                # one for a full table but not after a removal made room.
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
        fmt = precheck(package, body, args.format, args.take)
    title = args.title or args.source.stem
    take = motion_import(".take")
    with import_lock(library) as stages:
        built_from = package.key_text
        stage = stages / package.id
        unpacked = stages / (package.id + "-inputs")
        glb = stages / (package.id + "-glb")
        shutil.rmtree(unpacked, ignore_errors=True); shutil.rmtree(glb, ignore_errors=True)
        kept_music = None
        try:
            if zipped:
                body, morph, camera, bgm, bgm_start, ignored = inputs(args, [*extract(args.source, unpacked), *args.extra])
                fmt = precheck(package, body, args.format, args.take)
            if fmt in ("gltf", "vrma"):
                # The kept source is one file: buffers beside a .gltf (a VRMA too) go into a GLB, which is baked and kept.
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
            identity, music_source = None, bgm
            present = {row["id"] for section in ("animation", "interaction")
                       for row in read_json(pack_folder(package)[1] / section / "actions.json")["actions"]}
            # A re-import: a live import of the same files and settings; this character keeps the one it has.
            if fmt == "vmd":
                given = dict(source=name(body), morph=name(morph), camera=name(camera),
                             bgm=(name(bgm), bgm_start) if bgm else None, foot_lock=not args.no_foot_lock)
                same = next((e for e in shared["entries"] if e["removed_at"] is None and inputs_of(e, VMD_INPUTS) == given), None)
                if same is not None and same["id"] in present: fail("already_imported", "%s already has %s" % (package.id, same["id"]))
                copy = package_copy()
                taken_names = content_module("import_vmd").taken_names
                names = taken_names(package)
                taken = {e["id"].casefold() for e in shared["entries"]} | names
                # A character that has not synced the removal yet still has the removed id's row.
                held = names.union(*(taken_names(p) for p in library.packages() if p.render_enabled))
                free = lambda s: ("mmd_" + s).casefold() not in held and ("imported_vmd_" + s).casefold() not in held
                # The same files imported again after their removal take the id back.
                if same is None: same = next((e for e in shared["entries"] if e["removed_at"] is not None and inputs_of(e, VMD_INPUTS) == given
                                              and free(e["id"][len("mmd_"):])), None)
                identity = same["id"][len("mmd_"):] if same is not None else copy.unique(copy.slug(body.stem, "vmd"),
                    lambda s: ("mmd_" + s).casefold() in taken or ("imported_vmd_" + s).casefold() in taken)
                # The bake reads the kept music, whose name mmd-sync compares (music_changed).
                if bgm:
                    fresh = not (sources / name(bgm)).exists()
                    music_source = sources / keep(bgm, sources)
                    kept_music = music_source if fresh else None
            else:
                given = dict(format=fmt, source=name(body), camera=name(camera), take=args.take,
                             bgm=(name(bgm), bgm_start) if bgm else None, foot_lock=not args.no_foot_lock)
                if any(e["removed_at"] is None and e["action"] in present and inputs_of(e, TAKE_INPUTS) == given for e in imports["imports"]):
                    fail("already_imported", "%s already has an import of %s" % (package.id, body.name))
            staged = on_stage(package, stage)
            try:
                parts = motion_import(".pipeline").import_file(
                    staged, body, fmt, stage, take=args.take, title=title, bgm=music_source, bgm_start=bgm_start,
                    foot_lock=not args.no_foot_lock, bone_map=read_json(args.bone_map) if args.bone_map else None, camera=camera,
                    morph=morph, progress=progress, identity=identity)
            except ValueError as error:
                if "motion_already_imported" in str(error): fail("already_imported", error)
                source_failure(error)
            progress("publish", 0)
            kept = lambda path: dict(file=keep(path, sources), name=path.name) if path else None
            created = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
            if fmt == "vmd":
                record = dict(id=parts["action"]["id"], title=title, duration_s=parts["action"]["duration_s"], created_at=created,
                              removed_at=None, source=kept(body), morph=kept(morph), camera=kept(camera),
                              bgm=dict(file=music_source.name, name=bgm.name, offset_s=bgm_start) if bgm else None, foot_lock=not args.no_foot_lock,
                              has_face=parts["tracks"]["face"] is not None,
                              project=dict(title=args.project, role=args.role, place_frame=placed(body)[1]) if args.project is not None else None,
                              failures={})
            else:
                record = dict(action=parts["action"]["id"], clip=parts["action"]["clip"], format=parts["format"], title=title,
                              source=kept(body), take=args.take, foot_lock=not args.no_foot_lock,
                              bgm=dict(kept(bgm), offset_s=bgm_start) if bgm else None,
                              camera=kept(camera), zip=kept(args.source) if zipped else None, morphs_mapped=[], morphs_unmapped=[],
                              created_at=created, removed_at=None)
            if fmt == "vmd":
                # mmd-sync removes an imported row no library entry names, so the entry is saved before the row is published.
                before = json.loads(json.dumps(shared))
                entry = next((e for e in shared["entries"] if e["id"] == record["id"] and e["removed_at"] is None), None)
                if entry is None: shared["entries"] = [e for e in shared["entries"] if e["id"] != record["id"]] + [record]
                else: entry["failures"].pop(package.id, None)
                save_mmd(library, shared)
                kept_music = None
            try: library.publish_overlay(package.id, stage, built_from=built_from)
            except Exception:
                if fmt == "vmd":
                    # A character removed or unreadable since holds no row of the dance either.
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
            imports["imports"].append(record); take.check_index(imports); write_json(sources / "imports.json", imports)
    progress("publish", 1)
    return take.build_result(character=package.id, version=package.version, created_at=created,
                             **dict(parts, warnings=parts["warnings"] + ignored))


def mmd_scan(args):
    """mmd-scan: the files of a folder, a ZIP (extracted under --unpack-to) or single files, sorted for an MMD import."""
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
    """mmd-media: a library entry given other music under its own id, without a new bake: the current character's row gets it in
    one publish when that character has baked the entry, the others on their next mmd-sync."""
    finite(args.bgm_start)
    bgm = music(args.bgm)
    progress = Progress().span(MEDIA_STAGES); progress("read", 0)
    library = Library(args.library)
    package = find(library, args.character)
    with import_lock(library) as stages:
        shared = load_mmd(library)
        entry = next((e for e in shared["entries"] if e["id"] == args.action and e["removed_at"] is None), None)
        if entry is None: fail("unknown_action", args.action + " is not in the MMD library")
        bgm_start = args.bgm_start if bgm else None
        progress("read", 1)
        sources = library.root / "mmd-library/sources"; sources.mkdir(parents=True, exist_ok=True)
        # The bake reads the kept music, whose name mmd-sync compares (music_changed).
        kept = keep(bgm, sources) if bgm else None
        if args.action in mmd_rows(package):
            stage = stages / package.id
            built_from = package.key_text
            try:
                progress("write", 0)
                staged = on_stage(package, stage)
                try: motion_import(".edit").edit_package(staged, stage, action=args.action, music=dict(source=kept and sources / kept, start=bgm_start))
                except PackageError as error:
                    if str(error) in ("unknown_action", "not_imported", "outside_package"): fail(str(error), error)
                    raise
                progress("publish", 0)
                library.publish_overlay(package.id, stage, built_from=built_from)
            finally:
                shutil.rmtree(stage, ignore_errors=True)
        entry["bgm"] = dict(file=kept, name=bgm.name, offset_s=bgm_start) if bgm else None
        entry["failures"] = {}  # a bake that failed with the old music is tried again with this one
        save_mmd(library, shared)
    progress("publish", 1)
    return dict(ok=True, character=package.id, version=package.version,
                action=dict(id=entry["id"], title=entry["title"], duration_s=entry["duration_s"], has_bgm=bgm is not None))


def reclaim(sources, imports):
    """Deletes the kept sources no live index entry names (an entry whose action is unknown is never removed, so it keeps its files)."""
    live = {entry[key]["file"] for entry in imports["imports"] if entry["removed_at"] is None
            for key in ("source", "bgm", "camera", "zip") if entry[key] is not None}
    for path in sources.iterdir():
        if path.is_file() and path.name != "imports.json" and path.name not in live: path.unlink()


def edit(args, remove):
    """rename and remove: the package rebuilt without the motion or with its new title, published as import publishes."""
    library = Library(args.library)
    package = find(library, args.character)
    with import_lock(library) as stages:
        shared, entry = None, None
        if args.action.startswith("mmd_"):
            shared = load_mmd(library)
            entry = next((e for e in shared["entries"] if e["id"] == args.action and e["removed_at"] is None), None)
            if not remove:
                args.title = args.title.strip()
                if not 1 <= len(args.title) <= 64: fail("bad_title", "bad_title")
            rows = read_json(pack_folder(package)[1] / "animation/actions.json")["actions"]
            if entry is not None and not any(row["id"] == args.action for row in rows):
                if remove: entry["removed_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
                else: entry["title"] = args.title
                save_mmd(library, shared)
                return dict(ok=True, character=package.id, version=package.version, id=args.action,
                            **({} if remove else dict(title=args.title)))
        stage = stages / package.id
        built_from = package.key_text
        try:
            staged = on_stage(package, stage)
            try: report = motion_import(".edit").edit_package(staged, stage, action=args.action, title=getattr(args, "title", None), remove=remove)
            except PackageError as error:
                if str(error) in ("unknown_action", "not_imported", "bad_title", "linked_motion", "outside_package"): fail(str(error), error)
                raise
            library.publish_overlay(package.id, stage, built_from=built_from)
        finally:
            shutil.rmtree(stage, ignore_errors=True)
        if entry is not None:
            if remove: entry["removed_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
            else: entry["title"] = report["title"]
            save_mmd(library, shared)
        sources = library.imports_dir(package.id) / "motion"; index = library.import_index(package.id, "motion")
        if index.exists():
            take = motion_import(".take")
            imports = read_json(index)
            now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
            for entry in imports["imports"]:
                if entry["action"] == args.action and entry["removed_at"] is None:
                    if remove: entry["removed_at"] = now
                    else: entry["title"] = report["title"]
            take.check_index(imports); write_json(index, imports)
            if remove: reclaim(sources, imports)
    return dict(ok=True, character=package.id, version=package.version, id=args.action, **({} if remove else dict(title=report["title"])))


def chain(args):
    """chain: with --check the proposal's problems and graph changes, else the package rebuilt with it, published as rename publishes."""
    library = Library(args.library)
    package = find(library, args.character)
    try: proposal = read_json(args.proposal)
    except PackageError as error: fail("bad_proposal", error)
    chain_edit = motion_import(".chain_edit")
    if args.check: return chain_edit.check(package, proposal)
    with import_lock(library) as stages:
        stage = stages / package.id
        built_from = package.key_text
        try:
            staged = on_stage(package, stage)
            # The proposal names the installed package's key; the staged copy has its own.
            if isinstance(proposal, dict) and proposal.get("package_key") == built_from:
                proposal = dict(proposal, package_key=staged.key_text)
            try: chain_edit.chain_package(staged, stage, proposal)
            except chain_edit.Refused as error:
                reason = error.problems[0]["reason"]
                fail(reason if reason in ("stale", "bad_proposal") else "chain_refused", json.dumps(error.problems, ensure_ascii=False))
            library.publish_overlay(package.id, stage, built_from=built_from)
        finally:
            shutil.rmtree(stage, ignore_errors=True)
    return dict(ok=True, character=package.id, version=package.version)


def probe(args):
    try: return dict(ok=True, **motion_import(".pipeline").probe_file(args.source, args.format, args.take))
    except ValueError as error: source_failure(error)


def list_motions(args):
    """The current package's imported motions still in its action menu, in menu order; the index only supplies created_at."""
    library = Library(args.library)
    package = find(library, args.character)
    reports = {}
    take = motion_import(".take")
    for path in sorted((package.root / "provenance").glob("*.json"), key=lambda p: p.name):
        report = read_json(path)
        if report.get("schema") == take.VMD_SCHEMA:
            reports[report["action"]] = dict(clip=report["clip"], format="vmd", has_bgm=report["bgm"] is not None, warnings=[])
        elif report.get("schema") == take.RESULT_SCHEMA:
            reports[report["action"]["id"]] = dict(clip=report["action"]["clip"], format=report["format"],
                                                   has_bgm=report["tracks"]["audio"] is not None, warnings=report["warnings"])
    imports = library.read_imports(package.id, "motion")
    created = {}
    for entry in imports["imports"]:
        if entry["removed_at"] is None: created.setdefault(entry["action"], entry["created_at"])
    for entry in load_mmd(library)["entries"]:
        if entry["removed_at"] is None: created.setdefault(entry["id"], entry["created_at"])
    rows = read_json(pack_folder(package)[1] / "animation/actions.json")["actions"]
    motions = [dict(id=row["id"], clip=reports[row["id"]]["clip"], title=row["name"], format=reports[row["id"]]["format"],
                    duration_s=row["duration"], has_bgm=reports[row["id"]]["has_bgm"], created_at=created.get(row["id"]),
                    warnings=reports[row["id"]]["warnings"]) for row in rows if row["id"] in reports]
    return dict(ok=True, character=package.id, version=package.version, motions=motions)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("import")
    for name in ("library", "source"): sub.add_argument("--" + name, type=Path, required=True)
    sub.add_argument("--character", required=True)
    sub.add_argument("--bgm", type=Path); sub.add_argument("--title")
    # The importer, not argparse, refuses a format it does not know, so that reports unsupported_format.
    sub.add_argument("--format", default="auto"); sub.add_argument("--take", type=int, default=0)
    sub.add_argument("--bgm-start", type=float); sub.add_argument("--no-foot-lock", action="store_true")
    sub.add_argument("--bone-map", type=Path); sub.add_argument("--extra", type=Path, action="append", default=[])
    sub.add_argument("--morph", type=Path); sub.add_argument("--camera", type=Path)
    sub.add_argument("--project"); sub.add_argument("--role")
    sub = commands.add_parser("mmd-scan")
    for name in ("source", "unpack-to"): sub.add_argument("--" + name, type=Path, required=True)
    sub.add_argument("--extra", type=Path, action="append", default=[])
    sub = commands.add_parser("mmd-media")
    sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--character", required=True); sub.add_argument("--action", required=True)
    music = sub.add_mutually_exclusive_group(required=True)
    music.add_argument("--bgm", type=Path); music.add_argument("--no-bgm", action="store_true")
    sub.add_argument("--bgm-start", type=float)
    sub = commands.add_parser("probe")
    sub.add_argument("--source", type=Path, required=True)
    sub.add_argument("--format", default="auto"); sub.add_argument("--take", type=int, default=0)
    sub = commands.add_parser("list")
    sub.add_argument("--library", type=Path, required=True); sub.add_argument("--character", required=True)
    sub = commands.add_parser("mmd-list")
    sub.add_argument("--library", type=Path, required=True)
    sub = commands.add_parser("mmd-detail")
    sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--character", required=True); sub.add_argument("--action", required=True)
    sub = commands.add_parser("mmd-sync")
    sub.add_argument("--library", type=Path, required=True)
    sub.add_argument("--character", required=True)
    for command in ("rename", "remove"):
        sub = commands.add_parser(command)
        sub.add_argument("--library", type=Path, required=True)
        sub.add_argument("--character", required=True); sub.add_argument("--action", required=True)
        if command == "rename": sub.add_argument("--title", required=True)
    sub = commands.add_parser("chain")
    for name in ("library", "proposal"): sub.add_argument("--" + name, type=Path, required=True)
    sub.add_argument("--character", required=True); sub.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        print(json.dumps({"import": run, "probe": probe, "list": list_motions, "rename": lambda a: edit(a, False),
                          "remove": lambda a: edit(a, True), "chain": chain, "mmd-sync": mmd_sync, "mmd-list": mmd_list,
                          "mmd-detail": mmd_detail, "mmd-scan": mmd_scan, "mmd-media": mmd_media}[args.command](args), ensure_ascii=False))
        return 0
    except Failure as error: reason, detail = error.reason, str(error)
    except Exception as error: reason, detail = "internal", "%s: %s" % (type(error).__name__, error)
    print(json.dumps(dict(ok=False, reason=reason, detail=detail), ensure_ascii=False), file=sys.stderr)
    return 2


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
