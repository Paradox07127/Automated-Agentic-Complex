"""Character packages, one file each read in place, and one atomic catalog for UI, persona and the renderers.

  current.json                                    characters [Package.row], default_character
  packages/<id>/<version>[-N].acchar              the package file as imported
  packages/<id>/<version>[-N].unpacked/<entry>    the reference clips gsv_server opens by path (UNPACKED)
  user/<id>/<version>/<entry>                     overlay: entries the user's imports changed or added; they win
  user/<id>/imports/<kind>/                       import records and kept sources of kind outfit, motion or model
  user/<id>/imports/update-<version>[-N].json     what the update to that package changed, until the user closes its card (character/pack_changes.py)
  .undo/<revision>/                               what the change that made the catalog's revision started from, with the shell's looks.json;
                                                  after an undo only that file, as undone.json, until the shell has put it back
  .stage/                                         the files of the outfit or motion change that runs (staging)
"""
from contextlib import ExitStack, contextmanager, suppress
import errno
import filecmp
import hashlib
from importlib.resources.abc import Traversable
import io
import json
import mmap
import os
from pathlib import Path, PurePath, PurePosixPath, PureWindowsPath
import re
import shutil
import stat
import struct
import sys
import tempfile
import time
import unicodedata
import zipfile
import zlib
import fsutil
from infra.errors_generated import DETAIL_MAX, ERRORS
from infra.platform import held_open, lock_file, long_path, open_private_file, plain_path, plain_text, sync_directory

# The package file format: beside agentd in a release, else the checkout's.
_AGENTD = Path(__file__).resolve().parent
sys.path += [str(_AGENTD.parent / "content"), str(_AGENTD.parents[1] / "characters" / "packaging")]
import container
import package_format

ID = re.compile(r"^[a-z0-9_]+$")
NEW, LAST = "new", "last"  # undo: a change of its own, or one with the last
VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
CURRENT_CATALOG = "current.json"
SHARED = ".shared"  # in a library that several builders install into
STAGE, STAGE_LOCK = ".stage", ".stage.lock"
SCHEMA = "endfield-character-library/v2"
SUFFIX = ".acchar"
# Its version, and -2, -3 ... for a re-import of that version with other bytes.
PACKAGE_NAME = re.compile(r"([0-9]+\.[0-9]+\.[0-9]+)(?:-([2-9]|[1-9][0-9]+))?" + re.escape(SUFFIX))
UNDO_S = 7 * 86400  # how long a change can be undone
IMPORT_KINDS = ("outfit", "motion", "model")
UNPACKED = "voice/"  # where the reference clips are, also written as files beside the package
MOVE_S = 5  # how long an install tries to move what it has just written, which a scanner may still read
# Windows errors of a delete or a move whose file another process holds open.
IN_USE = (5, 32)
EXECUTABLES = {".py", ".pyc", ".sh", ".command", ".dylib", ".so", ".exe", ".dll"}
NATIVE_FIELDS = ("presentation", "actor_archive", "source", "library", "graph", "lighting")
MAX_DEFINITION_BYTES = 16 * 1024 * 1024
VOICE_LANGUAGES = ("ja", "zh")
GENDERS = {"女": "female", "男": "male"}


def file_manager_file(name):
    """Whether Finder or Explorer drops the file name into a folder the user browses (AppleDouble ._ files included)."""
    return name.casefold() in (".ds_store", "thumbs.db", "desktop.ini") or name.startswith("._")


def skip_file_manager_files(directory, names):
    """shutil.copytree's ignore."""
    return {name for name in names if file_manager_file(name)}


MOTION_MAP = "animation/intent-motion-map.json"
ACTIONS = "animation/actions.json"
# The fields of a clip's row there that the user's chain edits change.
CHAIN_LINKS = ("next", "exit", "hold_seconds")


class PackageError(ValueError):
    pass


def need(value, reason):
    if not value:
        raise PackageError(reason)


def package_failure(error):
    """(errors.json code, one-line detail or None) of a failed package check; invalid_package where it has no code."""
    if isinstance(error.__cause__, PermissionError): error = error.__cause__
    if isinstance(error, OSError) and error.errno == errno.ENOSPC: return "disk_full", None
    message = " ".join(plain_text(str(error)).split())
    if isinstance(error, PermissionError):
        # An OSError writes its paths with every backslash doubled.
        return "file_in_use" if held_open(error) else "file_access_denied", message.replace("\\\\", "\\")[:DETAIL_MAX]
    code, _, rest = message.partition(":")
    if code in ERRORS: detail = rest.strip() or None
    else: code, detail = "invalid_package", message if isinstance(error, PackageError) else f"{type(error).__name__}: {message}"
    return code, detail and detail[:DETAIL_MAX]


# The code of a character package whose bundle.json is of another format than this app reads.
OTHER_VERSION = "package_of_another_version"
DAMAGE = (ValueError, FileNotFoundError, NotADirectoryError, KeyError, TypeError, AttributeError, IndexError)


def refused_read(error):
    """Whether error comes from denied or transient I/O, which is not evidence of damage."""
    cause = error if isinstance(error, OSError) else error.__cause__
    return isinstance(cause, OSError) and not isinstance(cause, (FileNotFoundError, NotADirectoryError))


def version_key(version):
    return tuple(map(int, version.split(".")))


def own_model(document):
    """Whether the character.json document is of a character made from the user's own model."""
    origin = document.get("origin")
    return isinstance(origin, dict) and origin.get("kind") == "model"


def not_worn(entries):
    """The catalog rows of characters; the others are looks, each worn by the character of its worn_by."""
    return [entry for entry in entries if "worn_by" not in entry]


def need_space(folder, size):
    free = shutil.disk_usage(folder).free
    need(size <= free, "disk_full: needs %d MB, %d MB free" % (size / 1024**2 + 1, free / 1024**2))


def link(source, target):
    """target: source by a hard link, a copy where the volume has none. A library's files are replaced, never written in place."""
    try: os.link(source, target)
    except OSError: shutil.copyfile(source, target)


def catalog_row(entry):
    """Whether entry is a catalog row whose package file is one of its own character's."""
    return isinstance(entry, dict) and isinstance(entry.get('id'), str) and ID.fullmatch(entry['id']) is not None and \
        isinstance(entry.get('package'), str) and isinstance(entry.get('version'), str) and \
        (name := PACKAGE_NAME.fullmatch(entry['package'].removeprefix(f"packages/{entry['id']}/"))) is not None and \
        name[1] == entry['version'] and entry['package'] == f"packages/{entry['id']}/{name[0]}"


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def unique_pairs(items):
    result = {}
    for key, value in items:
        need(key not in result, "duplicate_json_key")
        result[key] = value
    return result


def nonfinite(_): need(False, "nonfinite_json")


def read_json(path):
    """The JSON document at path, a file or a PackagePath."""
    try:
        data = (Path(path) if isinstance(path, str) else path).read_bytes()
        return json.loads(data, object_pairs_hook=unique_pairs, parse_constant=nonfinite)
    except (FileNotFoundError, NotADirectoryError) as error:
        raise PackageError("missing_or_escaping_file: " + plain_path(str(path))) from error
    except (OSError, json.JSONDecodeError, TypeError) as error:
        raise PackageError("invalid_json: " + plain_path(str(path))) from error


def write_json(path, value):
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    fsutil.atomic_write_text(path, json_bytes(value).decode())
    sync_directory(path.parent)


def relative(value):
    need(isinstance(value, str) and value and "\\" not in value and "\0" not in value, "invalid_path")
    path = PurePosixPath(value)
    need(not PureWindowsPath(value).drive and not path.is_absolute() and path.as_posix() == value and
         all(part not in ("", ".", "..") for part in value.split("/")), "escaping_path")
    need(path.suffix.lower() not in EXECUTABLES, "executable_payload")
    return value


def open_zip(source: Path) -> zipfile.ZipFile:
    """The ZIP at source to read. The names of one that marks them as UTF-8 while they are not lose the mark: some Japanese archivers write cp932 so."""
    try: return zipfile.ZipFile(source)
    except UnicodeDecodeError: data = io.BytesIO(Path(source).read_bytes())
    with data.getbuffer() as view:
        try:
            end = bytes(view[-65557:]).rindex(b"PK\5\6") + max(len(view) - 65557, 0)
            count, size, offset = struct.unpack_from("<10xHLL", view, end)
            at = end - size; ahead = at - offset
            for _ in range(count):
                if view[at:at + 4] != b"PK\1\2": raise zipfile.BadZipFile("Bad magic number for central directory")
                *lengths, header = struct.unpack_from("<28x3H8xL", view, at)
                # Bit 11 of the flags, here and in the file's own header.
                view[at + 9] &= ~8; view[ahead + header + 7] &= ~8
                at += 46 + sum(lengths)
        except (ValueError, IndexError, struct.error) as error: raise zipfile.BadZipFile(str(error)) from error
    return zipfile.ZipFile(data)


