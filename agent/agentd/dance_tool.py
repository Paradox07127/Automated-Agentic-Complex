"""The songs of the MMD library, which every character dances and which are none of her motions; the shell runs it by script path.

mmd-library/
  index.json                      the songs, and those deleted
  sources/                        each song's files once: the VMDs gzipped, the music and the vocal as they came, a stage's model and pictures as one ZIP, the lyrics as motion.lyrics reads them
  fits/                           how each character's helper bones follow her body, learnt again when it is gone
  cache/<song>/music.wav          what the renderers read (hc_dance.h), the vocal mixed into the music; any song's folder can go and is made again when it is played
  cache/<song>/stage.acstage      the stage behind the dance, for the renderers (import_stage); text that says why when it cannot be made
  cache/<song>/<character>@<ms>.<BAKE>/  her bake, <ms> the time of her package file; failed.json there says why there is none

An import, an edit or a bake changes no character package. On success stdout ends with one JSON result line, after the progress lines of
import, bake, detail and media. On failure the last stderr line is {"ok": false, "reason", "detail"}.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
import datetime
import gzip
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
import zipfile
import zlib

AGENTD = Path(__file__).resolve().parent
sys.path.insert(0, str(AGENTD))  # -I leaves the script's folder off the path
from character_library import DAMAGE, UNDO_S, Library, PackageError, need_space, read_json, write_json
from fsutil import replace
from infra.platform import font_folders, lower_priority, plain_path
from motion import lyrics
from motion.mmd_songs import scan
from motion.zip_import import Failure, fail, placed
from motion_tool import MAX_TITLE, Progress, content_module, find, motion_import, music, now, source_failure, tool_main, unexpected
from resource_store import clone_or_copy, digest

SCHEMA = "endfield-mmd-library/v2"
INPUTS = ("source", "morph", "camera")
TRACKS = ("bgm", "vocal")  # a vocal lies over a bgm only; a row without the field has none
FILES = INPUTS + TRACKS
KEPT = (*FILES, "stage", "lyrics")
# What a file just chosen has of what `media` changes.
PLACED = dict(bgm=dict(offset_s=None), vocal=dict(offset_s=None, volume=1), lyrics=dict(offset_s=None, shown=True))
FIELDS = {"id", "title", "duration_s", "created_at", "removed_at", *INPUTS, "bgm", "foot_lock", "has_face", "project"}
BAKE_STAGES = (("read", .05), ("sample", .1), ("retarget", .1), ("follow", .35), ("write", .3), ("music", .05), ("stage", .05))
BAKE = 9  # add 1 here and in dances.ts when a dance bakes to something else, and every song is made again when it is next played
PACKED_PICTURES = (b"\x89PNG", b"\xff\xd8")  # deflating a PNG or JPEG again saves nothing
READERS = 4  # files read, checked and packed at the same time
STALE_S = 3600  # a folder a bake left that long ago is of one that was killed
BINS_S = 20  # slices of the lanes in a second
MARKS = 200


def folder_of(library): return library.root / "mmd-library"


def locked(library): return library._locked(name=".mmd-lock")


def load(library):
    """The index; `unread` holds the rows that lack a field, which no command shows, changes or drops."""
    path = folder_of(library) / "index.json"
    doc = read_json(path) if path.exists() else dict(schema=SCHEMA, entries=[])
    rows = doc["entries"] + doc.get("unread", [])
    doc["entries"], doc["unread"] = [], []
    for row in rows:
        readable = isinstance(row, dict) and FIELDS <= row.keys()
        if readable: row.update({key: row.get(key) for key in ("vocal", "stage", "lyrics")}, use_camera=row.get("use_camera", True),
                                trim=row.get("trim"), face_weight=row.get("face_weight", 1), marks=row.get("marks", []))
        doc["entries" if readable else "unread"].append(row)
    if doc["unread"]: print("mmd-library: %d entries cannot be read" % len(doc["unread"]), file=sys.stderr)
    return doc


def save(library, doc):
    write_json(folder_of(library) / "index.json", doc)
    reclaim(library, doc)


def kept(entry):
    """Whether the files of entry stay: those of a deleted song for as long as it can be put back."""
    return entry["removed_at"] is None or time.time() - datetime.datetime.fromisoformat(entry["removed_at"]).timestamp() < UNDO_S


def reclaim(library, doc):
    """Delete the source files no song names; one in use stays until the next time. The caller holds the lock."""
    sources = folder_of(library) / "sources"
    # Nobody knows which files an unread row keeps.
    if doc["unread"] or not sources.is_dir(): return
    live = {file for entry in doc["entries"] if kept(entry) for key in KEPT if entry[key] is not None for file in (entry[key]["file"], *entry[key].get("fonts", ()))}
    for path in sources.iterdir():
        if path.name not in live and path.is_file():
            with contextlib.suppress(OSError): path.unlink()


def live(doc, action):
    entry = next((e for e in doc["entries"] if e["id"] == action and e["removed_at"] is None), None)
    if entry is None: fail("unknown_action", action + " is not in the MMD library")
    return entry


def packed(path):
    """(the name the library keeps the file path under, the bytes to write or None for a copy of it): one file of one content."""
    suffix = path.suffix.lower()
    if suffix == ".vmd":
        data = path.read_bytes()
        return hashlib.sha256(data).hexdigest()[:24] + ".vmd.gz", gzip.compress(data, 6, mtime=0)
    return digest(path)[:24] + suffix, None


def packed_lyrics(path):
    """packed for the lyrics of the file path, the files of the fonts they name, and the names nobody has: an ASS file stays as it is."""
    try: read = lyrics.read(path)
    except ValueError as error: fail("bad_lyrics", error)
    script = isinstance(read, str); data = (read if script else json.dumps(read, ensure_ascii=False)).encode()
    names = lyrics.script_fonts(read) if script else {}
    fonts = lyrics.font_files(names, lyrics.beside(path)) if names else []
    if names: fonts += lyrics.font_files(names, (file for folder in font_folders() for file in folder.rglob("*")))
    # Such a file may carry fonts itself.
    missing = [] if script and re.search(r"^\[Fonts\]", read, re.I | re.M) else sorted(names.values())
    return (hashlib.sha256(data).hexdigest()[:24] + (".ass" if script else ".json"), data), fonts, missing


def keep_lyrics(library, path, words):
    """Keeps what packed_lyrics gives for the file path; what its song has of it."""
    file, fonts, _ = words
    return dict(file=keep(library, path, file), name=path.name, fonts=[keep(library, font, packed(font)) for font in fonts])


def keep(library, path, file):
    name, data = file
    sources = folder_of(library) / "sources"; sources.mkdir(parents=True, exist_ok=True)
    if (sources / name).exists(): return name
    partial = sources / (name + ".partial"); partial.unlink(missing_ok=True)
    need_space(sources, path.stat().st_size if data is None else len(data))
    try:
        if data is None: clone_or_copy(path, partial)
        else: partial.write_bytes(data)
        os.replace(partial, sources / name)
    finally: partial.unlink(missing_ok=True)
    return name


def packed_stage(path, model, scratch):
    """(the stage `model` of the PMX file, folder or ZIP path as one ZIP in the folder scratch, named as the library keeps it: one file for
    one stage, whatever it came in; the pictures it goes without, as import_stage names them)."""
    sha, partial, left_out = hashlib.sha256(), scratch / (os.urandom(6).hex() + ".zip"), []
    try:
        stage = content_module("import_stage"); files, _ = stage.opened(path, model)
        with zipfile.ZipFile(partial, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
            for name, data in stage.own_files(files, model, left_out):
                sha.update(name.encode() + b"\0" + hashlib.sha256(data).digest())
                archive.writestr(name, data, zipfile.ZIP_STORED if data.startswith(PACKED_PICTURES) else None)
    except ValueError as error: fail("bad_stage", error)
    return partial.replace(scratch / (sha.hexdigest()[:24] + ".zip")), left_out


def stage_name(model): return model.replace("\\", "/").split("/")[-1]


def checked_music(path):
    music(path)
    try: content_module("import_vmd").check_music(path)
    except ValueError as error: source_failure(error, "music_unreadable")


def checked(dance, scratch):
    """What dance_info says of the files of dance and how the library keeps them, or the (reason, detail) why it takes none. Its face
    files become one, made in the folder scratch."""
    try:
        faces = dance["morph"]
        dance["face_name"] = " + ".join(path.name for path in faces) or None
        try:
            dance["morph"] = content_module("import_vmd").merged_vmd(faces, scratch / (os.urandom(6).hex() + ".vmd")) if len(faces) > 1 else faces[0] if faces else None
            info = content_module("import_vmd").dance_info(dance["source"], dance["morph"], dance["camera"])
        except ValueError as error: source_failure(error, "bad_vmd")
        limit = motion_import(".take").MAX_SECONDS
        if info["seconds"] > limit: fail("too_long", "the motion lasts %.1f s; at most %d s" % (info["seconds"], limit))
        if info["seconds"] <= 0: fail("bad_vmd", "the motion has a single frame")
        for key in TRACKS:
            if dance[key]: checked_music(dance[key])
        return dict(info, files={key: dance[key] and packed(dance[key]) for key in FILES}, lyrics=dance["lyrics"] and packed_lyrics(dance["lyrics"]))
    except Failure as error: return error.reason, str(error)
    except OSError as error: return unexpected(error)


def song_key(entry):
    music, vocal, text = (entry[key] for key in PLACED)
    return (tuple(entry[key] and entry[key]["file"] for key in INPUTS), music and (music["file"], music["offset_s"] or 0),
            vocal and (vocal["file"], vocal["offset_s"] or 0, vocal["volume"]), entry["stage"] and entry["stage"]["file"], text and (text["file"], text["offset_s"] or 0))


def import_songs(args):
    """Takes in the dances of the JSON file --plan: [{source, morph: [face files], camera, bgm, bgm_start, vocal, vocal_start,
    vocal_volume, lyrics, lyrics_start, stage: {path, model} as `stages` names it, title, project, role}]; per dance its song, or why there is none. One whose stage
    does not read comes without it, and says why; one whose stage lacks pictures names them."""
    library = Library(args.library)
    dances = [dict(row, **{key: Path(row[key]) if row[key] is not None else None for key in ("source", "camera", *PLACED)}, morph=[Path(p) for p in row["morph"]],
                   stage=row["stage"] and (row["stage"]["path"], row["stage"]["model"])) for row in json.loads(args.plan.read_text("utf-8"))]
    copy = content_module("package_copy")
    bar, results = Progress(total=len(dances), done=0), []
    bar.show("read", 0)
    with tempfile.TemporaryDirectory(prefix="agentic-complex-dances-") as scratch, ThreadPoolExecutor(READERS) as pool, locked(library):
        stages, unread = {}, {}
        for path, model in {dance["stage"] for dance in dances if dance["stage"]}:
            try: stages[path, model] = packed_stage(Path(path), model, Path(scratch))
            except Failure as error: unread[path, model] = str(error)
        doc = load(library)
        taken = {row.get("id", "").casefold() for row in (*doc["entries"], *doc["unread"]) if isinstance(row, dict)}
        active, removed, added = {}, {}, {}
        for entry in doc["entries"]:
            index = active if entry["removed_at"] is None else removed
            index.setdefault(song_key(entry), entry["id"])
        for dance, info in zip(dances, pool.map(lambda dance: checked(dance, Path(scratch)), dances)):
            if isinstance(info, tuple): results.append(dict(ok=False, reason=info[0], detail=info[1]))
            else:
                files = {key: file and dict(file=file[0], name=dance["face_name"] if key == "morph" else dance[key].name) for key, file in info["files"].items()}
                words = info["lyrics"]
                files["lyrics"] = words and dict(PLACED["lyrics"], file=words[0][0], offset_s=dance["lyrics_start"])
                if files["bgm"]: files["bgm"]["offset_s"] = dance["bgm_start"]
                if files["vocal"]: files["vocal"].update(offset_s=dance["vocal_start"], volume=dance["vocal_volume"])
                pack, left_out = stages.get(dance["stage"], (None, []))
                files["stage"] = pack and dict(file=pack.name, name=stage_name(dance["stage"][1]))
                identity = song_key(files)
                if identity in active:
                    results.append(dict(ok=False, reason="already_imported", detail="the library has %s as %s" % (dance["source"].name, active[identity])))
                else:
                    # A song deleted before comes back as what the show list and the pages know it by.
                    action = removed.get(identity) or "mmd_" + copy.unique(copy.slug(dance["source"].stem, "vmd"), lambda s: ("mmd_" + s).casefold() in taken)
                    try:
                        for key, file in info["files"].items():
                            if file: keep(library, dance[key], file)
                        if words: files["lyrics"].update(keep_lyrics(library, dance["lyrics"], words))
                        if pack: keep(library, pack, (pack.name, None))
                    except (OSError, PackageError) as error:
                        reason, detail = unexpected(error)
                        results.append(dict(ok=False, reason=reason, detail=detail))
                        continue
                    project = dict(title=dance["project"], role=dance["role"], place_frame=placed(dance["source"])[1]) if dance["project"] is not None else None
                    entry = dict(files, id=action, title=dance["title"], duration_s=info["seconds"], created_at=now(), removed_at=None, foot_lock=True, use_camera=True, trim=None, face_weight=1, marks=[],
                                 ik_off=info["ik_off"], has_face=info["has_face"], project=project)
                    added[action] = entry
                    active[identity] = action
                    taken.add(action.casefold())
                    results.append(dict(ok=True, id=action, title=entry["title"], duration_s=entry["duration_s"], has_bgm=entry["bgm"] is not None,
                                        warnings=[] if info["whole"] else ["vmd_tail"], stage_error=unread.get(dance["stage"]), stage_left_out=left_out, fonts_missing=words[2] if words else []))
            bar.counts["done"] += 1; bar.show("read", bar.counts["done"] / len(dances))
        if added:
            doc["entries"] = [e for e in doc["entries"] if e["id"] not in added] + list(added.values())
            save(library, doc)
            for action in added: drop(folder_of(library) / "cache" / action)  # of a song deleted before, when its deletion could not
        else: reclaim(library, doc)  # what a song that failed had kept
    return dict(ok=True, results=results)


def bake_name(package): return "%s@%d.%d" % (package.id, package.path.stat().st_mtime_ns // 1_000_000, BAKE)


def learn_ik_off(library):
    """Gives each song of a library from before ik_off its own; one whose file is lost or damaged has False, one whose file cannot be read now none yet."""
    with locked(library), tempfile.TemporaryDirectory(prefix="agentic-complex-dances-") as scratch:
        doc = load(library)
        for entry in doc["entries"]:
            if "ik_off" in entry: continue
            try: entry["ik_off"] = content_module("import_vmd").foot_ik_off(unpacked(library, entry, "source", Path(scratch)))
            except (Failure, ValueError, OSError, EOFError, zlib.error) as error:
                print("mmd-library: the motion of %s cannot be read: %s" % (entry["id"], error), file=sys.stderr)
                if not isinstance(error, OSError) or isinstance(error, gzip.BadGzipFile): entry["ik_off"] = False
        save(library, doc)
    return doc


def list_songs(args):
    library = Library(args.library); doc = load(library)
    if any("ik_off" not in entry for entry in doc["entries"]): doc = learn_ik_off(library)
    names = {}
    for entry in library.snapshot()["characters"]:
        try: package = library.load_entry(entry)
        except DAMAGE: continue
        names[bake_name(package)] = package.id
    failed = {}
    for path in folder_of(library).glob("cache/*/*/failed.json"):
        if path.parent.name in names: failed.setdefault(path.parents[1].name, {})[names[path.parent.name]] = read_json(path)["reason"]
    entries = []
    for entry in sorted(doc["entries"], key=lambda e: e["created_at"]):
        if entry["removed_at"] is not None: continue
        project = entry["project"] or dict(title=None, role=None)
        track = lambda key: entry[key] and {k: v for k, v in entry[key].items() if k != "file"}
        entries.append(dict(id=entry["id"], title=entry["title"], duration_s=entry["duration_s"], bgm=track("bgm"), vocal=track("vocal"), stage=track("stage"), lyrics=entry["lyrics"],
                            has_camera=entry["camera"] is not None, use_camera=entry["use_camera"], ik_off=entry.get("ik_off", False),
                            foot_ik="file" if entry["foot_lock"] else "off", has_face=entry["has_face"], project=project["title"], role=project["role"],
                            trim=entry["trim"], face_weight=entry["face_weight"], marks=entry["marks"],
                            created_at=entry["created_at"], failed=failed.get(entry["id"], {})))
    return dict(ok=True, entries=entries)


def drop(path):
    """Delete the folder path as one step; False while a renderer has a file of it open, which Windows does not let go."""
    gone = path.parent / (".old-" + os.urandom(6).hex())
    try: os.rename(path, gone)
    except FileNotFoundError: return True
    except OSError: return False
    shutil.rmtree(gone, ignore_errors=True)
    return True


def trim(cache, limit, keeping):
    """Delete the songs played longest ago until the cache takes at most limit bytes; those of keeping stay."""
    songs = []
    for folder in cache.iterdir():
        try:
            if folder.name.startswith("."):
                if time.time() - folder.stat().st_mtime > STALE_S: shutil.rmtree(folder, ignore_errors=True)
            elif folder.is_dir(): songs.append((folder.stat().st_mtime, sum(p.stat().st_size for p in folder.rglob("*") if p.is_file()), folder))
        except OSError: continue  # another bake deletes it
    total = sum(size for _, size, _ in songs)
    for _, size, folder in sorted(songs):
        if total <= limit: return
        if folder.name not in keeping and drop(folder): total -= size


def unpacked(library, entry, key, scratch):
    """The file key of entry as it came, in scratch: other music for the song deletes what it had."""
    if entry[key] is None: return None
    path = folder_of(library) / "sources" / entry[key]["file"]
    if not path.is_file(): fail("no_source", "the library has lost %s" % entry[key]["name"])
    plain = scratch / (key + (".vmd" if path.suffix == ".gz" else path.suffix))
    if path.suffix == ".gz": plain.write_bytes(gzip.decompress(path.read_bytes()))
    else: clone_or_copy(path, plain)
    return plain


def make_music(entry, files, output, length):
    """The music.wav of entry's TRACKS, whose files are in files, for a dance of length seconds."""
    vocal = entry["vocal"]
    try: content_module("import_vmd").prepare_music(files["bgm"], output, entry["bgm"]["offset_s"] or 0, length, vocal and (files["vocal"], vocal["offset_s"] or 0, vocal["volume"]))
    except ValueError as error: source_failure(error, "music_unreadable")


