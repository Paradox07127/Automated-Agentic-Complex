"""Sorts picked files, folders and ZIPs of MMD dances into songs, each with its own bodies, faces, cameras, music and stages."""
from dataclasses import dataclass, field
from difflib import SequenceMatcher
import os
from pathlib import Path
import re

from motion.zip_import import TRACK_WORDS, Failure, extract, fail, near, song, sort, spelled, track, walk

TITLE = 64
# Dancers of one song fill a folder up to here; more files that share no name are as many songs.
DANCERS = 8
# What a file's name says of its kind, not of its song.
KIND_WORDS = re.compile(r"motion|dance|camera|cam|audio|music|bgm|lipsync|lip|full|モーション|カメラワーク|カメラ|かめら|リップシンク|リップ|表情|配布用|配布|音源|动作|镜头|音乐|表情|口型|\W|_")


@dataclass
class Folder:
    name: str
    files: list = field(default_factory=list)
    folders: dict = field(default_factory=dict)

    def all(self): return [*self.files, *(item for folder in self.folders.values() for item in folder.all())]

    def bodies(self): return [item for item in self.all() if item["kind"] == "body"]


@dataclass
class Song:
    title: str
    items: list
    offered: list = field(default_factory=list)
    preferred: set = field(default_factory=set)


def alike(a, b):
    """Whether two file names speak of one song: their longest common part is at least half of the shorter name."""
    a, b = (KIND_WORDS.sub("", TRACK_WORDS.sub("", spelled(name))) for name in (a, b))
    if not a or not b: return False
    size = SequenceMatcher(None, a, b, autojunk=False).find_longest_match().size
    return a == b or size >= (3 if a.isascii() or b.isascii() else 2) and size * 2 >= min(len(a), len(b))


def stem(item): return Path(item["name"]).stem


def parts_of_one(names):
    """Pattern 1 and Pattern 2, or 一人用 and 二人用: the names say what part, not what song."""
    return max(len(os.path.commonprefix(names)), len(os.path.commonprefix([name[::-1] for name in names]))) >= 3


def give(songs, items):
    """Offers items to every song; each goes to the ones its name speaks of, or to the only one there is."""
    for item in items:
        mine = songs if len(songs) == 1 else [s for s in songs if any(alike(stem(item), name) for name in (s.title, *(stem(b) for b in s.items if b["kind"] == "body")))]
        for s in songs: s.offered.append(item)
        for s in mine: s.preferred.add(item["path"])


def cluster(items, title):
    """The songs among the files of one folder; title None for files picked by hand."""
    bodies, media = [i for i in items if i["kind"] == "body"], [i for i in items if i["kind"] != "body"]
    groups = []
    # A vocal is one dancer's, not music that tells songs apart.
    tunes = {i["path"] for i in media if i["kind"] == "audio" and track(i) != "vocal"}
    music = {b["path"]: {i["path"] for i in media if i["path"] in tunes and alike(stem(i), stem(b))} for b in bodies}
    def one_song(a, b):
        if alike(stem(a), stem(b)): return True
        own = music[a["path"]], music[b["path"]]
        return abs(a["duration_s"] - b["duration_s"]) < .05 and not (all(own) and own[0].isdisjoint(own[1]))
    for body in bodies:
        same = [g for g in groups if any(one_song(body, b) for b in g)]
        groups = [g for g in groups if g not in same] + [[body, *(b for g in same for b in g)]]
    songs = [Song(stem(min(g, key=lambda b: b["name"])), g) for g in groups]
    give(songs, media)
    # A folder is one song unless its files say otherwise: each with music of its own name, or too many for one.
    scored = len({i["path"] for s in songs for i in media if i["path"] in tunes and i["path"] in s.preferred})
    if len(songs) == 1 or title is not None and scored < 2 and len(songs) <= DANCERS:
        return [Song(title or songs[0].title, items)]
    return songs