def extract_zip(source: Path, stage: Path, *, decode_cp932: bool = False, skip=None, extracted=None) -> list[Path]:
    """The files of the archive at source extracted under stage but those skip(name) accepts; extracted(item) after each
    member. Nothing is written for an encrypted member or two files a volume that ignores case would merge."""
    items, seen, files = [], set(), []
    with (open_zip if decode_cp932 else zipfile.ZipFile)(source) as archive:
        for item in archive.infolist():
            # zipfile reads a name without the UTF-8 flag as cp437; macOS writes UTF-8, Japanese archivers cp932, Chinese ones GBK.
            # On Windows filename has a slash for each backslash, which is also the second byte of some of their letters. It is
            # another name than the stored one when the ZIP also carries the name in Unicode.
            stored = item.orig_filename.split("\0")[0]
            if decode_cp932 and not item.flag_bits & 0x800 and item.filename.replace("\\", "/") == stored.replace("\\", "/"):
                for encoding in ("utf-8", "cp932", "gbk"):
                    try: item.filename = stored.encode("cp437").decode(encoding).replace("\\", "/"); break
                    except UnicodeError: pass
            if skip is not None and skip(item.filename): continue
            need(not item.flag_bits & 1, "encrypted_archive_member: " + item.filename)
            # The name zipfile.extract writes to, as APFS and NTFS compare names.
            name = unicodedata.normalize("NFC", "/".join(p for p in item.filename.split("/") if p not in ("", ".", ".."))).casefold()
            need(item.is_dir() or name not in seen, "duplicate_archive_member: " + item.filename)
            seen.add(name); items.append(item)
        for item in items:
            try: target = Path(archive.extract(item, stage))
            except NotImplementedError as error: raise PackageError("unsupported_archive_compression: " + item.filename) from error
            if not item.is_dir(): files.append(target)
            if extracted is not None: extracted(item)
    return files


def referenced(root, ref):
    """The file a reference {file} names under root."""
    return root / relative(ref["file"])


def _glob(pattern):
    """A regex of the entry names a pathlib glob pattern matches."""
    text = ""
    for segment in pattern.split("/"):
        if segment == "**": text += "(?:[^/]+/)*"
        else: text += "".join("[^/]*" if c == "*" else "[^/]" if c == "?" else re.escape(c) for c in segment) + "/"
    return re.compile(text.removesuffix("/"))


class PackagePath(Traversable):
    """A file or directory of a package as its readers see it: the overlay directory's file when it has one, else the package
    file's entry. It is no filesystem path (see Package.unpacked_path for one)."""

    def __init__(self, archive, overlay, at=""):
        # archive: the container.Package; overlay: a directory that need not exist, or None.
        self._archive, self._overlay, self._at = archive, overlay, at

    def __repr__(self): return f"PackagePath({str(self)!r})"
    def __str__(self): return plain_path(self._archive.path) + "/" + self._at
    def __eq__(self, other):
        return isinstance(other, PackagePath) and (self._archive.path, self._overlay, self._at) == (other._archive.path, other._overlay, other._at)
    def __hash__(self): return hash((self._archive.path, self._overlay, self._at))

    @property
    def name(self): return self._at.rpartition("/")[2]

    @property
    def parent(self): return PackagePath(self._archive, self._overlay, self._at.rpartition("/")[0])

    def joinpath(self, *parts):
        names = self._at.split("/") if self._at else []
        for part in parts:
            for name in (part.as_posix() if isinstance(part, PurePath) else os.fspath(part)).split("/"):
                if name == "..":
                    need(names, "escaping_path"); names.pop()
                elif name not in ("", "."): names.append(name)
        return PackagePath(self._archive, self._overlay, "/".join(names))

    def _file(self):
        """The overlay's file of this path, or None."""
        path = self._overlay and self._overlay / self._at
        return path if path and path.is_file() else None

    def _names(self):
        """The names of every file and directory under this path, relative to it."""
        prefix = self._at + "/" if self._at else ""
        names = set()
        for entry in self._archive.entries:
            if entry.startswith(prefix):
                parts = entry[len(prefix):].split("/")
                names.update("/".join(parts[:n]) for n in range(1, len(parts) + 1))
        folder = self._overlay and self._overlay / self._at
        if folder and folder.is_dir():
            for directory, dirs, files in os.walk(folder):
                base = Path(directory).relative_to(folder).as_posix()
                names.update(n if base == "." else base + "/" + n for n in dirs + [f for f in files if not file_manager_file(f)])
        return names

    def span(self):
        """(the file on disk that holds this one's bytes, their offset, their number)"""
        path = self._file()
        if path is not None: return path, 0, path.stat().st_size
        if self._at not in self._archive.entries: raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), str(self))
        return self._archive.path, *self._archive.entries[self._at]

    def is_file(self): return self._at in self._archive.entries or self._file() is not None

    def is_dir(self):
        if not self._at: return True
        prefix = self._at + "/"
        if any(entry.startswith(prefix) for entry in self._archive.entries): return True
        return self._overlay is not None and (self._overlay / self._at).is_dir()

    def exists(self): return self.is_file() or self.is_dir()

    def iterdir(self):
        if not self.is_dir(): raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), str(self))
        for name in sorted(n for n in self._names() if "/" not in n): yield self.joinpath(name)

    def glob(self, pattern):
        regex = _glob(pattern)
        for name in sorted(n for n in self._names() if regex.fullmatch(n)): yield self.joinpath(name)

    def rglob(self, pattern): return self.glob("**/" + pattern)

    def read_bytes(self):
        path = self._file()
        if path is not None: return path.read_bytes()
        if self._at not in self._archive.entries: raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), str(self))
        return self._archive.read(self._at)

    def read_text(self, encoding="utf-8", errors="strict"): return self.read_bytes().decode(encoding, errors)

    def open(self, mode="r", *, encoding="utf-8", errors=None):
        """For reading only: mode r or rb."""
        if mode not in ("r", "rb"): raise ValueError(f"package entries open for reading only, not {mode!r}")
        data = io.BytesIO(self.read_bytes())
        return data if mode == "rb" else io.TextIOWrapper(data, encoding=encoding, errors=errors)