def make_stage(library, entry, output, scratch):
    """The stage of entry for the renderers, made in the folder scratch. When it cannot be made, why takes its place in the file: the
    renderers dance without it, and the preview says that it does not show."""
    try: content_module("import_stage").write(unpacked(library, entry, "stage", scratch), output)
    except (Failure, ValueError) as error:
        print("mmd-library: the stage of %s: %s" % (entry["id"], error), file=sys.stderr)
        output.write_text(str(error), encoding="utf-8")


def place_stage(song, made, scratch):
    """Puts the file made, None for none, where the renderers read the stage of the folder song. On Windows a file that one of them reads can be
    moved, but neither replaced nor deleted."""
    with contextlib.suppress(FileNotFoundError): replace(song / "stage.acstage", scratch / "stage.old")
    if made: replace(made, song / "stage.acstage")


def played(entry):
    """What dance.json says of how the renderers play entry: the seconds she dances of it, and how much of its face she shows."""
    start, end = entry["trim"] or (0, 0)
    return {"from": start, "to": end, "face_weight": entry["face_weight"]}


def baked(library, package, action, limit, keeping=(), progress=lambda stage, fraction: None):
    """The folder the renderers read of the song action for package's character, made when there is none; the cache then takes at most limit
    bytes, but for this song and those of keeping."""
    cache = folder_of(library) / "cache"; cache.mkdir(parents=True, exist_ok=True)
    song = cache / action; folder = song / bake_name(package)
    if (folder / "dance.json").is_file():
        os.utime(song); return folder
    entry = live(load(library), action)
    with tempfile.TemporaryDirectory(prefix=".baking-", dir=cache, ignore_cleanup_errors=True) as temporary:
        made, scratch = Path(temporary) / "made", Path(temporary) / "sources"; made.mkdir(); scratch.mkdir()
        vmd = content_module("import_vmd")
        try:
            files = {key: unpacked(library, entry, key, scratch) for key in FILES}
            progress("read", 1)
            music, stage = song / "music.wav", song / "stage.acstage"
            made_music, made_stage = Path(temporary) / music.name, Path(temporary) / stage.name
            with ThreadPoolExecutor(1) as beside:
                staging = beside.submit(make_stage, library, entry, made_stage, scratch) if entry["stage"] and not stage.is_file() else None
                try: dance = vmd.bake_dance(package, made, action, files["source"], files["morph"], files["camera"], entry["foot_lock"], progress, fits=folder_of(library) / "fits")
                except KeyError as error: fail("missing_bones", "%s's rig cannot take MMD motion: %r" % (package.id, error))
                except ValueError as error: source_failure(error)
                if files["bgm"] and not music.is_file():
                    progress("music", 0)
                    make_music(entry, files, made_music, dance["length"])
                if staging:
                    progress("stage", 0)
                    staging.result()
        except Failure as error:
            with locked(library):
                now = live(load(library), action)
                if all(now[key] == entry[key] for key in (*TRACKS, "foot_lock")):
                    write_json(folder / "failed.json", dict(reason=error.reason, detail=str(error)))
                    raise
            return baked(library, package, action, limit, keeping, progress)  # as it is now
        size = sum(path.stat().st_size for path in (*made.iterdir(), made_music, made_stage) if path.is_file())
        trim(cache, limit - size, {action, *keeping})
        with locked(library):
            # Meanwhile the song may have got other music or another stage, or the cache may have let them go.
            now = live(load(library), action)
            fresh = (all(now[key] == entry[key] for key in (*TRACKS, "stage", "foot_lock")) and (not files["bgm"] or music.is_file() or made_music.is_file())
                     and (not entry["stage"] or stage.is_file() or made_stage.is_file()))
            if fresh:
                write_json(made / "dance.json", dict(dance, camera=dance["camera"] and now["use_camera"], music=files["bgm"] is not None, **played(now)))
                song.mkdir(exist_ok=True)
                # Her package before this one, or why the last bake failed.
                for old in song.glob(package.id + "@*"): drop(old)
                if made_music.is_file(): replace(made_music, music)
                if made_stage.is_file(): place_stage(song, made_stage, Path(temporary))
                os.rename(made, folder); os.utime(song)
    if not fresh: return baked(library, package, action, limit, keeping, progress)
    progress("stage", 1)
    return folder


