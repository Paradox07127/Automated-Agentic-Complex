from collections import Counter
from difflib import SequenceMatcher
from functools import reduce
from operator import and_
import os
from pathlib import Path
import re
import unicodedata
import zipfile
import zlib

from character_library import PackageError, extract_zip, need_space
from motion import lyrics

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
# What a music file's `spelled` name says it holds: the whole song, the song without its vocal, or the vocal alone. The last word that is found
# counts, as a label follows the title, and a word counts for one only: "off vocal ver" says nothing of a "vocal ver". Only spaces or one
# sign may join on or off to a vocal: "Carry On (vocal)" is the vocal of "Carry On".
TRACKS = dict(song=r"(?<![a-z])(?:(?:on|with)(?: *|[_-])vocals?|vocals?[\W_]*ver(?:sion)?)(?![a-z])|(?<![ァ-ヴー])オン[ ・_-]?(?:ボ|ヴォ)ーカル|(?:ボ|ヴォ)ーカル(?:入り|有り|あり|オン(?!リー))|(?<!只)[有带含]人声|(?<![纯仅])(?<!只有)人声版",
              accompaniment=r"(?<![a-z])(?:(?:off|no|without)(?: *|[_-])vocals?|with[\W_]*backing[\W_]*vocals?|vocals?[\W_]*off|instrumentals?|inst|karaoke)(?![a-z])|カラオケ|伴奏|オフ[ ・_-]?(?:ボ|ヴォ)ーカル|(?:ボ|ヴォ)ーカル(?:なし|無し|抜き|オフ)|[无無去]除?人声|人声(?:去除|消除)",
              vocal=r"(?<![a-z])(?:vocals?|vox)(?![a-z])|人声|(?:ボ|ヴォ)ーカル|歌声")
TRACK_WORDS = re.compile("|".join("(?P<%s>%s)" % kind for kind in TRACKS.items()))

# What a file's name says of its kind, not of its song.
KIND_WORDS = re.compile(r"motion|dance|camera|cam|audio|music|bgm|lyrics?|subtitles?|lipsync|lip|full|モーション|カメラワーク|カメラ|かめら|リップシンク|リップ|表情|配布用|配布|音源|歌詞|歌词|字幕|动作|镜头|音乐|表情|口型|\W|_")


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


def spelled(name):
    """name in one spelling, SongInst as two words."""
    return re.sub(r"(?<=[a-z])(?=[A-Z])", " ", unicodedata.normalize("NFKC", name)).casefold()


def alike(a, b):
    """Whether two file names speak of one song: their longest common part is at least half of the shorter name."""
    if spelled(a) == spelled(b): return True
    a, b = (KIND_WORDS.sub("", TRACK_WORDS.sub("", spelled(name))) for name in (a, b))
    if not a or not b: return False
    size = SequenceMatcher(None, a, b, autojunk=False).find_longest_match().size
    return a == b or size >= (3 if a.isascii() or b.isascii() else 2) and size * 2 >= min(len(a), len(b))


def stem(item): return Path(item["name"]).stem


def track(item):
    """The key of TRACKS the audio file item is; one that says nothing is a whole song."""
    said = [match.lastgroup for match in TRACK_WORDS.finditer(spelled(Path(item["name"]).stem))]
    return said[-1] if said else "song"


def sort(path, read):
    """What the scan of a dance takes path as: {path, name, kind: body | face | camera | audio | lyrics, ...}, or {name, reason} when it takes it as nothing."""
    suffix = path.suffix.lower()
    item = dict(path=str(path), name=path.name)
    if suffix in AUDIO: return dict(item, kind="audio")
    if suffix in lyrics.FILES:
        try: lyrics.read(path)
        except (OSError, ValueError): return dict(name=path.name, reason="bad_lyrics")
        return dict(item, kind="lyrics")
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


def shared_folders(a, b):
    try: return len(os.path.commonpath([os.path.dirname(a["path"]), os.path.dirname(b["path"])]))
    except ValueError: return 0  # on two Windows drives


def part_of(face, body, bodies):
    """Whether the name of the file face says it is the dancer body's: it has her label, or a word of her name that not every dancer has."""
    if body["label"] in Path(face["name"]).stem: return True
    names = [Path(b["name"]).stem for b in bodies]
    return any(word in Path(body["name"]).stem and not all(word in name for name in names) for word in WORDS.findall(Path(face["name"]).stem))