class Package:
    """One package file read in place, with the overlay directory whose files take the place of its entries of the same name.
    overlay and unpacked need not exist; a package outside a library has neither."""

    def __init__(self, path, overlay=None, unpacked=None):
        self.path = Path(path)
        try: archive = container.Package(self.path)
        except container.BadPackage as error: raise PackageError(f"invalid_package: {error}") from None
        self.overlay = None if overlay is None else Path(overlay)
        self.unpacked = None if unpacked is None else Path(unpacked)
        self.root = PackagePath(archive, self.overlay)
        need(archive.entries.get("character.json", (0, 0))[1] <= MAX_DEFINITION_BYTES, "character_definition_too_large")
        self.document = d = read_json(self.root / "character.json")
        need(isinstance(d, dict) and isinstance(d.get("id"), str) and ID.fullmatch(d["id"]), "invalid_character_id")
        need(isinstance(d.get("version"), str) and VERSION.fullmatch(d["version"]), "invalid_character_version")
        display = d.get("display")
        names = display.get("name") if isinstance(display, dict) else None
        need(isinstance(names, dict) and all(isinstance(v, str) and v.strip() for v in names.values()) and names, "missing_display_name")
        self.id, self.version, self.name = d["id"], d["version"], names.get("zh-Hans") or names[sorted(names)[0]]
        capabilities = d.get("capabilities")
        self.capabilities = [x for x in capabilities if isinstance(x, str)] if isinstance(capabilities, list) else []
        self.components = c = d.get("components", {})
        need(isinstance(c, dict), "missing_components")
        self.render_enabled = "render" in c
        # A package may omit render, game_data, ui and voice.
        need(isinstance(c.get("ui", {}), dict), "missing_base_component")
        self.game_ref = c.get("game_data")
        try:
            self.native_ref = c["render"]["native_bundle"] if self.render_enabled else None
            self.card_ref, self.lore_ref = c["persona"]["card"], c["persona"]["lore"]
        except (KeyError, TypeError) as error:
            raise PackageError("missing_base_component") from error
        self.native_entry = read_json(self.resolve(self.native_ref)) if self.render_enabled else None
        need(not self.render_enabled or isinstance(self.native_entry, dict) and self.native_entry.get("format") == package_format.VERSION, OTHER_VERSION)
        card, game = self.card(), self.game_data() if self.game_ref is not None else None
        need(card.get("name") == self.name and (game is None or game.get("id") == self.id and game.get("name") == self.name),
             "component_identity_mismatch")
        from brain.lorebook import Lorebook
        from brain.persona import check_card, render_persona
        try:
            check_card(card)
            render_persona(card)
            Lorebook(self.resolve(self.lore_ref))
        except (KeyError, TypeError, ValueError) as error:
            raise PackageError(f"invalid_persona_or_lore: {type(error).__name__}: {error}") from error
        if game is not None:
            need(isinstance(game.get("fields"), list) and all(isinstance(x, dict) and
                 isinstance(x.get("key"), str) and x["key"] and isinstance(x.get("label"), str) and x["label"] and
                 (x.get("value") is None or isinstance(x["value"], str)) and
                 isinstance(x.get("source"), str) and x["source"] for x in game["fields"]), "invalid_game_data_provenance")
            need(len({x['key'] for x in game['fields']}) == len(game['fields']), "duplicate_game_data_key")
        self.gender = next((GENDERS.get(x.get("value")) for x in game["fields"] if x["label"] == "性别"), None) if game is not None else None
        self.voice_enabled = c.get("voice") is not None
        self.voice_references = {}  # language -> its reference clips, the first the default
        if self.voice_enabled:
            need(isinstance(c["voice"], dict) and all(isinstance(c["voice"].get(k), str) and c["voice"][k]
                 for k in ("character", "language")), "invalid_voice_profile")
            if "model" in c["voice"]:
                self.voice_references = self._voice_references(c["voice"]["model"], c["voice"]["language"])
        if not self.render_enabled: return
        entry = self.native_entry
        # The renderers decode these for every character of the published bundle: one missing field fails it whole.
        for field in NATIVE_FIELDS:
            need(isinstance(entry.get(field), dict) and isinstance(entry[field].get("file"), str),
                 "invalid_native_entry: " + field)
        need(isinstance(entry.get("default_clip"), str), "invalid_native_entry: default_clip")

    @staticmethod
    def _voice_references(model, language):
        """voice_references of a voice component's model part; no clip is read."""
        need(isinstance(model, dict), "invalid_voice_model")
        languages = model.get("languages")
        need(isinstance(languages, dict) and languages and set(languages) <= set(VOICE_LANGUAGES), "invalid_voice_model")
        need(language in languages, "voice_language_not_in_model")
        for code, entry in languages.items():
            # emotions, default_for (voice providers): optional.
            need(isinstance(entry, dict) and isinstance(entry.get("references"), list)
                 and entry["references"] and all(isinstance(r, dict) and "file" in r for r in entry["references"])
                 and all(isinstance(r.get(key, []), list) and all(isinstance(e, str) for e in r.get(key, []))
                         for r in entry["references"] for key in ("emotions", "default_for")),
                 "invalid_voice_model: " + code)
            for reference in entry["references"]:
                text = reference.get("text")
                need(isinstance(text, str) and text.strip(), "missing_voice_reference_text: " + code)
                need(relative(reference["file"]).startswith(UNPACKED), "invalid_voice_model: " + code)
        return {code: entry["references"] for code, entry in languages.items()}

    @property
    def vulkan_frame(self):
        """Whether the native bundle names the frame table the Windows renderer needs."""
        frame = (self.native_entry or {}).get("vulkan_frame")
        return isinstance(frame, dict) and isinstance(frame.get("file"), str)

    def row(self, library):
        """Its catalog row; the shell starts her from it, before any package is opened."""
        row = dict(id=self.id, version=self.version, package=self.path.relative_to(library).as_posix(), name=self.name, gender=self.gender,
                   render=self.render_enabled, vulkan_frame=self.vulkan_frame)
        if own_model(self.document) and "worn_by" in self.document["origin"]: row["worn_by"] = self.document["origin"]["worn_by"]
        return row

    def size(self):
        """The bytes of every file, the overlay's in place of the package file's of the same name."""
        sizes = {name: size for name, (_, size) in self.root._archive.entries.items()}
        if self.has_overlay(): sizes.update((path.relative_to(self.overlay).as_posix(), path.stat().st_size) for path in self.overlay.rglob("*") if path.is_file())
        return sum(sizes.values())

    @property
    def key(self):
        """What a cache of the package's content compares; the last item is the overlay's mtime in ns or None."""
        try: overlay = self.overlay.stat().st_mtime_ns if self.overlay is not None else None
        except FileNotFoundError: overlay = None
        return (self.id, self.version, self.path.name, overlay)

    @property
    def build_key(self):
        """What a cache of the installed build compares: `key` without the overlay."""
        return self.key[:3]

    @property
    def key_text(self):
        """The package key the wire carries."""
        return f"{self.id}@{self.path.stem}#{self.key[3] or 0}"

    @property
    def stamp(self):
        """What tells the package from what another change makes of it: its file, whose name a removed one frees, and its overlay."""
        file = self.path.stat()
        return (*self.key, file.st_size, file.st_mtime_ns)

    def content_mark(self):
        """What tells its files, the overlay's in place of the package file's, from those of another build of the character."""
        with zipfile.ZipFile(self.path) as archive: files = {i.filename: (i.CRC, i.file_size) for i in archive.infolist()}
        if self.has_overlay():
            for path in self.overlay.rglob("*"):
                if path.is_file() and not file_manager_file(path.name):
                    data = path.read_bytes(); files[path.relative_to(self.overlay).as_posix()] = (zlib.crc32(data), len(data))
        return hashlib.sha256(json_bytes(files)).hexdigest()[:16]

    def shipped(self, name):
        """The JSON document name without the overlay's."""
        return read_json(PackagePath(self.root._archive, None) / name)

    def has_overlay(self): return self.overlay is not None and self.overlay.is_dir()

    def resolve(self, ref):
        return referenced(self.root, ref)

    def named(self, folder, name):
        return self.root / folder / relative(name)

    def unpacked_path(self, ref):
        """The filesystem path of a reference clip of a library's package, for another process to open: the overlay's file, else
        the unpacked copy, written now in a library copied without them."""
        name = ref["file"]
        changed = (self.root / name)._file()
        if changed is None and not self.unpacked.exists():
            with Library(self.unpacked.parents[2])._locked():
                if not self.unpacked.exists(): Library._unpack(self, self.unpacked)
        return changed or self.unpacked / name

    def files(self):
        """The entry name of every file but character.json and file_manager_file ones."""
        return sorted(name for name in self.root._names() if name != "character.json" and
                      not file_manager_file(name.rpartition("/")[2]) and self.root.joinpath(name).is_file())

    def card(self): return read_json(self.resolve(self.card_ref))
    def game_data(self): return read_json(self.resolve(self.game_ref))
    def bubbles(self): return self.game_data().get("bubbles", {}) if self.game_ref is not None else {}

    def taste(self):
        """{"picks", "topics"} of the gifts she likes (character.gifts); None for a character whose game data has none."""
        return self.game_data().get("taste") if self.game_ref is not None else None

    def stickers(self, fan=True):
        """[{"name", "file", "means": what sending it tells the user, in English, "fan": True for one the game's makers did not draw}]
        of the pictures she sends in the chat; fan: those too."""
        ref = self.components.get("ui", {}).get("stickers")
        return [one for one in read_json(self.resolve(ref))["stickers"] if fan or not one.get("fan")] if ref else []