def bake(args):
    if args.ahead: lower_priority()
    library = Library(args.library)
    folder = baked(library, find(library, args.character), args.action, args.limit, args.keep, Progress().span(BAKE_STAGES))
    return dict(ok=True, folder=plain_path(folder))


def trim_cache(args):
    cache = folder_of(Library(args.library)) / "cache"
    if cache.is_dir(): trim(cache, args.limit, args.keep)
    return dict(ok=True)


def face_lane(face, mids, mouth):
    """The largest weight at each of mids of the controls of the mouth, or of the others without the blink."""
    import numpy as np
    lane = np.zeros(len(mids))
    for curve in face["curves"]:
        name = curve["control"].lower()
        if ("mouth" in name) != mouth or "blink" in name: continue
        keys = curve["curve"]["m_Curve"]
        lane = np.maximum(lane, np.abs(np.interp(mids, [k["time"] for k in keys], [k["value"] for k in keys])))
    return np.clip(lane, 0, 1).round(3).tolist()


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
    return (rms / peak if (peak := rms.max()) > 0 else rms).round(3).tolist()


def detail(args):
    library = Library(args.library)
    folder = baked(library, find(library, args.character), args.action, args.limit, args.keep, Progress().span(BAKE_STAGES))
    entry = live(load(library), args.action)
    dance = read_json(folder / "dance.json"); report = dance["report"]
    # A camera the user turned off is still there.
    face, camera = (read_json(folder / name) if (folder / name).is_file() else None for name in ("face.json", "camera.json"))
    words = entry["lyrics"]
    bins = math.ceil(dance["length"] * BINS_S)
    mids = [(i + .5) * dance["length"] / bins for i in range(bins)]
    return dict(ok=True, detail=dict(
        id=entry["id"], source=entry["source"]["name"],
        camera=dict(cuts=[round(frame / camera["frame_rate"], 3) for frame in report["cuts"]]) if camera else None,
        lanes=dict(mouth=face_lane(face, mids, True) if face else None, face=face_lane(face, mids, False) if face else None,
                   loudness=loudness_lane(folder.parent / "music.wav", dance["length"], bins) if dance["music"] else None),
        # An ASS file and its fonts by the library's names, other lyrics by their lines.
        lyrics=words and (dict(script=words["file"], fonts=words["fonts"]) if words["file"].endswith(".ass")
                          else dict(lines=read_json(folder_of(library) / "sources" / words["file"])))))


