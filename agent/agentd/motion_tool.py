"""Import, list, rename and remove one character's motions and keep the shared MMD
library; the shell runs it by script path. Each edit but a new name publishes the character rebuilt with it.

On success stdout ends with one JSON result line; import, mmd-media and mmd-sync first emit progress lines. On failure
the last stderr line is {"ok": false, "reason", "detail"}.
"""
import argparse
from concurrent.futures import ProcessPoolExecutor
import contextlib
import datetime
import filecmp
import functools
import importlib
import json
import math
import multiprocessing
import os
from pathlib import Path
import shutil
import stat
import struct
import sys
import tempfile
import threading

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character_library import LAST, Library, PackageError, _plain_entry, link, package_failure, read_json, write_json
from infra.platform import lower_priority, plain_path
from motion.mmd_songs import scan
from motion.zip_import import AUDIO, Failure, classify, extract, fail, placed
from resource_store import clone_or_copy

# The host refuses a character with more action rows, or more motion media tracks, than these.
HOST_ROWS = 192
HOST_TRACKS = 128
SOURCE_REASONS = ("unsupported_format", "bad_source", "bad_vmd", "vmd_incomplete", "vmd_old", "no_animation", "unmapped_skeleton", "too_long",
                  "music_unreadable", "music_format", "music_too_large", "music_decoder")
VMD_STAGES = (("read", .05), ("sample", .05), ("retarget", .35), ("write", .3), ("publish", .25))
TAKE_STAGES = (("read", .05), ("retarget", .45), ("write", .3), ("publish", .2))
MEDIA_STAGES = (("read", .05), ("write", .6), ("publish", .35))
SYNC_ENTRIES = .85
# Dances baked at the same time, about 400 MB each, and dances a sync bakes before it publishes them.
BAKERS = 4
SYNC_BATCH = 20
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


def vmd_reports(package):
    read = motion_import(".take").read_report
    return {report["action"]["id"]: report for report in map(read, (package.root / "provenance").glob("vmd-*.json"))}


def animation_rows(package): return read_json(pack_folder(package)[1] / "animation/actions.json")["actions"]


def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def room(package, adding=0):
    """Refuses a motion for which package has no room beside `adding` others."""
    _, pack = pack_folder(package)
    rows = sum(len(read_json(pack / section / "actions.json")["actions"]) for section in ("animation", "interaction"))
    if rows + adding >= HOST_ROWS: fail("too_many_actions", "%s already has %d action rows; the host loads at most %d" % (package.id, rows, HOST_ROWS))
    media = pack / "animation/motion-media.json"
    tracks = len(read_json(media)["tracks"]) if media.exists() else 0
    if tracks + adding >= HOST_TRACKS: fail("too_many_media", "%s already has %d motion media tracks; the host loads at most %d" % (package.id, tracks, HOST_TRACKS))


def precheck(package, source, take=0):
    runtime, _ = pack_folder(package)
    try: fmt = motion_import(".formats").detect(source)
    except ValueError as error: fail("unsupported_format", error)
    if fmt == "vmd":
        try: seconds = vmd_info(source)["frames"] / 30
        except ValueError as error: source_failure(error, "bad_vmd")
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


def unexpected(error):
    """(reason, detail) of an error that is no Failure."""
    code = package_failure(error)[0]
    return code if code in ("disk_full", "file_in_use") else "internal", "%s: %s" % (type(error).__name__, error)


def on_stage(package, stage):
    shutil.rmtree(stage, ignore_errors=True)
    # What the dances' size is in, and what nothing here writes over: where the volume makes no clones, a copy of them takes seconds.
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


def vmd_info(path): return content_module("import_vmd").vmd_info(path)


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


@contextlib.contextmanager
def recorded(library, package, action, has):
    """Around a publication and the import records its body writes before it, so a tool killed between the two leaves none that is wrong
    for good. A publication that fails puts the records back unless package has action (has) or lacks it as it was to."""
    files = (library.import_index(package.id, "motion"), library.root / "mmd-library/index.json")
    before = [read_json(path) if path.exists() else None for path in files]
    try: yield
    except Exception:
        try: made = any(row["id"] == action for row in animation_rows(library.package(package.id))) == has
        except (PackageError, OSError): made = False
        if not made:
            for path, was in zip(files, before):
                if was is not None: write_json(path, was)
                else: path.unlink(missing_ok=True)
        raise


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
    # The library's own lock, held while an overlay is published, not that of staging: an import or sync takes minutes.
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