@contextmanager
def merged_entries(package, names):
    """{name: data} for container.write: an overlay file by its path, a package entry as a view of the mapped package
    file, valid inside the block."""
    with open(package.path, "rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
        views, entries = [], {}
        try:
            for name in names:
                changed = package.root.joinpath(name)._file()
                if changed is not None: entries[name] = changed; continue
                start, size = package.root._archive.span(name, stream)
                views.append(memoryview(mapped)[start:start + size]); entries[name] = views[-1]
            yield entries
        finally:
            entries.clear()
            for view in views: view.release()


def _plain_entry(path, kind):
    """Check a file or directory without following a symlink or Windows reparse point."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return kind(info.st_mode) and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT


def _same_entry(path, entry):
    """Whether the file path has the PackagePath entry's bytes, or the same JSON document."""
    if not entry.is_file(): return False
    data, theirs = path.read_bytes(), entry.read_bytes()
    return data == theirs or path.suffix == ".json" and json_bytes(read_json(path)) == json_bytes(read_json(entry))


class Library:
    def __init__(self, root, catalog_name=CURRENT_CATALOG):
        # On Windows the \\?\ form: an overlay's deepest files pass MAX_PATH.
        self.root = Path(long_path(Path(root).resolve()))
        self.catalog_name = catalog_name

    @contextmanager
    def _locked(self, blocking=True, name=".lock"):
        self.root.mkdir(parents=True, exist_ok=True)
        with os.fdopen(open_private_file(self.root / name, os.O_RDWR | os.O_CREAT), "r+b") as lock:
            need(stat.S_ISREG(os.fstat(lock.fileno()).st_mode), "invalid_library_lock")
            lock_file(lock, blocking=blocking)
            yield

    @contextmanager
    def staging(self):
        """An empty directory for the files of a change to a character's outfits or motions, which take minutes to make: for
        the one that runs, any other is busy. A prune deletes what a killed one left there, and of remembered."""
        from motion.zip_import import fail
        with ExitStack() as held:
            try: held.enter_context(self._locked(blocking=False, name=STAGE_LOCK))
            except BlockingIOError: fail("busy", "another import is running in " + plain_path(self.root))
            self.settle()
            stage = self.root / STAGE
            shutil.rmtree(stage, ignore_errors=True); stage.mkdir(exist_ok=True)
            # Of its own: Windows leaves what another process holds open.
            try: yield Path(tempfile.mkdtemp(dir=stage))
            finally: shutil.rmtree(stage, ignore_errors=True)

    def snapshot(self):
        path = self.root / self.catalog_name
        if not path.exists():
            need(self.catalog_name == CURRENT_CATALOG, "missing_catalog")
            return dict(schema=SCHEMA, revision=0, characters=[], unread=[])
        doc = read_json(path)
        # Writers must not overwrite a catalog they cannot read; they write the bad entries (unread) back as they are.
        need(isinstance(doc, dict) and isinstance(doc.get('characters'), list), 'unsupported_catalog_schema')
        kept, doc['unread'] = {}, []
        for entry in doc['characters']:
            if catalog_row(entry) and entry['id'] not in kept: kept[entry['id']] = entry
            else: doc['unread'].append(entry)
        doc['characters'] = list(kept.values())
        if doc.get('default_character') not in list(kept): doc.pop('default_character', None)
        if type(doc.get('revision')) is not int: doc['revision'] = 0
        return doc

    def overlay_dir(self, character, version): return self.root / "user" / character / version

    def imports_dir(self, character):
        """The user's import records and kept sources of character."""
        return self.root / "user" / character / "imports"

    def update_file(self, character, file):
        """The card of the update to character's package file: a prune deletes those of packages no longer installed."""
        return self.imports_dir(character) / f"update-{PurePath(file).stem}.json"

    def kept_update(self, package):
        """(the version, the pack_changes.changes() since) of the update to package the user has not closed the card of; None without
        one that reads."""
        try:
            kept = read_json(self.update_file(package.id, package.path))
            return kept["from"], {tuple(row): (before, now) for *row, before, now in kept["rows"]}
        except DAMAGE: return None

    def _keep_update(self, was, previous, package):
        """Keeps for the card what package, which the catalog does not name yet, changed of previous, whose contents were was (None: unknown
        or not to be told), with what an update before it did that the user has not closed the card of. A failure costs only the card."""
        if not was or not (now := self._contents(package)): return
        from character import pack_changes
        origin, rows = previous.version, pack_changes.changes(was, now)
        if (kept := self.kept_update(previous)) is not None: origin, rows = kept[0], pack_changes.joined(kept[1], rows)
        if rows or origin != package.version:
            self._write_update(package.id, package.path, {"from": origin, "rows": [[*row, *values] for row, values in rows.items()]})

    def _write_update(self, character, file, kept):
        try: write_json(self.update_file(character, file), kept)
        except OSError as error: print(f"{character}: update not told: {plain_text(str(error))}", file=sys.stderr)

    @staticmethod
    def _contents(package):
        """pack_changes.contents of package, None where they cannot be read: the update is then not told."""
        from character import pack_changes
        try: return pack_changes.contents(package)
        except (*DAMAGE, OSError) as error: print(f"{package.id}: update not told: {type(error).__name__}: {plain_text(str(error))}", file=sys.stderr)

    def import_index(self, character, kind):
        return self.imports_dir(character) / kind / "imports.json"

    def read_imports(self, character, kind, schema=None):
        """character's import records of kind; none read as a new index, of schema when given."""
        path = self.import_index(character, kind)
        return read_json(path) if path.exists() else dict(**({"schema": schema} if schema else {}), imports=[])

    def tabled_motions(self, character):
        """{library motion id: {"action", "clip"} its import into character's motion table made}; the import keeps the motion's
        id as the name of its source."""
        return {Path(row["source"]["name"]).stem: {"action": row["action"], "clip": row["clip"]}
                for row in self.read_imports(character, "motion")["imports"]
                if row["removed_at"] is None and row["format"] == "generated"}

    def motion_titles(self, character):
        """{action id: its name now} of character's imported motions and of the dances every character shares; titles holds
        the new names of motions her package came with."""
        named = lambda rows, key: {row[key]: row["title"] for row in rows if row["removed_at"] is None and row[key] is not None}
        motions, dances = self.read_imports(character, "motion"), self.root / "mmd-library" / "index.json"
        return {**motions.get("titles", {}), **named(motions["imports"], "action"),
                **(named(read_json(dances)["entries"], "id") if dances.exists() else {})}

    @staticmethod
    def unpacked_dir(package_file):
        return Path(str(package_file).removesuffix(SUFFIX) + ".unpacked")

    @classmethod
    def prune(cls, catalog, report):
        """Delete what the catalog of a managed library no longer names; skipped while an import writes it."""
        catalog = Path(catalog)
        root = catalog.parent
        if catalog.name != CURRENT_CATALOG or root.parent.name != "character-libraries":
            return "skipped"
        if not all(_plain_entry(path, stat.S_ISDIR) for path in (root.parent, root)):
            return "skipped"
        library = cls(root)
        try:
            with library._locked(blocking=False):
                return library._prune_locked(report)
        except BlockingIOError:
            report("library prune deferred: library writer or import active")
            return "busy"

    def _forgotten(self, character):
        """The mark of a character removed with her outfit and motion imports, until a prune has deleted them all."""
        return self.imports_dir(character) / "forgotten"

    def _prune_locked(self, report):
        """Delete what the catalog does not name in packages/ and user/, but for the outfit and motion imports of a character
        not _forgotten. A file another process holds open on Windows stays until the next prune."""
        if not _plain_entry(self.root / self.catalog_name, stat.S_ISREG):
            return "skipped"
        current = self.snapshot()
        installed = {entry["id"]: entry for entry in current["characters"]}
        named = {entry["package"].casefold() for entry in installed.values()}
        named |= {str(PurePosixPath(package).with_suffix(".unpacked")) for package in named}
        overlays = {f"user/{cid}/{entry['version']}".casefold() for cid, entry in installed.items()}
        # Until the catalog is on disk, a crash can bring back the one before it, which names other files.
        try:
            sync_directory(self.root)
        except OSError as error:
            report(f"library prune deferred: catalog directory sync failed: {plain_text(str(error))}")
            return "skipped"

        def remove(path):
            try:
                if _plain_entry(path, stat.S_ISDIR): shutil.rmtree(path)
                elif path.is_symlink() or path.exists(): path.unlink()
            except OSError as error:
                if getattr(error, "winerror", None) not in IN_USE: report(f"library prune left {plain_path(path)}: {plain_text(str(error))}")

        try: self._settle()
        except (OSError, PackageError) as error:
            report(f"library prune deferred: a stopped change is not settled: {plain_text(str(error))}")
            return "skipped"
        if _plain_entry(self.undo_dir, stat.S_ISDIR):
            for path in self.undo_dir.iterdir():
                if path.name.startswith(".new-"): continue
                if path.name != str(current["revision"]) or (state := self._undo_state()) is not None and self._expired(state): remove(path)
        with suppress(BlockingIOError), self._locked(blocking=False, name=STAGE_LOCK):
            import motion_tool
            for left in (self.root / STAGE, *self.undo_dir.glob(".new-*")): remove(left)
            motion_tool.sweep(self, report)
        if current["unread"]:
            report("library prune skipped: the catalog holds a row it cannot read")
            return "skipped"
        waiting = []
        for top, kept, keep_imports in (("packages", named, False), ("user", overlays, True)):
            if not _plain_entry(self.root / top, stat.S_ISDIR): continue
            for role in (self.root / top).iterdir():
                if not _plain_entry(role, stat.S_ISDIR): remove(role); continue
                entry = installed.get(role.name)
                if keep_imports and (_plain_entry(role / "imports", stat.S_ISDIR) or not os.path.lexists(role / "imports")):
                    forgotten = self._forgotten(role.name)
                    for told in (role / "imports").glob("update*.json"):
                        if entry is None or told.name != self.update_file(role.name, entry["package"]).name: remove(told)
                    if entry is not None: remove(forgotten); waiting += self._settle_model(role, entry["package"], remove)
                    else:
                        for kind in IMPORT_KINDS if forgotten.exists() else ("model",): remove(role / "imports" / kind)
                        if not any(os.path.lexists(role / "imports" / kind) for kind in IMPORT_KINDS): remove(forgotten)
                        with suppress(OSError): (role / "imports").rmdir()
                for child in role.iterdir():
                    if keep_imports and child.name == "imports" or child in waiting: continue
                    if f"{top}/{role.name}/{child.name}".casefold() not in kept: remove(child)
                if not keep_imports or not any(role.iterdir()):
                    with suppress(OSError): role.rmdir()
        return "pruned"

    @property
    def undo_dir(self): return self.root / ".undo"

    def _remember(self, folder, character, before, name, damaged=False):
        """Add to the directory folder what a change to character (display name name) starts from; before: the catalog
        snapshot; damaged: her package is, and undo puts it back as it is."""
        path, own = folder / "state.json", folder / character
        state = read_json(path) if path.exists() else dict(id=os.urandom(8).hex(), at=time.time(), default=before.get("default_character"), changes=[])
        if any(change["character"] == character for change in state["changes"]): return
        entry = next((e for e in before["characters"] if e["id"] == character), None)
        own.mkdir(parents=True)
        if entry is not None:
            if not damaged or (self.root / entry["package"]).is_file(): link(self.root / entry["package"], own / "package")
            if (overlay := self.overlay_dir(character, entry["version"])).is_dir(): shutil.copytree(overlay, own / "overlay", copy_function=link)
        for kind in IMPORT_KINDS:
            if (records := self.imports_dir(character) / kind).is_dir(): shutil.copytree(records, own / kind, copy_function=link)
        try: update = entry and read_json(self.update_file(character, entry["package"]))
        except ValueError: update = None  # none, or only the card does not come back
        write_json(path, dict(state, changes=[*state["changes"], dict(character=character, name=name, entry=entry, damaged=damaged, update=update)]))

    @contextmanager
    def remembered(self, package):
        """What a change to package's character starts from, for publish_overlay's undo; None when it cannot be kept. The caller is
        staging: without its lock a prune deletes this."""
        self.undo_dir.mkdir(exist_ok=True)
        folder = Path(tempfile.mkdtemp(prefix=".new-", dir=self.undo_dir))
        try:
            try: self._remember(folder, package.id, self.snapshot(), package.name)
            except OSError as error: print(f"{package.id}: no undo: {plain_text(str(error))}", file=sys.stderr); yield None
            else: yield folder
        finally: shutil.rmtree(folder, ignore_errors=True)

    def _undo_from(self, before, kept):
        """Make the directory kept what undo goes back to after the publication over before; LAST: what it goes back to now;
        None: nothing. That of now stays until the publication is made."""
        last, new = (self.undo_dir / str(before["revision"] + n) for n in (0, 1))
        shutil.rmtree(new, ignore_errors=True)
        if kept == LAST:
            if last.is_dir(): shutil.copytree(last, new, copy_function=link)
        elif kept is not None: fsutil.replace(kept, new, MOVE_S)

    def _no_undo(self, before, character, error):
        shutil.rmtree(self.undo_dir / str(before["revision"] + 1), ignore_errors=True)
        print(f"{character}: no undo: {plain_text(str(error))}", file=sys.stderr)

    def _remember_change(self, before, changes, undo):
        """_remember for the changes, each (character, name, damaged), made as one under the lock; undo LAST: one change with the last."""
        try:
            self._undo_from(before, LAST if undo == LAST else None)
            for character, name, damaged in changes: self._remember(self.undo_dir / str(before["revision"] + 1), character, before, name, damaged)
        except OSError as error: self._no_undo(before, changes[0][0], error)

    def _undo_state(self):
        """The state.json of the last change; None without one that can be read."""
        try: return read_json(self.undo_dir / str(self.snapshot()["revision"]) / "state.json")
        except PackageError: return None

    @staticmethod
    def _expired(state): return time.time() - state["at"] >= UNDO_S

    def last_change(self):
        """The change undo takes back: {id, at, default, changes: [{character, name, entry: its catalog row before, or None}]};
        None without one, or after UNDO_S."""
        state = self._undo_state()
        return state if state is not None and not self._expired(state) and all(
            ID.fullmatch(c["character"]) and (c["entry"] is None or catalog_row(c["entry"]) and c["entry"]["id"] == c["character"])
            for c in state["changes"]) else None

    def undo_bytes(self):
        """The disk space only undo takes: its files that the library no longer has."""
        folder = self.undo_dir / str(self.snapshot()["revision"])
        return sum(info.st_size for path in folder.rglob("*") if path.is_file() and (info := path.stat()).st_nlink == 1)

    def undo(self, change=None):
        """Put back what the last change, which has the id change when given, started from: packages, overlays and
        import records. Returns the catalog snapshot and the change."""
        with self._locked(), self._undone():
            self._settle()
            self._prune_locked(lambda line: None)  # settles what a stopped publication left
            before, state = self.snapshot(), self.last_change()
            need(state is not None and change in (None, state["id"]), "nothing_to_undo")
            folder, rows, moves = self.undo_dir / str(before["revision"]), {e["id"]: e for e in before["characters"]}, []
            stage = self._undo_stage(before["revision"]); stage.mkdir()
            # Under the revision to come, so that the catalog makes it the shell's to put back.
            if (looks := folder / "looks.json").is_file():
                undone = self.undo_dir / str(before["revision"] + 1); undone.mkdir(); link(looks, undone / "undone.json")

            def ready(kept, live):
                """Have the directory live become what kept is, or go where there is no kept; returns its new directory."""
                new = stage / f"new-{len(moves)}"
                if kept.is_dir(): shutil.copytree(kept, new, copy_function=link)
                if kept.is_dir() or live.exists(): moves.append((live.relative_to(self.root).as_posix(), live.exists()))
                return new

            for c in state["changes"]:
                cid, entry, own = c["character"], c["entry"], folder / c["character"]
                for kind in IMPORT_KINDS: ready(own / kind, self.imports_dir(cid) / kind)
                rows.pop(cid, None)
                if entry is None: continue
                rows[cid] = entry
                overlay = self.overlay_dir(cid, entry["version"])
                built, damaged = ready(own / "overlay", overlay), c.get("damaged", False)
                if damaged and not (own / "package").exists(): continue
                file = self.root / entry["package"]
                file.parent.mkdir(parents=True, exist_ok=True)
                if not file.exists(): link(own / "package", file)
                else: need(os.path.samefile(own / "package", file) or filecmp.cmp(own / "package", file, shallow=False), "upgrade_base_changed")
                if damaged: continue
                package = Package(file)
                if not self.unpacked_dir(file).exists(): self._unpack(package, self.unpacked_dir(file))
                if built.exists(): self._renew(built, overlay)
            write_json(stage / "moves.json", moves)
            for n, (name, there) in enumerate(moves):
                live, new = self.root / name, stage / f"new-{n}"
                if there: fsutil.replace(live, stage / f"old-{n}")
                if new.exists(): live.parent.mkdir(parents=True, exist_ok=True); fsutil.replace(new, live)
                sync_directory(live.parent)
            unread = before.pop("unread")
            default = next((cid for cid in (state["default"], before.pop("default_character", None), *sorted(row["id"] for row in not_worn(rows.values()))) if cid in rows), None)
            snapshot = dict(before, revision=before["revision"] + 1, characters=[rows[cid] for cid in sorted(rows)],
                            **(dict(default_character=default) if default is not None else {}))
            installed = {entry["id"]: entry["package"] for entry in before["characters"]}
            for c in state["changes"]:
                cid = c["character"]
                # A card the user has closed since stays closed.
                if c.get("update") is not None and (cid not in installed or self.update_file(cid, installed[cid]).exists()):
                    self._write_update(cid, c["entry"]["package"], c["update"])
            write_json(self.root / CURRENT_CATALOG, dict(snapshot, characters=snapshot["characters"] + unread))
            self._prune_after()
            return snapshot, state

    def _undo_stage(self, revision): return self.undo_dir / f".back-{revision}"

    def settle(self):
        """_settle, for a change that reads the import records and the overlay before it publishes."""
        if any(self.undo_dir.glob(".back-*")) or any(self.root.glob("user/*/.import-*.tmp")):
            with self._locked(): self._settle()

    def _settle(self):
        """Put back what a change that stopped before its catalog was written moved out. A failure must stop the change that
        follows: its prune would delete that."""
        self._settle_undo()
        current = self.snapshot()
        for entry in current["characters"]:
            role = self.root / "user" / entry["id"]
            if all(_plain_entry(path, stat.S_ISDIR) for path in (role.parent, role)):
                self._settle_overlay(role, entry)
                self._settle_source(role, current["revision"])

    def _settle_undo(self):
        """Take back the moves of an undo that stopped."""
        revision = self.snapshot()["revision"]; stage = self._undo_stage(revision)
        if not stage.exists(): return
        if (undone := self.undo_dir / str(revision + 1)).exists(): shutil.rmtree(undone)
        for n, (name, there) in enumerate(read_json(stage / "moves.json") if (stage / "moves.json").exists() else ()):
            live, old, new = self.root / name, stage / f"old-{n}", stage / f"new-{n}"
            if live.exists() and not new.exists() and (old.exists() or not there): fsutil.replace(live, new)
            if old.exists(): fsutil.replace(old, live)
        shutil.rmtree(stage)

    def packages(self):
        return [self.load_entry(entry) for entry in self.snapshot()["characters"]]

    def package(self, character):
        """The installed package of character, or None."""
        entry = next((e for e in self.snapshot()["characters"] if e["id"] == character), None)
        return None if entry is None else self.load_entry(entry)

    def load_entry(self, entry):
        """Open the package the catalog row entry names, with its overlay."""
        path = self.root / entry["package"]
        package = Package(path, self.overlay_dir(entry["id"], entry["version"]), self.unpacked_dir(path))
        need(package.id == entry["id"] and package.version == entry["version"],
             f"catalog_character_identity_mismatch: entry {entry['id']} {entry['version']} holds {package.id} {package.version}")
        return package

    def damaged_root(self, entry):
        """The package file of entry, only if none of the library's directories on its way is a link."""
        path = self.root
        for part in entry["package"].split("/")[:-1]:
            path /= part
            try: mode = path.lstat().st_mode
            except FileNotFoundError: continue
            need(stat.S_ISDIR(mode) and not os.path.isjunction(path), 'runtime_symlink')
        return self.root / entry["package"]

    def load_or_damage(self, entry):
        """(the usable package, None) or (None, the package file that can be replaced or removed). One that opens with its
        presentation or a JSON file of its overlay unreadable is damaged here."""
        try: return self._readable(self.load_entry(entry)), None
        except DAMAGE as error:
            if refused_read(error): raise
            return None, self.damaged_root(entry)

    def _under_overlay(self, file, entry):
        """The package file with the overlay of the catalog row entry, which may be whole where the package under it cannot be read."""
        return self._readable(Package(file, self.overlay_dir(entry["id"], entry["version"])))

    @staticmethod
    def _readable(package):
        """package, once every JSON file of its overlay and the list of its outfits read."""
        import outfit_tool
        for path in sorted(package.overlay.rglob("*.json")): read_json(path)
        outfit_tool.records(package)
        return package

    def check(self, source):
        """What installing the package file at source would do. relation is new,
        newer, older, same (never of a damaged one) or same_version_different_content to the installed package; outfits_left: the
        outfits it could not take whose mod folder is not kept; installed_package: what install takes as expect_installed; damaged: the installed one is, and
        its imports are not counted; own_model: the installed character is of the user's own model
        or has its source kept."""
        source = Path(source)
        need(source.is_file() and source.suffix.lower() == SUFFIX, "unsupported_package_file")
        package = Package(source)
        character, incoming, name = package.id, package.version, package.name
        entry = next((e for e in self.snapshot()['characters'] if e['id'] == character), None)
        installed = previous = None  # previous: what the user's imports are read from
        if entry is not None:
            try: installed = previous = self._readable(self.load_entry(entry))
            except DAMAGE as error:
                if refused_read(error): raise
                if str(error) == OTHER_VERSION:
                    with suppress(*DAMAGE): previous = self._under_overlay(source, entry)
        if entry is None: relation = "new"
        elif installed is not None and filecmp.cmp(source, installed.path, shallow=False): relation = "same"
        elif entry["version"] == incoming: relation = "same_version_different_content"
        else: relation = "newer" if version_key(incoming) > version_key(entry["version"]) else "older"
        installed_version = entry["version"] if entry is not None else None
        outfits, motions = self.import_counts(previous) if previous is not None else (0, 0)
        left = self._outfits_left(source, previous) if previous is not None and relation != "same" else []
        return dict(id=character, name=name, incoming_version=incoming,
                    installed_version=installed_version, installed_package=entry and self._package_mark(entry), relation=relation, damaged=entry is not None and previous is None, installed_imports=dict(outfits=outfits, motions=motions), outfits_left=left,
                    own_model=installed is not None and own_model(installed.document) or (self.imports_dir(character) / "model").exists())

    def _package_mark(self, entry):
        """What tells the package file of the catalog row entry from another one under its name, which a removed package frees."""
        try: file = (self.root / entry["package"]).stat()
        except FileNotFoundError: return entry["package"]
        return f"{entry['package']}#{file.st_size}#{file.st_mtime_ns}"

    def _outfits_left(self, source, installed):
        """[{id, name}] of installed's outfits without a kept mod folder that the package file source refuses, each tried in a
        directory deleted after."""
        import outfit_tool
        wanted = [e for e in outfit_tool.records(installed) if not outfit_tool.source_dir(self, installed.id, e["appearance"]).is_dir()]
        if not wanted: return []
        names = {e["appearance"]: e["name"] for e in self.read_imports(installed.id, "outfit")["imports"]}
        with self._locked():
            (self.root / "user" / installed.id).mkdir(parents=True, exist_ok=True)
            built = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=self.root / "user" / installed.id))
            try:
                base, left = Package(source, built), []
                for entry in wanted:
                    if entry["appearance"] in outfit_tool.imported(base): continue
                    try:
                        with outfit_tool.undone(built): outfit_tool.graft(base, outfit_tool.donor(self, installed.id, entry["appearance"], installed), entry["appearance"])
                    except outfit_tool.IMPORT_ERRORS: left.append(dict(id=entry["appearance"], name=names.get(entry["appearance"], entry["name"])))
                return left
            finally: shutil.rmtree(built, ignore_errors=True)

    def import_counts(self, package):
        """(outfits, motions): the user's live imports of package's character and the outfits it came with, which an update keeps too;
        an outfit imported again counted once."""
        import outfit_tool
        def live(path, key):
            return [entry for entry in read_json(path).get(key, []) if isinstance(entry, dict) and entry.get("removed_at") is None] \
                if path.exists() else []
        outfits, takes = (live(self.import_index(package.id, kind), "imports") for kind in ("outfit", "motion"))
        return len({entry.get("appearance") for entry in outfits}.union(outfit_tool.imported(package))), len(takes)

    def install(self, source, progress=lambda stage, fraction: None, replace=False, model=None,
                expect=None, expect_installed=None, undo=None):
        """progress(stage, fraction): the fraction of the whole import at which the stage is; replace: the installed
        package of the same ID gives way, whatever its version and damaged or not; model: the directory
        model_tool made with this package, kept as its imports/model, both or neither; expect: the ID the user
        confirmed; expect_installed: check's installed_package, which the user agreed to replace; without it a library with the
        file SHARED takes only a package that was built from the installed one; undo: NEW keeps what this change starts from,
        LAST makes it one change with the last. Returns the catalog snapshot and the names of the user's imports that were in the replaced
        package and not in this one, where they wait for the next."""
        source = Path(source)
        need(source.is_file() and source.suffix.lower() == SUFFIX, "unsupported_package_file")
        progress("read", 0.0)
        package = Package(source)
        need(expect is None or package.id == expect, "invalid_package: the source changed after it was checked")
        kept = read_json(Path(model) / "imports.json") if model is not None else None
        with self._locked(), self._undone():
            self._settle()
            self._prune_locked(lambda line: None)  # settles what a stopped publication left
            before = self.snapshot()
            target = next((entry for entry in before['characters'] if entry['id'] == package.id), None)
            need(expect_installed is None or target is not None and self._package_mark(target) == expect_installed, "upgrade_base_changed")
            if kept is not None:
                imports = self.imports_dir(package.id)
                # _keep_model moves the kept source within user/<id>, which is not to happen in the target of a link.
                for path in (self.root / "user", imports.parent, imports):
                    need(_plain_entry(path, stat.S_ISDIR) or not os.path.lexists(path), "runtime_symlink: " + plain_path(path))
                if "base" in kept: need(any(entry["id"] == kept["base"]["id"] for entry in before["characters"]), "missing_base: " + kept["base"]["id"])
                need(kept["replaces"] is None or target is not None and target["package"] == kept["replaces"], "upgrade_base_changed")
            current, damaged = self.load_or_damage(target) if target is not None else (None, None)
            others = [entry for entry in before["characters"] if entry is not target]
            if current is not None and model is None and expect_installed is None and (self.root / SHARED).exists():
                need(current.content_mark() in (package.content_mark(), *package.document.get("built_from", ())), "upgrade_base_changed: "
                     f"{package.id} {current.version} was installed after this package was built, or it was not built from it; build it again from the installed one")
            if current is not None and not replace:
                if filecmp.cmp(current.path, source, shallow=False): return before, []
                need(current.version != package.version, "same_version_different_content")
            need(replace or target is None, "character_installed_requires_replace")
            destination = self._place(package, progress)
            if undo is not None: self._remember_change(before, [(package.id, package.name, damaged is not None)], undo)
            if kept is not None: self._keep_model(package.id, destination, model, kept)
            # The new overlay is built beside the installed one, and the catalog names both once they are whole.
            overlay = self.overlay_dir(package.id, package.version)
            overlay.parent.mkdir(parents=True, exist_ok=True)
            built = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=overlay.parent))
            same_overlay = target is not None and target["version"] == package.version
            was = self._contents(current) if current is not None and model is None else None  # before its overlay is set aside
            previous = current
            if damaged is not None:
                with suppress(ValueError, OSError, LookupError, TypeError, AttributeError): previous = self._under_overlay(destination, target)
            left, settle = carry(self, Package(destination, built), previous,
                                 lambda fraction: progress("write", 0.6 + 0.35 * fraction), unread=damaged is not None and previous is None)
            progress("publish", 0.95)
            self._trim(built, destination, overlay)
            if same_overlay: self._set_aside(overlay, target["package"])
            elif overlay.exists(): shutil.rmtree(overlay)
            if any(built.iterdir()): fsutil.replace(built, overlay, MOVE_S)
            sync_directory(overlay.parent)
            installed = Package(destination, overlay, self.unpacked_dir(destination))  # opens, before the catalog names it
            self._keep_update(was, current, installed)
            snapshot = self.publish(others + [installed.row(self.root)], before=before)
            try: settle()
            except OSError as error: print(f"{package.id}: import records not written: {plain_text(str(error))}", file=sys.stderr)
            self._prune_after()
        return snapshot, left

    def _prune_after(self):
        """The prune after a change that is published, which its failure does not undo: what it left goes with the next."""
        try: self._prune_locked(lambda line: None)
        except (OSError, ValueError) as error: print(f"library prune deferred: {plain_text(str(error))}", file=sys.stderr)

    @contextmanager
    def _undone(self):
        """When the block fails, what it placed that the catalog does not name goes and what it set aside comes back."""
        try: yield
        except BaseException:
            with suppress(OSError, ValueError): self._prune_locked(lambda line: None)
            raise

    def _trim(self, built, package_file, before):
        """Leave in the directory built, an overlay to be of package_file in place of the overlay before, no file that reads
        as the package's entry and no empty directory."""
        shipped = PackagePath(container.Package(package_file), None)
        # Deepest first: a directory is seen after its files.
        for path in sorted(built.rglob("*"), reverse=True):
            if path.is_dir():
                if not any(path.iterdir()): path.rmdir()
            elif _same_entry(path, shipped / path.relative_to(built).as_posix()): path.unlink()
        Package(package_file, built)
        self._renew(built, before)

    @staticmethod
    def _renew(built, before):
        """Give the overlay directory built a later time than before, the one it takes the place of."""
        # key_text reads the overlay directory's mtime. NTFS keeps 100 ns units, and Windows' clock may not move between two
        # publications.
        now = max(time.time_ns(), (before.stat().st_mtime_ns if before.exists() else time.time_ns()) + 100)
        os.utime(built, ns=(now, now))

    def _set_aside(self, overlay, package=None, name="overlay"):
        """Move overlay, where there is one, to .import-*.tmp/<name>, where _settle_overlay finds one named overlay until the
        next prune; package: the package file it belongs to, when the one to take its place is of another. Returns where."""
        aside = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=overlay.parent)) / name
        if package is not None: fsutil.atomic_write_text(aside.parent / "package", package)
        if overlay.exists(): fsutil.replace(overlay, aside, MOVE_S)
        elif package is not None: aside.mkdir()
        return aside

    @staticmethod
    def _settle_overlay(role, entry):
        """Put back an overlay a publication that stopped set aside under the user directory role: one of the package file
        entry names, or one of no package named while entry's version has none. Any other was replaced and is named so: Windows
        may refuse to delete it while a renderer maps its files."""
        held = role / entry["version"]
        for aside in list(role.glob(".import-*.tmp/overlay")):
            owner = aside.parent / "package"
            if owner.read_text(encoding="utf-8") != entry["package"] if owner.exists() else held.exists():
                with suppress(OSError): os.rename(aside, aside.with_name("cleared"))
                continue
            if held.exists(): shutil.rmtree(held)
            os.rename(aside, held)
            # Empty: the package had no overlay.
            with suppress(OSError): held.rmdir()

    @staticmethod
    def _settle_source(role, revision):
        """Put back the mod folders that a publication over revision, stopped before its catalog, set aside under the user directory role."""
        for aside in role.glob(f".import-*.tmp/source-{revision}/*"):
            held = role / "imports" / "outfit" / aside.name
            if held.exists(): shutil.rmtree(held)
            os.rename(aside, held)

    def _keep_model(self, character, destination, model, kept):
        """Copy the directory model to character's imports/model, its index kept naming the package file destination;
        the one there before is set aside in .import-*.tmp/model, where _settle_model finds it until the next prune."""
        role, held = self.root / "user" / character, self.imports_dir(character) / "model"
        held.parent.mkdir(parents=True, exist_ok=True)
        stage, aside = (Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=role)) / "model" for _ in range(2))
        shutil.copytree(model, stage)
        for path in stage.rglob("*"):
            if path.is_file():
                with path.open("r+b") as copied: os.fsync(copied.fileno())
        write_json(stage / "imports.json", dict(kept, package=destination.relative_to(self.root).as_posix()))
        if held.exists(): fsutil.replace(held, aside, MOVE_S)
        fsutil.replace(stage, held, MOVE_S)
        sync_directory(held.parent)

    @staticmethod
    def _settle_model(role, package, remove):
        """Leave at the user directory role's imports/model the source kept with package, the package file the catalog
        names: one an unfinished install set aside comes back, one of another package goes. All stay while none is known
        to be package's and one does not tell. Returns every .import-*.tmp to leave there."""
        held = role / "imports" / "model"; asides = [*role.glob(".import-*.tmp/model")]; owners = {}
        for path in (held, *asides):
            if not path.exists(): continue
            try: owners[path] = read_json(path / "imports.json").get("package") or None
            except (PackageError, AttributeError): owners[path] = None
        kept = next((path for path, owner in owners.items() if owner == package), None)
        if kept == held: return ()
        if kept is None and None in owners.values(): return [path.parent for path in asides]
        if held in owners: remove(held)
        if kept is None: return ()
        if held.exists(): return [kept.parent]
        held.parent.mkdir(exist_ok=True)
        fsutil.replace(kept, held, MOVE_S)
        return ()

    def _place(self, package, progress):
        """Copy package's file into packages/<id>/ beside its unpacked entries; returns where. -N: the first name
        no file or directory has, nor the catalog, so nothing a reader may hold changes, nor undo puts back."""
        parent = self.root / "packages" / package.id
        parent.mkdir(parents=True, exist_ok=True)
        stem, n = package.version, 1
        state = self._undo_state()
        undone = [c["entry"] for c in state["changes"] if c["entry"]] if state is not None else []
        kept = {entry["package"] for entry in (*self.snapshot()["characters"], *undone)}
        while f"packages/{package.id}/{stem}{SUFFIX}" in kept or (parent / (stem + SUFFIX)).exists() or self.unpacked_dir(parent / (stem + SUFFIX)).exists():
            n += 1; stem = f"{package.version}-{n}"
        destination = parent / (stem + SUFFIX)
        size = package.path.stat().st_size
        need_space(parent, size)
        fd, temporary = tempfile.mkstemp(prefix=".import-", suffix=".tmp", dir=parent)
        try:
            with os.fdopen(fd, "wb") as out, package.path.open("rb") as src:
                done, shown = 0, 0.0
                while chunk := src.read(1 << 22):
                    out.write(chunk); done += len(chunk)
                    if 0.6 * done / size - shown >= 0.01: shown = 0.6 * done / size; progress("read", shown)
                out.flush(); os.fsync(out.fileno())
            progress("write", 0.6)
            # Read back from the copy: the source may change after it was checked.
            copied = Package(temporary)
            need((copied.id, copied.version) == (package.id, package.version), "invalid_package: the source changed while it was copied")
            self._unpack(copied, self.unpacked_dir(destination))
            fsutil.replace(temporary, destination, MOVE_S)
            sync_directory(parent)
        finally: Path(temporary).unlink(missing_ok=True)
        return destination

    @staticmethod
    def _unpack(package, target):
        """Write package's UNPACKED entries as files into the new directory target; without any, nothing."""
        names = [name for name in package.root._archive.entries if name.startswith(UNPACKED)]
        if not names: return
        stage = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=target.parent))
        try:
            for name in names:
                path = stage / name; path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("wb") as out:
                    out.write(package.root._archive.read(name)); out.flush(); os.fsync(out.fileno())
            fsutil.replace(stage, target, MOVE_S)
        finally: shutil.rmtree(stage, ignore_errors=True)

    def remove(self, character, *, forget=False, undo=None):
        """Publish the catalog without character and the looks only she wears, and delete their packages, damaged or not; the default
        moves to another character. forget: her outfit and motion imports go too. undo: as install's."""
        with self._locked():
            self._settle()
            self._prune_locked(lambda line: None)  # settles what a stopped publication left
            before = self.snapshot()
            entries = before['characters']
            target = next((entry for entry in entries if entry['id'] == character), None)
            need(target is not None, 'unknown_character: ' + character)
            gone, changes = [target, *(entry for entry in entries if entry.get("worn_by") == character)], []
            for entry in gone:
                package, damaged = self.load_or_damage(entry)
                changes.append((entry["id"], entry["id"] if package is None else package.name, damaged is not None))
            if undo is not None: self._remember_change(before, changes, undo)
            for entry in gone:
                mark = self._forgotten(entry["id"])
                if not forget: mark.unlink(missing_ok=True)
                elif mark.parent.is_dir(): mark.touch(); sync_directory(mark.parent)
            snapshot = self.publish([entry for entry in entries if entry not in gone], before=before)
            self._prune_locked(lambda line: None)
            return snapshot

    def publish_overlay(self, character, stage, built_from=None, undo=None, imports=None):
        """Make the files of the directory stage the overlay of character's installed package, in place of the one before; they
        are linked, so nothing may write to stage's after it.
        Files that read as the package's entry and empty directories are left out; with nothing left the package has no
        overlay. built_from: the stamp of the package stage was built from; a change published since then refuses
        this one; undo: what remembered gave before the change, or LAST for one that is none of the user's; imports: (kind, character's
        import records of it with this change) and, when it has a new source, the directories (that source, where it is kept). A failure
        leaves the overlay, the records and the source as they were. Returns the package with its new overlay."""
        stage = Path(stage)
        with self._locked():
            self._settle()
            self._prune_locked(lambda line: None)  # settles what a stopped publication left
            before = self.snapshot()
            target = next((entry for entry in before["characters"] if entry["id"] == character), None)
            need(target is not None, "unknown_character")
            current = self.load_entry(target)
            if built_from is not None: need(built_from == current.stamp, "upgrade_base_changed")
            for path in stage.rglob("*"):
                name = path.relative_to(stage).as_posix()
                need(not path.is_symlink() and (path.is_dir() or path.is_file() and container.name_ok(name)), "invalid_overlay_entry: " + name)
            overlay = current.overlay
            overlay.parent.mkdir(parents=True, exist_ok=True)
            work = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=overlay.parent))
            copied, aside, index, records = work / "copied", None, imports and self.import_index(character, imports[0]), work / "imports.json"
            source, held = (imports or ())[2:] or (None, None)
            was = work / f"source-{before['revision']}" / held.name if source else None
            try:
                shutil.copytree(stage, copied, copy_function=link, ignore=skip_file_manager_files)
                self._trim(copied, current.path, overlay)
                kept = any(copied.iterdir())
                if index and index.exists(): link(index, records)
                try:
                    # Before the overlay: were it killed between the two, a motion without a record would stay behind at the next package.
                    if index: write_json(index, imports[1])
                    if source:
                        for folder in (was.parent, held.parent): folder.mkdir(parents=True, exist_ok=True)
                        if held.exists(): fsutil.replace(held, was, MOVE_S)
                        fsutil.replace(source, held, MOVE_S)
                    # An overlay this publication clears is not to come back.
                    aside = self._set_aside(overlay, name="overlay" if kept else "cleared")
                    if kept: fsutil.replace(copied, overlay, MOVE_S)
                    sync_directory(overlay.parent)
                    if undo is not None:
                        try: self._undo_from(before, undo)
                        except OSError as error: self._no_undo(before, character, error)
                    # Readers watch the catalog's revision, which each publication counts up.
                    self.publish(before["characters"], before=before)
                except BaseException:
                    # By renames alone: the disk may be full.
                    if aside is not None:
                        if overlay.exists(): fsutil.replace(overlay, work / "refused", MOVE_S)
                        if aside.exists(): fsutil.replace(aside, overlay, MOVE_S)
                    if records.exists(): fsutil.replace(records, index)
                    elif index: index.unlink(missing_ok=True)
                    if source:
                        if held.exists() and not source.exists(): fsutil.replace(held, source, MOVE_S)
                        if was.exists(): fsutil.replace(was, held, MOVE_S)
                    raise
            finally:
                # Still there, was is the only copy: the prune deletes it once the catalog is out, else _settle_source puts it back.
                if not (was and was.exists()): shutil.rmtree(work, ignore_errors=True)
            self._prune_locked(lambda line: None)
            return self.load_entry(target)

    def publish(self, entries, default=None, *, before=None):
        """entries: the catalog rows; before: the catalog this locked operation read."""
        before, entries = before or self.snapshot(), sorted(entries, key=lambda entry: entry["id"])
        ids = [entry["id"] for entry in entries]
        if default is not None: need(default in ids, "unknown_default_character")
        elif own := [entry["id"] for entry in not_worn(entries)]: default = before["default_character"] if before.get("default_character") in own else own[0]
        # An empty library has no default_character.
        snapshot = dict(schema=SCHEMA, revision=before["revision"] + 1, characters=entries,
                        **(dict(default_character=default) if default is not None else {}))
        fsutil.atomic_write_text(self.root / CURRENT_CATALOG, json_bytes(dict(snapshot, characters=entries + before["unread"])).decode())
        try: sync_directory(self.root)
        except OSError as error: print(f"catalog directory sync failed: {plain_text(str(error))}", file=sys.stderr)
        return snapshot