def read_marks(text):
    marks = json.loads(text)
    if not isinstance(marks, list) or len(marks) > MARKS: raise ValueError(text)
    return [dict(t=float(mark["t"]), name=str(mark["name"])[:MAX_TITLE]) for mark in marks]


def media(args):
    """Gives a song other music, another vocal over it, another stage or other lyrics, takes one away (the music its vocal too), moves the sound or
    the lyrics, makes the vocal louder, shows the lyrics or not, uses its own camera or not, sets its feet by the file's IK or without, plays a part of it
    alone or its face less, or sets its marks; what is not named stays. Her bakes stay unless the song gets its first music or loses it, or its feet are set another way, and a renderer that plays it keeps what it has read."""
    given = dict(bgm=dict(offset_s=args.bgm_start), vocal=dict(offset_s=args.vocal_start, volume=args.vocal_volume),
                 lyrics=dict(offset_s=args.lyrics_start, shown=args.lyrics_shown))
    if not all(value is None or math.isfinite(value) for values in given.values() for value in values.values()): fail("bad_source", "a start or a volume is no finite number")
    if args.trim and not (0 <= args.trim[0] < args.trim[1] < math.inf): fail("bad_source", "a trim ends before it starts")
    if args.face_weight is not None and not 0 <= args.face_weight <= 1: fail("bad_source", "a face weight is 0 to 1")
    library, files = Library(args.library), {}
    for key in TRACKS:
        path = getattr(args, key)
        if path: checked_music(path); files[key] = path, packed(path)
    words = packed_lyrics(args.lyrics) if args.lyrics else None
    with tempfile.TemporaryDirectory(prefix="agentic-complex-stage-") as folder:
        pack, left_out = packed_stage(args.stage, args.stage_model, Path(folder)) if args.stage else (None, [])
        with locked(library):
            doc = load(library); entry = live(doc, args.action); had = entry["bgm"] is not None
            if args.trim and args.trim[0] >= entry["duration_s"]: fail("bad_source", "a trim starts after the dance ends")
            heard = lambda: [entry[key] and dict(entry[key], offset_s=entry[key]["offset_s"] or 0) for key in TRACKS]; before = heard(); staged = args.no_stage or args.stage is not None
            for key, placed_at in PLACED.items():
                values = {name: value for name, value in given[key].items() if value is not None}
                if getattr(args, "no_" + key) or key == "vocal" and args.no_bgm: entry[key] = None
                elif key == "lyrics" and words: entry[key] = dict(placed_at, **keep_lyrics(library, args.lyrics, words), **values)
                elif key in files:
                    path, file = files[key]
                    entry[key] = dict(placed_at, file=keep(library, path, file), name=path.name, **values)
                elif values and entry[key] is None: fail("no_source", "%s has no %s" % (args.action, key))
                elif values: entry[key].update(values)
            if args.use_camera is not None:
                if entry["camera"] is None: fail("no_source", "%s has no camera" % args.action)
                entry["use_camera"] = args.use_camera
            if args.trim or args.no_trim: entry["trim"] = args.trim and [args.trim[0], min(args.trim[1], entry["duration_s"])]
            if args.face_weight is not None: entry["face_weight"] = args.face_weight
            if args.marks is not None: entry["marks"] = sorted(args.marks, key=lambda mark: mark["t"])
            feet = entry["foot_lock"]
            if args.foot_ik: entry["foot_lock"] = args.foot_ik == "file"
            if entry["vocal"] and not entry["bgm"]: fail("no_source", "a vocal needs music under it")
            if staged:
                if pack: keep(library, pack, (pack.name, None))
                entry["stage"] = dict(file=pack.name, name=stage_name(args.stage_model)) if pack else None
            song = folder_of(library) / "cache" / args.action
            made = next(song.glob("*/dance.json"), None)
            if made is not None and had == (entry["bgm"] is not None) and feet == entry["foot_lock"]:
                with tempfile.TemporaryDirectory(prefix=".baking-", dir=song.parent, ignore_cleanup_errors=True) as temporary:
                    scratch = Path(temporary); mixed = entry["bgm"] and before != heard()
                    if mixed: make_music(entry, {key: unpacked(library, entry, key, scratch) for key in TRACKS}, scratch / "music.wav", read_json(made)["length"])
                    if entry["stage"] and staged: make_stage(library, entry, scratch / "stage.acstage", scratch)
                    said = dict(played(entry), **({} if args.use_camera is None else dict(camera=args.use_camera)))
                    bakes = {path: read_json(path) for path in song.glob("*/dance.json")}
                    if not (mixed or staged): bakes = {path: dance for path, dance in bakes.items() if dance != dict(dance, **said)}
                    try:
                        # A bake without dance.json is made again: cut off at any point, the cache holds nothing the index does not say.
                        for path in bakes: replace(path, scratch / "dance.old")
                        if mixed:
                            with contextlib.suppress(FileNotFoundError): replace(song / "music.wav", scratch / "music.old")
                            # The music may be why the others have no bake.
                            for failed in song.glob("*/failed.json"): failed.unlink(missing_ok=True)
                        if staged: place_stage(song, None, scratch)
                        save(library, doc)
                    except OSError: drop(song); raise
                    with contextlib.suppress(OSError):  # the song is changed; what does not get its place is made again
                        if mixed: replace(scratch / "music.wav", song / "music.wav")
                        if staged and entry["stage"]: place_stage(song, scratch / "stage.acstage", scratch)
                        for path, dance in bakes.items(): write_json(path, dict(dance, **said))
            elif not drop(song): fail("file_in_use", "%s is playing" % args.action)
            else: save(library, doc)
    return dict(ok=True, id=entry["id"], title=entry["title"], duration_s=entry["duration_s"], has_bgm=entry["bgm"] is not None, warnings=[], stage_left_out=left_out, fonts_missing=words[2] if words else [])