def split(folder, title):
    kids, own = [], folder.files.copy()
    for child in folder.folders.values():
        if child.bodies(): kids.append(child)
        else: own.extend(child.all())
    bodies = [item for item in own if item["kind"] == "body"]
    if bodies:
        # The dance again for other models, or its props, each in a folder below it.
        versions = [f for f in kids if all(any(near(b, o) for o in bodies) for b in f.bodies())]
        if len(kids) == 1: versions = kids
        if len(versions) * 2 >= len(kids):
            own += [item for f in versions for item in f.all()]
            kids = [f for f in kids if f not in versions]
        songs = cluster(own, None if kids else title)
        own = []
    elif len(kids) == 1:
        kids[0].files += own
        return split(kids[0], title or kids[0].name)
    else:
        songs = []
        first = kids[0].bodies()[0]
        same = all(near(b, first) for f in kids for b in f.bodies())
        if title is not None and same and not any(item["kind"] in ("camera", "audio") for f in kids for item in f.all()):
            # Equal lengths alone would turn a whole collection into parts of one dance.
            if len(kids) <= DANCERS or own or all(alike(title, f.name) or alike(title, stem(f.bodies()[0])) for f in kids):
                return [Song(title, folder.all())]
    lengths = [b["duration_s"] for f in kids for b in f.bodies()]
    of_one = title is not None and len(kids) > 1 and (parts_of_one([f.name for f in kids]) or min(lengths) >= max(lengths) * .9)
    found = [s for f in kids for s in split(f, f"{title} · {f.name}" if of_one else f.name)]
    if own: give(found, own)
    return songs + found


def scan(paths, unpack, read, look):
    """The songs of paths; a ZIP, also one in a picked folder, is unpacked under unpack and read as a folder. look(source, model):
    whether the PMX file model of the picked folder or file source is a character, whether it has room to dance in, and the paths of its pictures."""
    if unpack.exists(): fail("bad_source", "--unpack-to already exists: " + str(unpack))
    root, ignored, zips, pictures = Folder(""), [], [], set()

    def add(folder, path, source):
        if path.suffix.lower() == ".zip":
            zips.append(path)
            inside = unpack / str(len(zips))
            try: files = extract(path, inside)
            except Failure as error:
                if paths == [path]: raise
                ignored.append(dict(name=path.name, reason=error.reason))
                return
            fill(folder.folders.setdefault(path.name, Folder(path.stem)), inside, files)
            return
        item = stage(path, source) if path.suffix.lower() == ".pmx" else sort(path, read)
        if "kind" in item: folder.files.append(item)
        else: ignored.append(dict(item, path=path))

    def stage(path, source):
        model = path.name if path == source else path.relative_to(source).as_posix()
        try: person, room, of = look(source, model)
        except ValueError: return dict(name=path.name, reason="bad_stage")
        if person: return dict(name=path.name, reason="not_motion")
        pictures.update(of)
        return dict(path=str(path), source=str(source), model=model, name=path.name, kind="stage", room=room)

    def fill(folder, base, files):
        for path in files:
            at = folder
            for name in path.relative_to(base).parts[:-1]: at = at.folders.setdefault(name, Folder(name))
            add(at, path, base)

    for path in paths:
        if path.is_dir(): fill(root.folders.setdefault(str(path), Folder(path.name)), path, walk(path))
        elif path.is_file(): add(root, path, path)
        else: fail("bad_source", "no such file or folder: " + str(path))
    if not root.bodies():
        broken = [item for item in ignored if item["reason"] not in ("not_motion", "no_keys", "not_dancer", "bad_stage")]
        if len(broken) == 1: fail(broken[0]["reason"], broken[0]["name"])
        fail("no_body", ", ".join(item["name"] for item in broken) or "no body motion")
    songs = [dict(title=s.title.strip()[:TITLE].strip(), **song(s.items, s.offered, s.preferred)) for s in split(root, None)]
    songs.sort(key=lambda s: s["title"])
    unused = [dict(name=item["name"], reason=item["reason"]) for item in ignored if item.get("path") not in pictures]
    return dict(songs=songs, ignored=sorted(unused, key=lambda item: item["name"]))