class Shipped(Exception):
    """The package came with the motion that carry made again."""


def carry(library, base, previous, progress, unread=False):
    """Write the user's outfits and motions into base's overlay, a directory Library.install puts beside the
    installed one: outfits from previous, the package base replaces, or from what the library keeps of them, motions from their
    kept files. An error of outfit_tool.IMPORT_ERRORS leaves one
    import out, which stays in the import records for the next package; any other (disk full) aborts the install. Returns the
    names of those previous had and base lacks (unread: previous is None as its overlay could not be read, and it had every
    recorded one), and a function that writes the records once base is installed."""
    records = {kind: library.read_imports(base.id, kind) for kind in ("outfit", "motion")}
    live = {kind: [e for e in doc["imports"] if e["removed_at"] is None] for kind, doc in records.items()}
    if not any(live.values()) and previous is None: return [], lambda: None
    # Imported only here: the first install of a character needs none of the importers.
    import motion_tool
    import outfit_tool
    if not any(live.values()) and not previous.has_overlay() and not outfit_tool.records(previous): return [], lambda: None
    left = []

    def leave(name, what, error, had=True):
        if had: left.append(name)
        print("%s: %s not carried over: %s: %s" % (base.id, what, type(error).__name__, plain_text(str(error))), file=sys.stderr)
    held, made = set(outfit_tool.imported(base)), set(outfit_tool.imported(previous)) if previous is not None else set()
    known = {e["appearance"]: e for e in live["outfit"]}
    unknown = [e for e in outfit_tool.records(previous) if e["appearance"] not in known] if previous is not None else []
    records["outfit"]["imports"] += unknown; known.update((e["appearance"], e) for e in unknown)
    # Before their files are kept: the prune deletes what no record names, also when settle() cannot write.
    if unknown: write_json(library.import_index(base.id, "outfit"), records["outfit"])
    actions = {row["id"] for row in read_json(motion_tool.pack_folder(base)[1] / "animation/actions.json")["actions"]} if live["motion"] and base.render_enabled else ()
    outfits = [e for a, e in known.items() if a not in held]
    # One that has an id keeps it, unless base came with another motion of that id; one that waited gets the id it had when that is still free.
    takes = sorted((e for e in live["motion"] if e["format"] != "vmd"), key=lambda e: (e["action"] is None, e["action"] in actions, "was" not in e))
    for n, entry in enumerate(outfits):
        progress(n / len(outfits + takes))
        had = unread or entry["appearance"] in made
        try: outfit_tool.carry(library, base, previous if had else None, entry)
        except outfit_tool.IMPORT_ERRORS as error: leave(entry["name"], "outfit " + entry["appearance"], error, had)
    sources = library.import_index(base.id, "motion").parent
    for n, entry in enumerate(takes, len(outfits)):
        progress(n / len(outfits + takes))
        file = lambda key: sources / entry[key]["file"] if entry[key] else None  # noqa: E731
        was = entry["action"] or entry.get("was")
        try:
            need(base.render_enabled, "text_only")
            # In place of a damaged package, previous is base's own file and tells nothing of the user's motion.
            if entry["action"] in actions and previous is not None and previous.path != base.path and motion_tool.same_motion(previous, was, base, was): continue
            with outfit_tool.undone(base.overlay):
                action = motion_tool.motion_import(".pipeline").import_file(
                    base, file("source"), entry["format"], base.overlay, take=entry["take"], title=entry["title"], bgm=file("bgm"),
                    bgm_start=entry["bgm"]["offset_s"] if entry["bgm"] else None, foot_lock=entry["foot_lock"],
                    identity=was and was.removeprefix(entry["format"] + "_"))["action"]
                if entry["action"] in actions and motion_tool.same_motion(base, action["id"], base, was): raise Shipped
        except Shipped: pass
        except outfit_tool.IMPORT_ERRORS as error:
            leave(entry["title"], "motion " + entry["title"], error, entry["action"] is not None)
            entry.update(action=None, clip=None, was=was)
        else: entry["action"], entry["clip"] = action["id"], action["clip"]
    made_again = set(outfit_tool.imported(base)) - held  # not one base came with: the user's of that id still waits

    def settle():
        for kind, doc in records.items():
            if doc["imports"]: write_json(library.import_index(base.id, kind), doc)
        for appearance in made_again: shutil.rmtree(outfit_tool.made_dir(library, base.id, appearance), ignore_errors=True)
    return left, settle


def export_package(package, output, titles, leave=()):
    """Write the new file output: package with its overlay merged in and its motions named as in titles (motion_titles),
    without the entries leave."""
    output = Path(output)
    need(output.suffix == SUFFIX, "unsupported_package_file")
    need(not output.exists(), "output_already_exists")
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".export-", suffix=".tmp", dir=output.parent); os.close(fd)
    try:
        table = package.root / ACTIONS
        rows = read_json(table) if titles and table._file() else {"actions": []}
        renamed = [row for row in rows["actions"] if row["id"] in titles]
        for row in renamed: row["name"] = titles[row["id"]]
        if not package.has_overlay() and not renamed: shutil.copyfile(package.path, temporary)
        else:
            names = [name for name in package.files() if name not in leave]
            with merged_entries(package, ["character.json", *names]) as entries:
                if renamed: entries[ACTIONS] = json_bytes(rows)
                container.write(temporary, entries)
        fsutil.replace(temporary, output, MOVE_S)
    finally: Path(temporary).unlink(missing_ok=True)