def rename(args):
    title = args.title.strip()
    if not 1 <= len(title) <= MAX_TITLE: fail("bad_title", "bad_title")
    library = Library(args.library)
    with locked(library):
        doc = load(library); live(doc, args.action)["title"] = title; save(library, doc)
    return dict(ok=True, id=args.action, title=title)


def remove(args):
    library = Library(args.library)
    with locked(library):
        doc = load(library); live(doc, args.action)["removed_at"] = now(); save(library, doc)
        drop(folder_of(library) / "cache" / args.action)
    return dict(ok=True, id=args.action)


def restore(args):
    """Puts back a song deleted less than UNDO_S ago."""
    library = Library(args.library)
    with locked(library):
        doc = load(library)
        entry = next((e for e in doc["entries"] if e["id"] == args.action and e["removed_at"] is not None and kept(e)), None)
        if entry is None: fail("unknown_action", args.action)
        entry["removed_at"] = None; save(library, doc)
    return dict(ok=True, id=args.action)


def scan_files(args):
    stage = content_module("import_stage")
    def look(source, model):
        files, _ = stage.opened(source, model); person, room, pictures = stage.look(files, model)
        return person, room, [(source if source.is_dir() else source.parent) / name for name in pictures]
    return dict(ok=True, **scan([args.source.resolve(), *(extra.resolve() for extra in args.extra)], args.unpack_to.resolve(), content_module("import_vmd").vmd_info, look))