def named(vocal, bodies):
    """For each dancer of bodies, how many letters of her name the name of the file vocal has, in words that not every dancer has."""
    words = lambda text: Counter(re.findall(r"[^\W_]+", text))
    stems = [placed(Path(b["path"]))[0] for b in bodies]
    whole, names = [unicodedata.normalize("NFKC", s).casefold() for s in stems], [words(spelled(s)) for s in stems]
    shared = reduce(and_, names) if len(names) > 1 else Counter()
    said = words(TRACK_WORDS.sub(" ", spelled(Path(vocal["name"]).stem))) - shared
    # A long word may also lie within her name, where nothing parts it from the title.
    telling = lambda word: WORDS.fullmatch(word) and not all(word in text for text in whole)
    return [sum(len(word) for word in said if word in name - shared or word in text and telling(word)) for text, name in zip(whole, names)]


def song(items, offered=(), preferred=()):
    """The sorted items of one song by kind, the body suggested, and the media that go with each body. offered: items it shares with
    other songs, chosen for it when their path is in preferred."""
    bodies, faces, cameras, audio, stages, texts = ([dict(item) for item in sorted([*items, *offered], key=lambda x: x["name"]) if item["kind"] == kind]
                                     for kind in ("body", "face", "camera", "audio", "stage", "lyrics"))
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
    vocals = {item["path"]: named(item, bodies) for item in audio if mine(item) and track(item) == "vocal"}
    def music(of):
        """The vocal goes with an accompaniment only: a whole song has its own."""
        songs, plain = (lambda item, kind=kind: mine(item) and track(item) == kind for kind in ("song", "accompaniment"))
        backing, at = best(of, audio, plain), bodies.index(of)
        # The one that names her most, else one that names no dancer, else the only one there is.
        most = max((said[at] for said in vocals.values()), default=0)
        vocal = best(of, audio, lambda item: (said := vocals.get(item["path"])) and (said[at] == most if most else not any(said) or len(vocals) == 1))
        if backing is not None and vocal is not None: return dict(audio=backing, vocal=vocal)
        return dict(audio=next((i for i in (best(of, audio, songs), backing, vocal) if i is not None), None), vocal=None)
    def words(names):
        """The lyrics of the one of names, else those that speak of one, else the only ones there are; of two it is the user's to say which."""
        for fits in (lambda item: any(spelled(stem(item)) == spelled(name) for name in names), lambda item: any(alike(stem(item), name) for name in names), mine):
            found = [i for i, item in enumerate(texts) if fits(item)]
            if found: return found[0] if len(found) == 1 else None
    # The same of two stages.
    halls = [i for i, item in enumerate(stages) if mine(item) and item["room"]]
    def media(of):
        camera = best(of, cameras, lambda item: mine(item) and near(item, of))
        if camera is None and any(map(mine, cameras)):
            nearest = min((i for i, item in enumerate(cameras) if mine(item)), key=lambda i: abs(cameras[i]["duration_s"] - of["duration_s"]))
            # One of an excerpt leaves most of the dance without a camera.
            if cameras[nearest]["duration_s"] >= of["duration_s"] / 2: camera = nearest
        face = 0 if len(faces) == 1 and mine(faces[0]) else next((i for i, f in enumerate(faces) if mine(f) and part_of(f, of, bodies)), None)
        frame, sound = of["place_frame"], music(of)
        return dict(face=face, camera=camera, stage=halls[0] if len(halls) == 1 else None, **sound,
                    lyrics=words([stem(of), *(stem(audio[i]) for i in sound.values() if i is not None)]), bgm_start_s=round(frame / FPS, 3) if frame is not None else None)
    suggested = dict(body=body, media=[media(b) for b in bodies])
    # Its model file told one from another; its pictures may lie anywhere in what was picked.
    for item in stages: item["path"] = item.pop("source")
    for item in (*bodies, *faces, *cameras, *audio, *stages, *texts):
        for key in ("kind", "keys", "camera_s", "room"): item.pop(key, None)
    return dict(bodies=bodies, faces=faces, cameras=cameras, audio=audio, stages=stages, lyrics=texts, suggested=suggested)


def classify(paths, read) -> dict:
    items = [sort(path, read) for path in paths]
    if not any(item.get("kind") == "body" for item in items): fail("no_body", "no body motion")
    ignored = sorted((item for item in items if "reason" in item), key=lambda x: x["name"])
    return dict(song([item for item in items if "kind" in item]), ignored=ignored)
