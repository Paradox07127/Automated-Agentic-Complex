import os
from pathlib import Path
import re
import zipfile
import zlib

from character_library import PackageError, extract_zip, need_space

MAX_ZIP_BYTES = 512 * 1024 ** 2
MAX_FILES = 2000
MAX_WALK = 10000
MAX_BYTES = 1024 ** 3
AUDIO = {".wav", ".mp3", ".m4a", ".aac", ".flac", ".aif", ".aiff"}
OTHER_ARCHIVES = {".rar", ".7z", ".lzh"}
FPS = 30
PLACE = re.compile(r"\[f(-?\d+)\]$")
SEPARATORS = "_ -."
# A name's words that can tell a dancer; of plain letters and digits, not the short ones of a version.
WORDS = re.compile(r"[^\W_]{3,}|[^\W_a-zA-Z0-9]+")


class Failure(Exception):
    def __init__(self, reason, detail):
        super().__init__(str(detail)); self.reason = reason


def fail(reason, detail): raise Failure(reason, detail)


def skipped(name):
    parts = name.split("/")
    return parts[0] == "__MACOSX" or any(part.startswith(".") for part in parts)


def extract(zip_path: Path, dest: Path) -> list[Path]:
    try:
        if Path(zip_path).stat().st_size > MAX_ZIP_BYTES: fail("bad_zip", "the ZIP is over %d MiB" % (MAX_ZIP_BYTES // 1024 ** 2))
        with zipfile.ZipFile(zip_path) as archive: infos = archive.infolist()
        if len(infos) > MAX_FILES: fail("bad_zip", "the ZIP holds more than %d files" % MAX_FILES)
        # zipfile stops each entry at its declared size, so the declared sizes bound what is written.
        size = sum(info.file_size for info in infos)
        if size > MAX_BYTES: fail("bad_zip", "the ZIP unpacks to more than %d GiB" % (MAX_BYTES // 1024 ** 3))
        dest.mkdir(parents=True, exist_ok=True)
        need_space(dest, size)
        return extract_zip(Path(zip_path), dest, decode_cp932=True, skip=skipped)
    except PackageError as error:
        reason = str(error).split(":")[0]
        fail({"encrypted_archive_member": "zip_locked", "disk_full": "disk_full"}.get(reason, "bad_zip"), error)
    except (zipfile.BadZipFile, zlib.error, EOFError, OSError) as error: fail("bad_zip", error)


def walk(folder: Path) -> list[Path]:
    files = []
    for top, dirs, names in os.walk(folder):
        dirs[:] = [d for d in dirs if not (d.startswith(".") or d == "__MACOSX")]
        names = [name for name in names if not name.startswith(".")]
        for name in dirs + names:
            path = Path(top) / name
            # A Windows junction is no symlink to islink.
            if os.path.islink(path) or os.path.isjunction(path): fail("bad_source", "%s is a link" % path)
        for name in names:
            path = Path(top) / name
            files.append(path)
            if len(files) > MAX_WALK: fail("too_many_files", "%s holds more than %d files" % (folder, MAX_WALK))
    return sorted(files)


def placed(path):
    """The stem without a trailing [fN], and N or None."""
    match = PLACE.search(path.stem)
    return (path.stem[:match.start()], int(match.group(1))) if match else (path.stem, None)


def labels(stems):
    if len(stems) < 2: return list(stems)
    prefix = os.path.commonprefix(stems)
    prefix = prefix[:max(prefix.rfind(c) for c in SEPARATORS) + 1]
    rests = [stem[len(prefix):] for stem in stems]
    suffix = os.path.commonprefix([rest[::-1] for rest in rests])[::-1]
    suffix = suffix[min((i for i, c in enumerate(suffix) if c in SEPARATORS), default=len(suffix)):]
    return [rest[:len(rest) - len(suffix)].strip(SEPARATORS) or stem for rest, stem in zip(rests, stems)]


def sort(path, read):
    """What the scan of a dance takes path as: {path, name, kind: body | face | camera | audio, ...}, or {name, reason} when it takes it as nothing."""
    suffix = path.suffix.lower()
    item = dict(path=str(path), name=path.name)
    if suffix in AUDIO: return dict(item, kind="audio")
    if suffix in OTHER_ARCHIVES: return dict(name=path.name, reason="other_archive")
    if suffix != ".vmd": return dict(name=path.name, reason="not_motion")
    try: info = read(path)
    except ValueError as error:
        reason = str(error).split(":")[0]
        return dict(name=path.name, reason=reason if reason in ("vmd_incomplete", "vmd_old") else "bad_vmd")
    item["duration_s"] = info["frames"] / FPS
    if info["bones"]:
        return dict(item, kind="body", label=placed(path)[0], model=info["model"], place_frame=placed(path)[1], has_morph=info["morphs"] > 0, keys=info["bones"],
                    camera_s=info["camera_frames"] / FPS if info["cameras"] else None)
    if info["cameras"]: return dict(item, kind="camera", place_frame=placed(path)[1])
    if info["prop"]: return dict(name=path.name, reason="not_dancer")
    if info["morphs"] or info["gaze"]: return dict(item, kind="face", morphs=info["morphs"])
    return dict(name=path.name, reason="no_keys")


def near(a, b): return abs(a["duration_s"] - b["duration_s"]) <= 1


def shared_folders(a, b): return len(os.path.commonpath([os.path.dirname(a["path"]), os.path.dirname(b["path"])]))


def part_of(face, body, bodies):
    """Whether the name of the file face says it is the dancer body's: it has her label, or a word of her name that not every dancer has."""
    if body["label"] in Path(face["name"]).stem: return True
    names = [Path(b["name"]).stem for b in bodies]
    return any(word in Path(body["name"]).stem and not all(word in name for name in names) for word in WORDS.findall(Path(face["name"]).stem))


def song(items, offered=(), preferred=()):
    """The sorted items of one song by kind, the body suggested, and the media that go with each body. offered: items it shares with
    other songs, chosen for it when their path is in preferred."""
    bodies, faces, cameras, audio = ([dict(item) for item in sorted([*items, *offered], key=lambda x: x["name"]) if item["kind"] == kind]
                                     for kind in ("body", "face", "camera", "audio"))
    for body, label in zip(bodies, labels([body["label"] for body in bodies])): body["label"] = label
    longest = max(body["duration_s"] for body in bodies)
    # A prop's or a correction's motion lasts as long as the dance and has far fewer keys.
    body = max(range(len(bodies)), key=lambda i: (bodies[i]["duration_s"] >= longest - 1, bodies[i]["keys"]))
    others = {item["path"] for item in offered} - set(preferred)
    mine = lambda item: item["path"] not in others
    def best(of, found, fits=mine):
        chosen = [i for i, item in enumerate(found) if fits(item)]
        return max(chosen, key=lambda i: (found[i]["path"] in preferred, shared_folders(found[i], of), -i), default=None)
    # After the camera files: a dancer's own is chosen when none of them fits.
    cameras += [dict(path=b["path"], name=b["name"], duration_s=b["camera_s"], place_frame=b["place_frame"])
                for b in sorted(bodies, key=lambda b: b is not bodies[body]) if b["camera_s"] is not None]
    def media(of):
        camera = best(of, cameras, lambda item: near(item, of))
        if camera is None and any(map(mine, cameras)):
            nearest = min((i for i, item in enumerate(cameras) if mine(item)), key=lambda i: abs(cameras[i]["duration_s"] - of["duration_s"]))
            # One of an excerpt leaves most of the dance without a camera.
            if cameras[nearest]["duration_s"] >= of["duration_s"] / 2: camera = nearest
        face = 0 if len(faces) == 1 and mine(faces[0]) else next((i for i, f in enumerate(faces) if part_of(f, of, bodies)), None)
        frame = of["place_frame"]
        return dict(face=face, camera=camera, audio=best(of, audio), bgm_start_s=round(frame / FPS, 3) if frame is not None else None)
    suggested = dict(body=body, media=[media(b) for b in bodies])
    for item in (*bodies, *faces, *cameras, *audio):
        for key in ("kind", "keys", "camera_s"): item.pop(key, None)
    return dict(bodies=bodies, faces=faces, cameras=cameras, audio=audio, suggested=suggested)


def classify(paths, read) -> dict:
    items = [sort(path, read) for path in paths]
    if not any(item.get("kind") == "body" for item in items): fail("no_body", "no body motion")
    ignored = sorted((item for item in items if "reason" in item), key=lambda x: x["name"])
    return dict(song([item for item in items if "kind" in item]), ignored=ignored)