def list_stages(args):
    """The stages in the PMX file, folder or ZIP --source, those with room to dance in first. A PMX file picked by itself is one whatever it shows."""
    stage, found, broken = content_module("import_stage"), [], None
    try: files, models = stage.opened(args.source)
    except ValueError as error: fail("no_stage" if str(error).split(":")[1] == "no_model" else "bad_stage", error)
    for model in models:
        try: person, room, _ = stage.look(files, model)
        except ValueError as error: broken = error; continue
        if not person or args.source.suffix.lower() == ".pmx": found.append((not room, model))
    if not found: fail("bad_stage" if broken else "no_stage", broken or args.source.name)
    return dict(ok=True, stages=[dict(path=str(args.source), model=model, name=stage_name(model)) for _, model in sorted(found)])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    def command(name, run, *ids, paths=("library",), cache=False):
        sub = commands.add_parser(name); sub.set_defaults(run=run)
        for path in paths: sub.add_argument("--" + path, type=Path, required=True)
        for key in ids: sub.add_argument("--" + key, required=True)
        if cache:
            sub.add_argument("--limit", type=int, required=True, help="the bytes the cache may take")
            sub.add_argument("--keep", action="append", default=[], help="a song that stays in the cache")
        return sub

    command("scan", scan_files, paths=("source", "unpack-to")).add_argument("--extra", type=Path, action="append", default=[])
    command("stages", list_stages, paths=("source",))
    command("import", import_songs, paths=("library", "plan"))
    command("list", list_songs)
    command("bake", bake, "character", "action", cache=True).add_argument("--ahead", action="store_true", help="for later: give way to other work")
    command("trim", trim_cache, cache=True)
    command("detail", detail, "character", "action", cache=True)
    sub = command("media", media, "action")
    for key in PLACED:
        track = sub.add_mutually_exclusive_group()
        track.add_argument("--" + key, type=Path); track.add_argument("--no-" + key, action="store_true")
        sub.add_argument("--%s-start" % key, type=float)
    sub.add_argument("--vocal-volume", type=float, help="1 as the file has it")
    sub.add_argument("--lyrics-shown", action=argparse.BooleanOptionalAction)
    sub.add_argument("--use-camera", action=argparse.BooleanOptionalAction, help="whether she is seen through the dance's own camera")
    sub.add_argument("--foot-ik", choices=("file", "off"), help="set the feet by the IK switches of the file, or by the leg bones alone")
    part = sub.add_mutually_exclusive_group()
    part.add_argument("--trim", type=float, nargs=2, metavar=("FROM", "TO"), help="the seconds of it she dances"); part.add_argument("--no-trim", action="store_true")
    sub.add_argument("--face-weight", type=float, help="how much of its face she shows, 0 to 1")
    sub.add_argument("--marks", type=read_marks, help='JSON: [{"t": seconds, "name": text}]')
    behind = sub.add_mutually_exclusive_group()
    behind.add_argument("--stage", type=Path, help="the PMX file, folder or ZIP of a stage"); behind.add_argument("--no-stage", action="store_true")
    sub.add_argument("--stage-model", help="which model of --stage, as stages names it")
    command("rename", rename, "action", "title")
    command("remove", remove, "action")
    command("restore", restore, "action")
    args = parser.parse_args()
    return tool_main(lambda: args.run(args))


if __name__ == "__main__":
    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