def bake(package, dance, scratch, progress=None):
    """What install takes of dance, {source, morph, camera, bgm, bgm_start, title, foot_lock, identity}, or the (reason, detail) of its failure."""
    try:
        precheck(package, dance["source"])
        try:
            return content_module("import_vmd").bake_motion(package, dance["source"], scratch, title=dance["title"], bgm=dance["bgm"],
                bgm_start=dance["bgm_start"], foot_ik=dance["foot_lock"], camera=dance["camera"], morph_vmd=dance["morph"],
                identity=dance["identity"], progress=progress)
        except ValueError as error: source_failure(error)
    except Failure as error: return error.reason, str(error)
    except Exception as error: return unexpected(error)


def baker(root, character):
    global baking
    lower_priority()
    # The pool's workers wait for work for ever when the tool dies.
    threading.Thread(target=lambda: (multiprocessing.parent_process().join(), os._exit(1)), daemon=True).start()
    baking = find(Library(root), character)


def bake_here(dance, scratch): return bake(baking, dance, scratch)


def bakes(library, package, dances, scratch, progress):
    """bake of each of dances in order, several at a time; progress(stage, fraction) is told of a single one."""
    workers = min(BAKERS, (os.cpu_count() or 2) // 2, len(dances))
    if workers < 2:
        for dance in dances: yield bake(package, dance, scratch, progress if len(dances) == 1 else None)
        return
    with ProcessPoolExecutor(workers, multiprocessing.get_context("spawn"), baker, (library.root, package.id)) as pool:
        yield from pool.map(bake_here, dances, [scratch] * len(dances))


def install(staged, stage, baked):
    try: report = content_module("import_vmd").install_motion(staged, stage, baked)
    except ValueError as error: source_failure(error)
    return {key: report[key] for key in ("format", "action", "source", "tracks", "warnings")}


def sync_edits(library, package, stages, doc, result):
    """Takes the removed dances from package and gives its others the library's music."""
    rows, reports = mmd_rows(package), vmd_reports(package)
    live = {entry["id"]: entry for entry in doc["entries"] if entry["removed_at"] is None}
    known = {entry["id"] for entry in doc["entries"]}
    gone = [action for action in rows if action not in live and (action in known or not doc["unread"])]
    changed = [action for action in rows if action in live and music_changed(reports[action], live[action])]
    if not gone and not changed: return
    built_from, current = package.key_text, package
    for n, action in enumerate(gone + changed):
        entry = live.get(action)
        output = stages / str(n)
        try:
            staged = on_stage(current, output)
            motion_import(".edit").edit_package(staged, output, action=action, **({} if entry is None else dict(music=dict(
                source=entry_paths(library, entry)["bgm"], start=entry["bgm"]["offset_s"] if entry["bgm"] else None))))
        except PackageError as error: missed(package, entry, action, (str(error).split(":")[0], str(error)), result); continue
        current = staged
        if entry is not None: entry["failures"].pop(package.id, None)
        result["removed" if entry is None else "music"].append(action)
    if current is not package: published(library, package, current, doc, built_from, bool(result["removed"]))


def missed(package, entry, action, failure, result):
    reason, detail = failure
    if entry is not None: entry["failures"][package.id] = dict(reason=reason, detail=detail, package_key=package.key_text)
    result["failed"].append(dict(id=action, reason=reason, detail=detail))


def published(library, package, staged, doc, built_from, removed=False):
    """Publishes a sync's stage; the failures it noted before are of the new package too, but those that more room may end."""
    after = library.publish_overlay(package.id, staged.overlay, built_from=built_from, undo=LAST)
    for entry in doc["entries"]:
        failure = entry["failures"].get(package.id)
        if failure is not None and failure["package_key"] == built_from and \
                not (removed and failure["reason"] in ("too_many_actions", "too_many_media")):
            failure["package_key"] = after.key_text


def mmd_sync(args):
    library = Library(args.library)
    package = find(library, args.character)
    result = dict(ok=True, character=package.id, version=package.version, baked=[], music=[], removed=[], failed=[])
    doc = load_mmd(library)
    waiting = lambda package, rows: [entry for entry in doc["entries"] if entry["removed_at"] is None and entry["id"] not in rows
                                     and entry["failures"].get(package.id, {}).get("package_key") != package.key_text]
    bar = Progress(total=len(waiting(package, mmd_rows(package))), done=0); bar.show("read", 0)
    def step(change):
        """change with the list and package as they are now, and the list saved after it: the lock is free between the steps."""
        nonlocal doc, package
        with library.staging() as stages:
            doc, package = load_mmd(library), find(library, args.character)
            original = json.dumps(doc, sort_keys=True)
            more = change(stages)
            if json.dumps(doc, sort_keys=True) != original: save_mmd(library, doc)
        return more
    def bake_some(stages):
        rows = mmd_rows(package)
        entries = waiting(package, rows)[:SYNC_BATCH]
        if not entries: return False
        built_from, staged, made = package.key_text, on_stage(package, stages / "overlay"), 0
        for n in range(len(entries)):
            try: room(package, n)
            except Failure as error:
                full = error.reason, str(error)
                for left in waiting(package, rows)[n:]: missed(package, left, left["id"], full, result)
                entries = entries[:n]
                break
        dances = [dict(entry_paths(library, entry), title=entry["title"], foot_lock=entry["foot_lock"], identity=entry["id"][len("mmd_"):],
                       bgm_start=entry["bgm"]["offset_s"] if entry["bgm"] else None) for entry in entries]
        for entry, baked in zip(entries, bakes(library, package, dances, stages, None)):
            try:
                if isinstance(baked, tuple): raise Failure(*baked)
                install(staged, staged.overlay, baked)
            except Failure as error: missed(package, entry, entry["id"], (error.reason, str(error)), result)
            else: entry["failures"].pop(package.id, None); result["baked"].append(entry["id"]); made += 1
            bar.counts["done"] += 1; bar.show("retarget", bar.counts["done"] / max(bar.counts["total"], bar.counts["done"]))
        if made: published(library, package, staged, doc, built_from)
        return True
    step(lambda stages: sync_edits(library, package, stages, doc, result))
    while step(bake_some): pass
    bar.show("publish", 1)
    return result


def add_dances(library, package, dances, bar, same_change=False):
    """Adds dances, each {source, morph, camera, bgm, bgm_start, title, project, role}, to the library and package in one
    publication; per dance its import result, or the (reason, detail) of its failure."""
    progress = bar.span(VMD_STAGES)
    take, copy, taken_names = motion_import(".take"), content_module("package_copy"), content_module("import_vmd").taken_names
    results, records = [None] * len(dances), []
    with library.staging() as stages, library.remembered(package) as undo:
        built_from = package.key_text
        shared = load_mmd(library)
        sources = library.root / "mmd-library/sources"; sources.mkdir(parents=True, exist_ok=True)
        try:
            progress("read", 1)
            present = taken_names(package)
            taken = {e["id"].casefold() for e in shared["entries"]} | present
            held = present.union(*(taken_names(p) for p in library.packages() if p.render_enabled))
            free = lambda s: ("mmd_" + s).casefold() not in held and ("imported_vmd_" + s).casefold() not in held
            jobs, asked = {}, []
            for n, dance in enumerate(dances):
                try:
                    room(package, len(jobs))
                    bgm, start = dance["bgm"], dance["bgm_start"] if dance["bgm"] else None
                    # Copied before the bakes: two files of the batch may ask for one name.
                    files = {key: dance[key] and keep(dance[key], sources) for key in (*VMD_INPUTS, "bgm")}
                    given = dict({key: files[key] for key in VMD_INPUTS}, bgm=(files["bgm"], start) if bgm else None, foot_lock=True)
                    alike = [e for e in shared["entries"] if inputs_of(e, VMD_INPUTS) == given]
                    same = next((e for e in alike if e["removed_at"] is None), None)
                    if given in asked or same is not None and same["id"].casefold() in present:
                        fail("already_imported", "%s already has %s" % (package.id, dance["source"].name if same is None else same["id"]))
                    if same is None: same = next((e for e in alike if free(e["id"][len("mmd_"):])), None)
                    identity = same["id"][len("mmd_"):] if same is not None else copy.unique(copy.slug(dance["source"].stem, "vmd"),
                        lambda s: ("mmd_" + s).casefold() in taken or ("imported_vmd_" + s).casefold() in taken)
                    # The bake names its music as the library keeps it.
                    jobs[n] = dict(dance, bgm=sources / files["bgm"] if bgm else None, bgm_start=start, foot_lock=True, identity=identity, files=files)
                    asked.append(given); taken.add(("mmd_" + identity).casefold())
                except Failure as error: results[n] = error.reason, str(error)
            stage = stages / "overlay"
            staged = on_stage(package, stage)
            bar.counts.update(total=len(jobs), done=0)
            for n, baked in zip(jobs, bakes(library, package, list(jobs.values()), stages, progress)):
                dance = dances[n]
                try:
                    if isinstance(baked, tuple): raise Failure(*baked)
                    if len(jobs) == 1: progress("write", 0)
                    parts = install(staged, stage, baked)
                except Failure as error: results[n] = error.reason, str(error)
                else:
                    kept = {key: dance[key] and dict(file=file, name=dance[key].name) for key, file in jobs[n]["files"].items()}
                    records.append(dict(id=parts["action"]["id"], title=dance["title"], duration_s=parts["action"]["duration_s"], created_at=now(),
                        removed_at=None, **dict(kept, bgm=kept["bgm"] and dict(kept["bgm"], offset_s=jobs[n]["bgm_start"])), foot_lock=True,
                        has_face=parts["tracks"]["face"] is not None,
                        project=dict(title=dance["project"], role=dance["role"], place_frame=placed(dance["source"])[1]) if dance["project"] is not None else None,
                        failures={}))
                    results[n] = take.build_result(character=package.id, version=package.version, created_at=records[-1]["created_at"], **parts)
                bar.counts["done"] += 1
                if len(jobs) > 1: bar.show("retarget", SYNC_ENTRIES * bar.counts["done"] / len(jobs))
            if records:
                progress("publish", 0)
                with recorded(library, package, records[0]["id"], True):
                    for record in records:
                        entry = live_entry(shared, record["id"])
                        if entry is None: shared["entries"] = [e for e in shared["entries"] if e["id"] != record["id"]] + [record]
                        else: entry["failures"].pop(package.id, None)
                    save_mmd(library, shared)
                    library.publish_overlay(package.id, stage, built_from=built_from, undo=LAST if same_change else undo)
        # The files of a dance that failed.
        finally: reclaim_mmd(sources, load_mmd(library))
    if records: progress("publish", 1)
    return results


def mmd_import(args):
    """Imports the dances of the JSON file --plan: [{source, morph, camera, bgm, bgm_start, title, project, role}]."""
    library = Library(args.library)
    paths = ("source", "morph", "camera", "bgm")
    dances = [dict(row, **{key: Path(row[key]) if row[key] is not None else None for key in paths}) for row in json.loads(args.plan.read_text("utf-8"))]
    bar = Progress(); bar.show("read", 0)
    results = add_dances(library, find(library, args.character), dances, bar, args.same_change)
    return dict(ok=True, results=[dict(ok=False, reason=r[0], detail=r[1]) if isinstance(r, tuple) else r for r in results])


def run(args):
    finite(args.bgm_start)
    bar = Progress(); bar.show("read", 0)
    library = Library(args.library)
    package = find(library, args.character)
    zipped = args.source.suffix.lower() == ".zip"
    title = args.title or args.source.stem
    with tempfile.TemporaryDirectory(prefix="agentic-complex-import-") as scratch:
        files = extract(args.source, Path(scratch) / "inputs") if zipped else [args.source]
        body, morph, camera, bgm, bgm_start, ignored = inputs(args, [*files, *args.extra])
        room(package)
        fmt = precheck(package, body, args.take)
        if fmt == "vmd":
            [result] = add_dances(library, package, [dict(source=body, morph=morph, camera=camera, bgm=bgm, bgm_start=bgm_start, title=title,
                                                          project=args.project, role=args.role)], bar, args.same_change)
            if isinstance(result, tuple): fail(*result)
            return dict(result, warnings=result["warnings"] + ignored)
        if fmt in ("gltf", "vrma"):
            glb = Path(scratch) / "glb"; glb.mkdir()
            try: body = motion_import(".gltf").packed(body, glb)
            except ValueError as error: source_failure(error)
        if bgm:
            try: content_module("import_vmd").check_music(bgm)
            except ValueError as error: source_failure(error, "music_unreadable")
        return add_take(args, library, package, bar, fmt, body, morph, camera, bgm, bgm_start, title, ignored)


def add_take(args, library, package, bar, fmt, body, morph, camera, bgm, bgm_start, title, ignored):
    zipped = args.source.suffix.lower() == ".zip"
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
        if any(e["removed_at"] is None and e["action"] in present and inputs_of(e, TAKE_INPUTS) == given for e in imports["imports"]):
            fail("already_imported", "%s already has an import of %s" % (package.id, body.name))
        waiting = {e["was"]: inputs_of(e, TAKE_INPUTS) == given for e in imports["imports"] if e["action"] is None and e.get("was")}
        identity = next((was.removeprefix(fmt + "_") for was, mine in waiting.items() if mine), None)
        reserved = [was for was, mine in waiting.items() if not mine]
        staged = on_stage(package, stage)
        try:
            parts = motion_import(".pipeline").import_file(
                staged, body, fmt, stage, take=args.take, title=title, bgm=bgm, bgm_start=bgm_start,
                camera=camera, morph=morph, progress=progress, identity=identity, reserved=reserved)
        except ValueError as error:
            if "motion_already_imported" in str(error): fail("already_imported", error)
            source_failure(error)
        progress("publish", 0)
        kept = lambda path: dict(file=keep(path, sources), name=path.name) if path else None
        created = now()
        record = dict(action=parts["action"]["id"], clip=parts["action"]["clip"], format=parts["format"], title=title,
                      source=kept(body), take=args.take, foot_lock=True,
                      bgm=dict(kept(bgm), offset_s=bgm_start) if bgm else None,
                      zip=kept(args.source) if zipped else None,
                      created_at=created, removed_at=None)
        with recorded(library, package, parts["action"]["id"], True):
            # One of the same inputs waited for a package that can take it; one of the same name was never published.
            imports["imports"] = [e for e in imports["imports"] if inputs_of(e, TAKE_INPUTS) != given and e["action"] != record["action"]] + [record]
            write_json(sources / "imports.json", imports)
            library.publish_overlay(package.id, stage, built_from=built_from, undo=LAST if args.same_change else undo)
    progress("publish", 1)
    return take.build_result(character=package.id, version=package.version, created_at=created,
                             **dict(parts, warnings=parts["warnings"] + ignored))


def mmd_scan(args):
    return dict(ok=True, **scan([args.source.resolve(), *(extra.resolve() for extra in args.extra)], args.unpack_to.resolve(), vmd_info))


def mmd_media(args):
    finite(args.bgm_start)
    bgm = music(args.bgm)
    progress = Progress().span(MEDIA_STAGES); progress("read", 0)
    library = Library(args.library)
    package = find(library, args.character)
    with library.staging() as stages:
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
                    source_failure(error, "internal")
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
    """Delete the copies of motions and dances no record names, which a killed import leaves; the caller holds the lock of Library.staging."""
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
    with library.staging():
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
    with library.staging() as stages:
        shared = load_mmd(library)
        entry = live_entry(shared, args.action)
        if entry is not None and not any(row["id"] == args.action for row in animation_rows(package)):
            with publishing(library, package, stages, args.same_change): pass  # for undo
            entry["removed_at"] = now(); save_mmd(library, shared)
            return result
        index = library.import_index(package.id, "motion")
        imports = read_json(index) if index.exists() else None
        with recorded(library, package, args.action, False), publishing(library, package, stages, args.same_change) as (staged, stage):
            try: motion_import(".edit").edit_package(staged, stage, action=args.action)
            except PackageError as error:
                if str(error) in ("unknown_action", "not_imported", "outside_package"): fail(str(error), error)
                raise
            if entry is not None: entry["removed_at"] = now(); write_json(library.root / "mmd-library/index.json", shared)
            if imports is not None:
                imports["imports"] = [e for e in imports["imports"] if e["action"] != args.action]
                imports.get("titles", {}).pop(args.action, None)
                write_json(index, imports)
        # Only now: a publication that failed needs the files again.
        if entry is not None: reclaim_mmd(library.root / "mmd-library/sources", shared)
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
    same_change(command("mmd-import", "library", "plan"))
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
        print(json.dumps({"import": run, "mmd-import": mmd_import, "list": list_motions, "rename": rename, "remove": remove,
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
