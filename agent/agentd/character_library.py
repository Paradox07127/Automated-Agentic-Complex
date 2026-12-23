"""Character packages, one file each read in place, and one atomic catalog for UI, persona and the renderers.

Library layout:
  current.json                                    the catalog: characters [{id, version, package}], default_character,
                                                  unpacked false in a library that keeps no .unpacked directories
  packages/<id>/<version>[-N].acchar              the package file as imported
  packages/<id>/<version>[-N].unpacked/<entry>    the entries an external process opens by path (UNPACKED)
  user/<id>/<version>/<entry>                     overlay: entries the user's imports changed or added; they win
  user/<id>/imports/<kind>/                       the user's import records and kept sources (outfit, motion); kind model: the
                                                  file and choices a character of the user's own model was made from

Only data is installed. Native resource/ABI/GPU checks remain the renderer's job;
an installed package is not a claim of visual or hardware acceptance.
"""
from contextlib import contextmanager, suppress
import copy
import datetime
import errno
import filecmp
from importlib.resources.abc import Traversable
import io
import json
import mmap
import os
from pathlib import Path, PurePath, PurePosixPath, PureWindowsPath
import re
import shutil
import stat
import sys
import tempfile
import time
from types import SimpleNamespace
import unicodedata
import zipfile
import fsutil
from infra.errors_generated import DETAIL_MAX, ERRORS
from infra.platform import lock_file, long_path, open_private_file, plain_path, plain_text, sync_directory

# The package file format: characters/packaging in a checkout, the app's runtime/content beside agentd in a release.
_AGENTD = Path(__file__).resolve().parent
for _root in (_AGENTD.parent / "content", _AGENTD.parents[1] / "characters" / "packaging"):
    if (_root / "container.py").is_file():
        if str(_root) not in sys.path: sys.path.append(str(_root))
        break
import container

ID = re.compile(r"^[a-z0-9_]+$")
UNINSTALL_INTENT = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
CURRENT_CATALOG = "current.json"
SCHEMA = "endfield-character-library/v2"
SUFFIX = ".acchar"
# A package file's name in packages/<id>/: its version, and -2, -3 ... for a re-import of that version with other bytes.
PACKAGE_NAME = re.compile(r"([0-9]+\.[0-9]+\.[0-9]+)(?:-([2-9]|[1-9][0-9]+))?" + re.escape(SUFFIX))
# The entries written as files beside the package: the voice model and reference audio gsv_server opens by path.
UNPACKED = ("voice/",)
# Windows errors of a delete whose file another process holds open; prune tries again next time.
IN_USE = (5, 32)
EXECUTABLES = {".py", ".pyc", ".sh", ".command", ".dylib", ".so", ".exe", ".dll"}
NATIVE_FIELDS = ("presentation", "actor_archive", "source", "library", "graph", "lighting")
# The largest character.json check reads; the release packages' are under 1 MiB.
MAX_DEFINITION_BYTES = 16 * 1024 * 1024
# A voice component's optional model: gsv.cpp's AR GGUF of one generation, whose shared base set is not in the package.
VOICE_ENGINES = ("gsv-gguf",)
VOICE_VARIANTS = ("v5dev", "v5turbo")
VOICE_LANGUAGES = ("ja", "zh")


def file_manager_file(name):
    """Whether name is a file Finder or Explorer drops into a folder the user browses (AppleDouble ._ files included); never a
    package file. Any case: Windows matches names without it."""
    return name.casefold() in (".ds_store", "thumbs.db", "desktop.ini") or name.startswith("._")


def skip_file_manager_files(directory, names):
    """shutil.copytree's ignore: the names file_manager_file accepts."""
    return {name for name in names if file_manager_file(name)}


def unpacked(name):
    """Whether the package entry name is also written as a file in the package's .unpacked directory."""
    return name.startswith(UNPACKED)


MOTION_MAP = "animation/intent-motion-map.json"
# The fields of a clip's row there that a structure edit (chain_edit) rewrites: what follows it and how long a loop holds.
CHAIN_LINKS = ("next", "exit", "hold_seconds")


class PackageError(ValueError):
    pass


class CatalogSyncUnconfirmed(OSError):
    """The catalog was replaced but its directory sync failed: the change shows and may not be on disk. `character` is the ID
    the install or removal published. An OSError, so agentd's callers keep treating it as the failed sync it is."""
    def __init__(self, character, error):
        super().__init__(error.errno, error.strerror)
        self.character = character


def need(value, reason):
    if not value:
        raise PackageError(reason)


def package_failure(error):
    """(code, detail) of a failed package check on one line: the errors.json code its message starts with and what follows
    it (None for a bare code); else invalid_package with the message, prefixed with its class when it is no PackageError."""
    if isinstance(error, CatalogSyncUnconfirmed): return "catalog_sync_unconfirmed", error.character
    message = " ".join(plain_text(str(error)).split())
    code, _, rest = message.partition(":")
    if code in ERRORS: detail = rest.strip() or None
    else: code, detail = "invalid_package", message if isinstance(error, PackageError) else f"{type(error).__name__}: {message}"
    return code, detail and detail[:DETAIL_MAX]


def version_key(version):
    return tuple(map(int, version.split(".")))


def own_model(document):
    """Whether the character.json document is of a character made from a model of the user's own."""
    origin = document.get("origin")
    return isinstance(origin, dict) and origin.get("kind") == "model"


def package_sources(paths):
    """The package files among paths: a file itself; in a folder each .acchar directly in it, by name."""
    found = []
    for path in map(Path, paths):
        if not path.is_dir(): found.append(path); continue
        for child in sorted(path.iterdir(), key=lambda p: p.name):
            if not child.is_symlink() and child.is_file() and child.suffix.lower() == SUFFIX: found.append(child)
    return list(dict.fromkeys(found))


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def unique_pairs(items):
    result = {}
    for key, value in items:
        need(key not in result, "duplicate_json_key")
        result[key] = value
    return result


def nonfinite(_): need(False, "nonfinite_json")


def _shown(path):
    return str(path) if isinstance(path, PackagePath) else plain_path(path)


def read_json(path):
    """The JSON document at path, a file or a PackagePath."""
    try:
        data = path.read_bytes() if isinstance(path, PackagePath) else Path(path).read_bytes()
        return json.loads(data, object_pairs_hook=unique_pairs, parse_constant=nonfinite)
    except (FileNotFoundError, NotADirectoryError) as error:
        raise PackageError("missing_or_escaping_file: " + _shown(path)) from error
    except (OSError, json.JSONDecodeError, TypeError) as error:
        raise PackageError("invalid_json: " + _shown(path)) from error


def write_json(path, value):
    """Atomic replace in the same directory; readers see an entire snapshot."""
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


def extract_zip(source: Path, stage: Path, *, decode_cp932: bool = False, skip=None, extracted=None) -> list[Path]:
    """The files of the archive at source extracted under stage, leaving out names skip(name) accepts; extracted(item) after
    each member. Nothing is written for an encrypted member or two files a volume that ignores case would merge."""
    items, seen, files = [], set(), []
    with zipfile.ZipFile(source) as archive:
        for item in archive.infolist():
            # zipfile reads a name without the UTF-8 flag as cp437; Japanese archivers write cp932.
            if decode_cp932 and not item.flag_bits & 0x800:
                try: item.filename = item.filename.encode("cp437").decode("cp932")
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
    """A regex of the entry names pathlib's glob pattern matches: * and ? within a name, ** for any directories."""
    text = ""
    for segment in pattern.split("/"):
        if segment == "**": text += "(?:[^/]+/)*"
        else: text += "".join("[^/]*" if c == "*" else "[^/]" if c == "?" else re.escape(c) for c in segment) + "/"
    return re.compile(text.removesuffix("/"))


class PackagePath(Traversable):
    """A file or directory of a package as its readers see it: the overlay directory's file when it has one, else the package
    file's entry. Its parts are entry names; it is no filesystem path (see Package.unpacked_path for one)."""

    def __init__(self, archive, overlay, at=""):
        # archive: the container.Package; overlay: the overlay directory, which need not exist.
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

    def __truediv__(self, other): return self.joinpath(other)

    def _file(self):
        """The overlay's file of this path, or None."""
        if self._overlay is None or not self._at: return None
        path = self._overlay.joinpath(*self._at.split("/"))
        return path if path.is_file() else None

    def _names(self):
        """The names of every file and directory under this path, relative to it."""
        prefix = self._at + "/" if self._at else ""
        names = set()
        for entry in self._archive.entries:
            if entry.startswith(prefix):
                parts = entry[len(prefix):].split("/")
                names.update("/".join(parts[:n]) for n in range(1, len(parts) + 1))
        folder = self._overlay.joinpath(*self._at.split("/")) if self._overlay is not None and self._at else self._overlay
        if folder is not None and folder.is_dir():
            for directory, dirs, files in os.walk(folder):
                base = Path(directory).relative_to(folder).as_posix()
                names.update(n if base == "." else base + "/" + n for n in dirs + [f for f in files if not file_manager_file(f)])
        return names

    def is_file(self): return self._at in self._archive.entries or self._file() is not None

    def is_dir(self):
        if not self._at: return True
        prefix = self._at + "/"
        if any(entry.startswith(prefix) for entry in self._archive.entries): return True
        return self._overlay is not None and self._overlay.joinpath(*self._at.split("/")).is_dir()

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
        path = self._file()
        if mode == "rb": return path.open("rb") if path is not None else io.BytesIO(self.read_bytes())
        if path is not None: return path.open("r", encoding=encoding, errors=errors)
        return io.TextIOWrapper(io.BytesIO(self.read_bytes()), encoding=encoding, errors=errors)


def _aliases(doc, cid):
    aliases = doc.get("aliases", [])
    need(isinstance(aliases, list) and all(isinstance(x, str) and ID.fullmatch(x) and x != cid for x in aliases)
         and len(set(aliases)) == len(aliases), "invalid_alias")
    return aliases


def _check_aliases(packages):
    used = set()
    for package in packages:
        names = {package.id, *package.aliases}
        need(not used.intersection(names), "alias_collision")
        used.update(names)


def _native_entry(native, cid):
    entries = native.get("characters") if isinstance(native, dict) else None
    need(isinstance(entries, list) and len(entries) == 1 and isinstance(entries[0], dict) and entries[0].get("id") == cid,
         "native_character_identity_mismatch")
    return entries[0]


def _check_native_entry(entry):
    """The fields the Mac renderer decodes for every character of the published bundle, which one missing field fails whole."""
    for field in NATIVE_FIELDS:
        need(isinstance(entry.get(field), dict) and isinstance(entry[field].get("file"), str), "invalid_native_entry: " + field)
    for field in ("default_clip", "default_appearance"):
        need(isinstance(entry.get(field), str), "invalid_native_entry: " + field)


def _scene_bytes(package):
    """The bytes of the shared scene objects file package's native bundle names, or None."""
    scene = package.native.get("scene") if package.render_enabled else None
    if scene is None: return None
    folder = PurePosixPath(package.native_ref["file"]).parent
    return referenced(package.root, dict(file=str(folder / scene["objects"]["file"]))).read_bytes()


def _check_scene(old, package):
    """The published bundle carries one scene for every character: package's must be the one the others carry."""
    scene = _scene_bytes(package)
    for other in old if scene is not None else ():
        if other.id == package.id: continue
        try: theirs = _scene_bytes(other)
        except (OSError, ValueError): continue  # a damaged survivor's scene is not compared
        need(theirs in (None, scene), "shared_scene_identity_mismatch")


def _identity(d):
    """(id, version, display name) of the character.json document d, checked; the name is the zh-Hans one, else the first."""
    need(isinstance(d, dict) and isinstance(d.get("id"), str) and ID.fullmatch(d["id"]), "invalid_character_id")
    need(isinstance(d.get("version"), str) and VERSION.fullmatch(d["version"]), "invalid_character_version")
    display = d.get("display")
    names = display.get("name") if isinstance(display, dict) else None
    need(isinstance(names, dict) and all(isinstance(v, str) and v.strip() for v in names.values()) and names, "missing_display_name")
    return d["id"], d["version"], names.get("zh-Hans") or names[sorted(names)[0]]


class Package:
    """One package file read in place, with the overlay directory whose files take the place of its entries of the same name.
    overlay and unpacked are directories that need not exist; a package outside a library has neither."""

    def __init__(self, path, overlay=None, unpacked=None):
        self.path = Path(path)
        try: archive = container.Package(self.path)
        except container.BadPackage as error: raise PackageError(f"invalid_package: {error}") from None
        self.overlay = None if overlay is None else Path(overlay)
        self.unpacked = None if unpacked is None else Path(unpacked)
        self.root = PackagePath(archive, self.overlay)
        need(archive.entries.get("character.json", (0, 0))[1] <= MAX_DEFINITION_BYTES, "character_definition_too_large")
        self.document = d = read_json(self.root / "character.json")
        self.render_enabled = isinstance(d, dict) and isinstance(d.get("components"), dict) and "render" in d["components"]
        self.id, self.version, self.name = _identity(d)
        self.aliases = _aliases(d, self.id)
        capabilities = d.get("capabilities")
        self.capabilities = [x for x in capabilities if isinstance(x, str)] if isinstance(capabilities, list) else []
        self.components = c = d.get("components", {})
        need(isinstance(c, dict), "missing_components")
        # Every package may omit game_data and ui; whatever it includes is checked.
        try:
            self.native_ref = c["render"]["native_bundle"] if self.render_enabled else None
            self.card_ref, self.lore_ref = c["persona"]["card"], c["persona"]["lore"]
            ui = c["ui"] if "ui" in c else {}
            need(isinstance(ui, dict), "missing_base_component")
            self.game_ref = c["game_data"] if "game_data" in c else None
        except (KeyError, TypeError) as error:
            raise PackageError("missing_base_component") from error
        card, game = self.card(), self.game_data() if self.game_ref is not None else None
        need(card.get("name") == self.name and (game is None or game.get("id") == self.id and game.get("name") == self.name),
             "component_identity_mismatch")
        from brain.lorebook import Lorebook
        from brain.persona import render_persona
        try:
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
        self.voice_enabled = c.get("voice") is not None
        # The files of the voice model; export and the distribution seed leave them out.
        self.voice_files = set()
        # Whether gsv.cpp can speak the voice model; a variant it does not know leaves only the local voice off.
        self.voice_model_usable = False
        if self.voice_enabled:
            need(isinstance(c["voice"], dict) and all(isinstance(c["voice"].get(k), str) and c["voice"][k]
                 for k in ("character", "language")), "invalid_voice_profile")
            if "model" in c["voice"]:
                self.voice_files = self._voice_model(c["voice"]["model"], c["voice"]["language"])
                self.voice_model_usable = c["voice"]["model"].get("variant") in VOICE_VARIANTS
        self.native = self.native_entry = None
        if not self.render_enabled: return
        self.native = n = read_json(self.resolve(self.native_ref))
        self.native_entry = _native_entry(n, self.id)
        _check_native_entry(self.native_entry)

    def _voice_model(self, model, language):
        """The files of a voice component's model part; none is read."""
        need(isinstance(model, dict), "invalid_voice_model")
        need(model.get("engine") in VOICE_ENGINES, "unknown_voice_engine")
        languages = model.get("languages")
        need(isinstance(languages, dict) and languages and set(languages) <= set(VOICE_LANGUAGES), "invalid_voice_model")
        need(language in languages, "voice_language_not_in_model")
        files = set()
        for code, entry in languages.items():
            # references: the clips the voice can be prompted with, the first its default
            # emotions: the emotion markers a reference prompts, optional
            # default_for: the voice providers that take the reference as their default, optional
            need(isinstance(entry, dict) and isinstance(entry.get("ar"), dict) and isinstance(entry.get("references"), list)
                 and entry["references"] and all(isinstance(r, dict) and "file" in r for r in entry["references"])
                 and all(isinstance(r.get(key, []), list) and all(isinstance(e, str) for e in r.get(key, []))
                         for r in entry["references"] for key in ("emotions", "default_for")),
                 "invalid_voice_model: " + code)
            files.add(relative(entry["ar"]["file"]))
            for reference in entry["references"]:
                text = reference.get("text")
                need(isinstance(text, str) and text.strip(), "missing_voice_reference_text: " + code)
                files.add(relative(reference["file"]))
        return files

    @property
    def key(self):
        """What a cache of the package's content compares: id, version, package file name and the overlay's modification time."""
        try: overlay = self.overlay.stat().st_mtime_ns if self.overlay is not None else None
        except FileNotFoundError: overlay = None
        return (self.id, self.version, self.path.name, overlay)

    @property
    def key_text(self):
        """The package key the wire carries: <id>@<version>#<overlay revision>, the overlay's mtime in ns, 0 without one."""
        return f"{self.id}@{self.version}#{self.key[3] or 0}"

    def shipped(self, name):
        """The JSON document name as the package file holds it, without the overlay's."""
        return read_json(PackagePath(self.root._archive, None) / name)

    def chains_edited(self):
        """Whether the user's structure edits changed a clip's CHAIN_LINKS; an import adds its clips without any."""
        if self.overlay is None or not self.overlay.joinpath(*MOTION_MAP.split("/")).is_file(): return False
        rows, shipped = read_json(self.root / MOTION_MAP)["clips"], self.shipped(MOTION_MAP)["clips"]
        return any(row.get(field) != shipped.get(clip, {}).get(field) for clip, row in rows.items() for field in CHAIN_LINKS)

    def has_overlay(self): return self.overlay is not None and self.overlay.is_dir()

    def resolve(self, ref):
        return referenced(self.root, ref)

    def named(self, folder, name):
        """The package file name in folder, the name a pack row gives."""
        return self.root / folder / relative(name)

    def unpacked_path(self, ref):
        """The filesystem path of an UNPACKED entry, for another process to open: the overlay's file, else the unpacked copy."""
        name = relative(ref["file"])
        need(unpacked(name) and self.unpacked is not None, "not_unpacked: " + name)
        changed = self.overlay.joinpath(*name.split("/")) if self.overlay is not None else None
        return changed if changed is not None and changed.is_file() else self.unpacked.joinpath(*name.split("/"))

    def files(self):
        """Every file of the package but character.json, by its entry name; what Finder or Explorer adds is left out."""
        return sorted(name for name in self.root._names() if name != "character.json" and
                      not file_manager_file(name.rpartition("/")[2]) and self.root.joinpath(name).is_file())

    def card(self): return read_json(self.resolve(self.card_ref))
    def game_data(self): return read_json(self.resolve(self.game_ref))


@contextmanager
def merged_entries(package, names):
    """{name: data} of package's entries names, for container.write: an overlay file by its path, a package entry as a view of
    the mapped package file, valid inside the block."""
    with open(package.path, "rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
        views, entries = [], {}
        try:
            for name in names:
                changed = package.root.joinpath(name)._file()
                if changed is not None: entries[name] = changed; continue
                start, size = package.root._archive.span(name, mapped)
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
    """Whether the file path reads as the PackagePath entry: the same bytes, or a JSON document the same once written as write_json does."""
    if not entry.is_file(): return False
    data, theirs = path.read_bytes(), entry.read_bytes()
    return data == theirs or path.suffix == ".json" and json_bytes(read_json(path)) == json_bytes(read_json(entry))


class Library:
    def __init__(self, root, catalog_name=CURRENT_CATALOG):
        # On Windows the \\?\ form: an overlay's deepest files pass MAX_PATH, which only it opens without the system's long-path switch.
        self.root = Path(long_path(Path(root).resolve()))
        relative(catalog_name)
        need("/" not in catalog_name, "invalid_catalog_name")
        self.catalog_name = catalog_name
        # Whether this object holds the library lock: an install's reapply publishes through it while the install holds it.
        self._held = False

    @contextmanager
    def _locked(self, blocking=True):
        if self._held: yield; return
        self.root.mkdir(parents=True, exist_ok=True)
        with os.fdopen(open_private_file(self.root / ".lock", os.O_RDWR | os.O_CREAT), "r+b") as lock:
            need(stat.S_ISREG(os.fstat(lock.fileno()).st_mode), "invalid_library_lock")
            lock_file(lock, blocking=blocking)
            self._held = True
            try: yield
            finally: self._held = False

    def snapshot(self):
        path = self.root / self.catalog_name
        if not path.exists():
            need(self.catalog_name == CURRENT_CATALOG, "missing_catalog")
            return dict(schema=SCHEMA, revision=0, characters=[], unread=[])
        doc = read_json(path)
        # Writers must not overwrite a catalog they cannot read; a bad entry is skipped, kept in unread for the writers to
        # write back as it is. unread never reaches current.json as a key.
        need(isinstance(doc, dict) and isinstance(doc.get('characters'), list), 'unsupported_catalog_schema')
        kept, doc['unread'] = {}, []
        for entry in doc['characters']:
            if isinstance(entry, dict) and isinstance(entry.get('id'), str) and ID.fullmatch(entry['id']) and \
                    isinstance(entry.get('package'), str) and isinstance(entry.get('version'), str) and \
                    (name := PACKAGE_NAME.fullmatch(entry['package'].removeprefix(f"packages/{entry['id']}/"))) and \
                    name[1] == entry['version'] and entry['package'] == f"packages/{entry['id']}/{name[0]}" and \
                    entry['id'] not in kept:
                kept[entry['id']] = entry
            else: doc['unread'].append(entry)
        doc['characters'] = list(kept.values())
        if doc.get('default_character') not in list(kept): doc.pop('default_character', None)
        if type(doc.get('revision')) is not int: doc['revision'] = 0
        return doc

    def overlay_dir(self, character, version): return self.root / "user" / character / version

    def imports_dir(self, character):
        """The user's import records and kept sources of character: <kind>/imports.json for kind outfit and motion."""
        return self.root / "user" / character / "imports"

    def import_index(self, character, kind):
        """The path of character's import records of kind, outfit or motion."""
        return self.imports_dir(character) / kind / "imports.json"

    def read_imports(self, character, kind, schema=None):
        """character's import records of kind, outfit or motion; none read as a new index, of schema when given."""
        path = self.import_index(character, kind)
        return read_json(path) if path.exists() else dict(**({"schema": schema} if schema else {}), imports=[])

    @staticmethod
    def unpacked_dir(package_file):
        package_file = Path(package_file)
        return package_file.with_name(package_file.name.removesuffix(SUFFIX) + ".unpacked")

    @classmethod
    def prune(cls, catalog, report):
        """Delete what the catalog of a managed library no longer names, before its readers start."""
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

    def _prune_locked(self, report):
        """Delete every package file, unpacked directory, overlay and leftover .import-*.tmp of packages/ and user/ the catalog
        does not name; user/<id>/imports stays, but for the kept model source of an uninstalled character. A file another process holds open
        on Windows stays until the next prune, and so does the model source set aside that could not come back for it."""
        if not _plain_entry(self.root / self.catalog_name, stat.S_ISREG):
            return "skipped"
        current = self.snapshot()
        # snapshot leaves out a row it cannot read; that row's package and overlay are not to be deleted.
        if current["unread"]:
            report("library prune skipped: the catalog holds a row it cannot read")
            return "skipped"
        named = {entry["package"].casefold() for entry in current["characters"]}
        if current.get("unpacked", True):
            named |= {f"packages/{entry['id']}/{self.unpacked_dir(entry['package']).name}".casefold() for entry in current["characters"]}
        overlays = {f"user/{entry['id']}/{entry['version']}".casefold() for entry in current["characters"]}
        # A failed publication sync can leave a readable pointer to the new package; keep the one before it until the sync works.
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

        for top, kept, keep_imports in (("packages", named, False), ("user", overlays, True)):
            if not _plain_entry(self.root / top, stat.S_ISDIR): continue
            for role in (self.root / top).iterdir():
                if not _plain_entry(role, stat.S_ISDIR): remove(role); continue
                waiting = ()
                if keep_imports and (_plain_entry(role / "imports", stat.S_ISDIR) or not os.path.lexists(role / "imports")):
                    package = next((entry["package"] for entry in current["characters"] if entry["id"] == role.name), None)
                    # The model source of an uninstalled character goes; the motions and outfits the user added to it stay.
                    if package is None and (role / "imports" / "model").exists():
                        remove(role / "imports" / "model")
                        with suppress(OSError): (role / "imports").rmdir()
                    if package is not None: waiting = self._settle_model(role, package, remove)
                # A publish_overlay stopped between its two renames left the overlay in .import-*.tmp/overlay.
                for aside in role.glob(".import-*.tmp/overlay") if keep_imports else ():
                    overlay = next((role / entry["version"] for entry in current["characters"] if entry["id"] == role.name), None)
                    if overlay is not None and not overlay.exists(): os.rename(aside, overlay)
                for child in role.iterdir():
                    if keep_imports and child.name == "imports" or child in waiting: continue
                    if f"{top}/{role.name}/{child.name}".casefold() not in kept: remove(child)
                if not keep_imports or not any(role.iterdir()):
                    with suppress(OSError): role.rmdir()
        return "pruned"

    @property
    def uninstall_dir(self):
        return self.root / ".uninstall-cleanup"

    def uninstall_path(self, character):
        need(ID.fullmatch(character) is not None, "unknown_character")
        return self.uninstall_dir / f"character-{character}.json"

    def discard_uninstall(self, character):
        path = self.uninstall_path(character)
        if path.exists():
            path.unlink()
            sync_directory(path.parent)

    def packages(self):
        snapshot = self.snapshot()
        return [self.load_entry(entry, snapshot) for entry in snapshot["characters"]]

    def package(self, character):
        """The installed package of character, or None; no other character's package is loaded."""
        snapshot = self.snapshot()
        entry = next((e for e in snapshot["characters"] if e["id"] == character), None)
        return None if entry is None else self.load_entry(entry, snapshot)

    def load_entry(self, entry, snapshot):
        """Open the package the entry of the catalog snapshot names, with its overlay."""
        path = self.root / entry["package"]
        unpacked = self.unpacked_dir(path) if snapshot.get("unpacked", True) else None
        package = Package(path, self.overlay_dir(entry["id"], entry["version"]), unpacked)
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

    def load_or_damage(self, entry, snapshot):
        """Return a usable package, or the package file that can be replaced or removed: usable when it opens as a package and
        its character.json parses and names the catalog's id and version."""
        try: return self.load_entry(entry, snapshot), None
        except (ValueError, FileNotFoundError, NotADirectoryError, KeyError, TypeError, AttributeError, IndexError) as error:
            if isinstance(error.__cause__, OSError) and not isinstance(error.__cause__, (FileNotFoundError, NotADirectoryError)):
                raise  # denied or transient I/O is not evidence of damage
            return None, self.damaged_root(entry)

    def _survivors(self, before, target):
        """Every catalog entry but target, loaded; a damaged one is carried forward with its row, its package unread.
        Returns the survivors and the retained catalog rows by ID."""
        survivors, retained = [], {}
        for entry in before["characters"]:
            if entry is target:
                continue
            try:
                survivors.append(self.load_entry(entry, before))
            except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError):
                self.damaged_root(entry)
                survivors.append(SimpleNamespace(id=entry["id"], aliases=[], render_enabled=False))
                retained[entry["id"]] = entry
        return survivors, retained

    def damaged_entries(self):
        """The entries that the recovery UI can offer to replace or remove."""
        result = []
        snapshot = self.snapshot()
        for entry in snapshot['characters']:
            try:
                _, damaged = self.load_or_damage(entry, snapshot)
                if damaged is not None:
                    result.append({'id': entry['id'], 'package': entry['package']})
            except (PackageError, OSError): continue  # an unreadable or unowned path is not a recovery target
        return result

    def check(self, source):
        """What installing the package file at source would do, read from its character.json alone; nothing is written.
        relation is new, newer, older, same, same_version_different_content or damaged to the installed package;
        installed_imports holds its import_counts, none for no or a damaged package; chains_lost: the installed package's
        chains_edited would not come along, since another version starts from its own chains; own_model: the installed character is of
        the user's own model or has its source kept, which goes with the package, damaged or not."""
        source = Path(source)
        need(source.is_file() and source.suffix.lower() == SUFFIX, "unsupported_package_file")
        try: archive = container.Package(source)
        except container.BadPackage as error: raise PackageError(f"invalid_package: {error}") from None
        need("character.json" in archive, "missing_character_definition")
        need(archive.entries["character.json"][1] <= MAX_DEFINITION_BYTES, "character_definition_too_large")
        try: d = json.loads(archive.read("character.json"), object_pairs_hook=unique_pairs, parse_constant=nonfinite)
        except (json.JSONDecodeError, UnicodeDecodeError): raise PackageError("invalid_json: character.json") from None
        character, incoming, name = _identity(d)
        snapshot = self.snapshot()
        entry = next((e for e in snapshot['characters'] if e['id'] == character), None)
        installed, damaged = self.load_or_damage(entry, snapshot) if entry is not None else (None, None)
        if damaged is not None: relation = "damaged"
        elif installed is None: relation = "new"
        elif filecmp.cmp(source, installed.path, shallow=False): relation = "same"
        elif installed.version == incoming: relation = "same_version_different_content"
        else: relation = "newer" if version_key(incoming) > version_key(installed.version) else "older"
        installed_version = entry["version"] if entry is not None else None
        outfits, motions = self.import_counts(installed) if installed is not None else (0, 0)
        return dict(id=character, name=name, incoming_version=incoming,
                    installed_version=installed_version, relation=relation, installed_imports=dict(outfits=outfits, motions=motions),
                    chains_lost=installed is not None and installed.version != incoming and installed.chains_edited(),
                    own_model=installed is not None and own_model(installed.document) or (self.imports_dir(character) / "model").exists())

    def import_counts(self, package):
        """(outfits, motions): the user's live imports of package's character in this library; a shared MMD dance counts once
        package has it baked."""
        def live(path, key):
            return [entry for entry in read_json(path).get(key, []) if isinstance(entry, dict) and entry.get("removed_at") is None] \
                if path.exists() else []
        outfit_index, motion_index = (self.import_index(package.id, kind) for kind in ("outfit", "motion"))
        outfits, takes = live(outfit_index, "imports"), live(motion_index, "imports")
        baked = {read_json(path)["action"] for path in (package.root / "provenance").glob("vmd-*.json")}
        dances = [entry for entry in live(self.root / "mmd-library" / "index.json", "entries") if entry.get("id") in baked]
        return len(outfits), len(takes) + len(dances)

    def _not_carried_over(self, character):
        """Mark each live outfit and motion take import record of character not carried over, as reapply marks one
        it cannot rebuild; returns them as its failures. MMD motions are left to mmd-sync."""
        reason = "damaged_package: the package these imports were made on cannot be read"
        outfits, motions = self.import_index(character, "outfit"), self.import_index(character, "motion")
        outfit_index = read_json(outfits) if outfits.exists() else None
        motion_index = read_json(motions) if motions.exists() else None
        failures = [(("outfit", entry["appearance"]), reason) for entry in (outfit_index or {}).get("imports", [])
                    if isinstance(entry, dict) and "appearance" in entry and entry.get("removed_at") is None]
        failures += [(("motion", entry), reason) for entry in (motion_index or {}).get("imports", [])
                     if isinstance(entry, dict) and entry.get("format") != "vmd" and entry.get("removed_at") is None
                     and entry.get("action") is not None]
        _mark_not_carried(outfit_index, failures)
        if outfit_index is not None: write_json(outfits, outfit_index)
        if motion_index is not None: write_json(motions, motion_index)
        return failures

    def install(self, source, progress=None, replace=False, repair=False, model=None, expect=None):
        # progress(stage, fraction): called as each stage begins; fraction is its share of the whole import.
        # replace: the installed package of the same ID gives way to this one, whatever its version; without it that ID is refused.
        # model: the directory model_tool made with this package; the library keeps a copy as its imports/model, both or neither.
        # expect: the ID the user confirmed; a source that names another is refused.
        # Returns the catalog snapshot, the names of the replaced package's imports that could not be carried to this one and
        # the number of its chain edits that could not.
        progress = progress or (lambda stage, fraction: None)
        source = Path(source)
        need(source.is_file() and source.suffix.lower() == SUFFIX, "unsupported_package_file")
        progress("read", 0.0)
        package = Package(source)
        # _place copies the file and checks the copy against package.
        need(expect is None or package.id == expect, "invalid_package: the source changed after it was checked")
        kept = read_json(Path(model) / "imports.json") if model is not None else None
        with self._locked(), self._model_undone(kept):
            before = self.snapshot()
            target = next((entry for entry in before['characters'] if entry['id'] == package.id), None)
            if kept is not None:
                imports = self.imports_dir(package.id)
                # _keep_model moves the kept source within user/<id>, which is not to happen in the target of a link.
                for path in (self.root / "user", imports.parent, imports):
                    need(_plain_entry(path, stat.S_ISDIR) or not os.path.lexists(path), "runtime_symlink: " + plain_path(path))
                need(any(entry["id"] == kept["base"]["id"] for entry in before["characters"]), "missing_base: " + kept["base"]["id"])
                need(kept["replaces"] is None or target is not None and target["package"] == kept["replaces"], "upgrade_base_changed")
            current, damaged = self.load_or_damage(target, before) if target is not None else (None, None)
            if repair:
                need(damaged is not None, 'invalid_package: the selected package is no longer damaged')
                need(replace, 'character_installed_requires_replace')
            old, retained = self._survivors(before, target)
            _check_aliases(old + [package])
            _check_scene(old, package)
            if current is not None:
                if not replace and filecmp.cmp(current.path, source, shallow=False): return before, [], 0
                need(replace or current.version != package.version, "same_version_different_content")
                need(replace, "character_installed_requires_replace")
            if damaged is not None:
                need(replace, 'character_installed_requires_replace')
            installed = self._place(package, progress, before)
            if kept is not None: self._keep_model(installed, model, kept)
            # Another version's overlay is rebuilt from the package its imports were made on, which is damaged here.
            unbuilt = damaged is not None and target["version"] != installed.version
            progress("publish", 0.95)
            snapshot = self.publish(old + [installed], before=before, retained=retained, character=package.id)
            # The installed entry fences off old cleanup even if its receipt cannot be discarded here.
            with suppress(OSError):
                self.discard_uninstall(package.id)
            failures, chains_left = [], 0
            try:
                # The overlay is per version: another version's is rebuilt from the import records and the chain edits.
                rebuilt = current is not None and current.version != installed.version
                imported, chained = rebuilt and any(self.import_counts(current)), rebuilt and current.chains_edited()
                if imported or chained:
                    (self.root / "user").mkdir(exist_ok=True)
                    work = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=self.root / "user"))
                    try:
                        if imported: failures = reapply(self, installed, current, work)
                        if chained: chains_left = carry_chains(self, current, work / "chains")
                    finally: shutil.rmtree(work, ignore_errors=True)
                    snapshot = self.snapshot()
                elif unbuilt: failures = self._not_carried_over(package.id)
            except BaseException:
                # The catalog this install read comes back, its row of the replaced package as it was.
                back = old + ([SimpleNamespace(id=target["id"])] if target is not None else [])
                self.publish(back, before=dict(before, revision=self.snapshot()["revision"]),
                             retained={**retained, **({target["id"]: target} if target is not None else {})})
                raise
            # What a running process still holds open stays until the shell prunes the library at the next launch.
            self._prune_locked(lambda line: None)
        index = self.import_index(package.id, "outfit")
        outfits = {entry["appearance"]: entry["name"] for entry in read_json(index)["imports"]} if failures and index.exists() else {}
        return snapshot, [outfits.get(record, record) if kind == "outfit" else record["title"] for (kind, record), _ in failures], chains_left

    @contextmanager
    def _model_undone(self, kept):
        """When the block fails with the model source kept: what it placed goes and what it set aside comes back."""
        try: yield
        except BaseException:
            if kept is not None:
                with suppress(OSError, ValueError): self._prune_locked(lambda line: None)
            raise

    def _keep_model(self, installed, model, kept):
        """Put a copy of the directory model at installed's imports/model, its index kept naming the package file it belongs to; the
        one there before is set aside in .import-*.tmp/model, where _settle_model finds it until the next prune."""
        role, held = self.root / "user" / installed.id, self.imports_dir(installed.id) / "model"
        held.parent.mkdir(parents=True, exist_ok=True)
        stage, aside = (Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=role)) / "model" for _ in range(2))
        shutil.copytree(model, stage)
        for path in stage.rglob("*"):
            if path.is_file():
                with path.open("r+b") as copied: os.fsync(copied.fileno())
        write_json(stage / "imports.json", dict(kept, package=installed.path.relative_to(self.root).as_posix()))
        if held.exists(): os.rename(held, aside)
        os.rename(stage, held)
        sync_directory(held.parent)

    @staticmethod
    def _settle_model(role, package, remove):
        """Leave at the user directory role's imports/model the source kept with package, the package file the catalog names: one
        an unfinished install set aside comes back, one of another package goes. All stay while none is known to be package's and one does not tell. Returns every .import-*.tmp
        to leave there."""
        held = role / "imports" / "model"; asides = [*role.glob(".import-*.tmp/model")]; owners = {}
        for path in (held, *asides):
            if not path.exists(): continue
            try: owners[path] = read_json(path / "imports.json").get("package")
            except (PackageError, AttributeError): owners[path] = None
        kept = next((path for path, owner in owners.items() if owner == package), None)
        if kept == held: return ()
        if kept is None and None in owners.values(): return [path.parent for path in asides]
        if held in owners: remove(held)
        if kept is None: return ()
        if held.exists(): return [kept.parent]
        held.parent.mkdir(exist_ok=True)
        os.rename(kept, held)
        return ()

    def _place(self, package, progress, snapshot):
        """Copy package's file to packages/<id>/<version>[-N].acchar beside its unpacked entries, under the held
        lock; returns it installed. -N: the first name no file or directory has, so nothing a reader may hold changes."""
        parent = self.root / "packages" / package.id
        parent.mkdir(parents=True, exist_ok=True)
        stem, n = package.version, 1
        while (parent / (stem + SUFFIX)).exists() or self.unpacked_dir(parent / (stem + SUFFIX)).exists():
            n += 1; stem = f"{package.version}-{n}"
        destination = parent / (stem + SUFFIX)
        size = package.path.stat().st_size
        if size > shutil.disk_usage(parent).free: raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC), plain_path(package.path))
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
            # In a library that keeps them, a package file never stands without its unpacked entries.
            if snapshot.get("unpacked", True): self._unpack(copied, self.unpacked_dir(destination))
            os.rename(temporary, destination)
            sync_directory(parent)
        finally:
            if os.path.exists(temporary): os.unlink(temporary)
        return Package(destination, self.overlay_dir(package.id, package.version), self.unpacked_dir(destination))

    @staticmethod
    def _unpack(package, target):
        """Write package's unpacked entries as files into the new directory target; nothing for a package without any."""
        names = [name for name in package.root._archive.entries if unpacked(name)]
        if not names: return
        stage = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=target.parent))
        try:
            for name in names:
                path = stage.joinpath(*name.split("/")); path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("wb") as out:
                    out.write(package.root._archive.read(name)); out.flush(); os.fsync(out.fileno())
            os.rename(stage, target)
        finally:
            if stage.exists(): shutil.rmtree(stage, ignore_errors=True)

    def keep_unpacked(self, keep):
        """Write every package's missing .unpacked directory and keep them (keep), or delete them all and keep none from now on."""
        with self._locked():
            doc = self.snapshot()
            if keep:
                for entry in doc["characters"]:
                    target = self.unpacked_dir(self.root / entry["package"])
                    if not target.exists(): self._unpack(Package(self.root / entry["package"]), target)
                doc.pop("unpacked", None)
            else: doc["unpacked"] = False
            doc["revision"] += 1
            unread = doc.pop("unread")
            write_json(self.root / CURRENT_CATALOG, dict(doc, characters=doc["characters"] + unread))
            self._prune_locked(lambda line: None)
            return doc

    def remove(self, character, cleanup=None, *, damaged=False):
        """Publish the catalog without character and delete its package; the default moves to another character."""
        with self._locked():
            before = self.snapshot()
            entries = before['characters']
            target = next((entry for entry in entries if entry['id'] == character), None)
            need(target is not None, 'unknown_character: ' + character)
            if damaged:
                need(cleanup is None, 'invalid_payload')
                _, root = self.load_or_damage(target, before)
                need(root is not None, 'invalid_package: the selected package is no longer damaged')
            else:
                self.load_entry(target, before)
            remaining, retained = self._survivors(before, target)
            # Authorization must survive the catalog publication. A still-installed ID is never eligible for cleanup.
            # Every later removal replaces or discards this record before making the ID absent again.
            if cleanup is None:
                self.discard_uninstall(character)
            else:
                state_dir, intent = cleanup
                need(UNINSTALL_INTENT.fullmatch(intent) is not None, "invalid_payload")
                write_json(self.uninstall_path(character), {"intent": intent, "stage": "facts",
                           "state_dir": os.path.normcase(str(Path(state_dir).resolve()))})
            snapshot = self.publish(remaining, before=before, retained=retained, character=character)
            # What a running process still holds open stays until the shell prunes the library at the next launch.
            self._prune_locked(lambda line: None)
            return snapshot

    def publish_overlay(self, character, stage, built_from=None):
        """Make a copy of the directory stage the overlay of character's installed package: its files take the place of the
        package's entries of the same name, what the overlay held before is gone. A file that reads as the package's entry
        (_same_entry) and a directory left empty are left out; with nothing left the package has no overlay. built_from: the
        key_text of the package stage was built from; a change published since then refuses this one. Returns the package with
        its new overlay."""
        stage = Path(stage)
        # Within install the old package stays until its import records are written; install prunes after them.
        nested = self._held
        with self._locked():
            before = self.snapshot()
            target = next((entry for entry in before["characters"] if entry["id"] == character), None)
            need(target is not None, "unknown_character")
            current = self.load_entry(target, before)
            if built_from is not None: need(built_from == current.key_text, "upgrade_base_changed")
            for path in stage.rglob("*"):
                name = path.relative_to(stage).as_posix()
                need(path.is_dir() or path.is_file() and not path.is_symlink() and container.name_ok(name), "invalid_overlay_entry: " + name)
            overlay = current.overlay
            overlay.parent.mkdir(parents=True, exist_ok=True)
            copied = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=overlay.parent))
            try:
                shutil.copytree(stage, copied, dirs_exist_ok=True, ignore=skip_file_manager_files)
                shipped = PackagePath(container.Package(current.path), None)
                # Deepest first: a directory is seen after its files.
                for path in sorted(copied.rglob("*"), reverse=True):
                    if path.is_dir():
                        if not any(path.iterdir()): path.rmdir()
                    elif _same_entry(path, shipped / path.relative_to(copied).as_posix()): path.unlink()
                Package(current.path, copied, current.unpacked)
                # key_text reads the overlay directory's mtime, which copytree copied from stage. NTFS keeps 100 ns units,
                # and Windows' clock may not move between two publications.
                now = max(time.time_ns(), (overlay.stat().st_mtime_ns if overlay.exists() else time.time_ns()) + 100)
                os.utime(copied, ns=(now, now))
                kept, aside = any(copied.iterdir()), None
                if overlay.exists():
                    # prune puts an overlay set aside as .import-*.tmp/overlay back; one this publication clears is not.
                    aside = Path(tempfile.mkdtemp(prefix=".import-", suffix=".tmp", dir=overlay.parent)) / ("overlay" if kept else "cleared")
                    os.rename(overlay, aside)
                try:
                    if kept: os.rename(copied, overlay)
                except OSError:
                    if aside is not None: os.rename(aside, overlay)
                    raise
                sync_directory(overlay.parent)
            finally: shutil.rmtree(copied, ignore_errors=True)
            old, retained = self._survivors(before, target)
            # Each publication counts the catalog's revision up: readers that watch it see the overlay change.
            self.publish(old + [current], before=before, retained=retained)
            if not nested: self._prune_locked(lambda line: None)
            return self.load_entry(target, before)

    def publish(self, packages, default=None, *, before=None, retained=None, character=None):
        # before: the catalog this locked operation read; retained: the rows of carried-forward roles by ID; character: the ID
        # an install or removal publishes, named by catalog_sync_unconfirmed when only the sync after the replace fails.
        if default is not None: need(default in {p.id for p in packages}, "unknown_default_character")
        before = before if before is not None else self.snapshot()
        retained = retained or {}
        entries = [retained.get(package.id) or dict(id=package.id, version=package.version,
                                                    package=package.path.relative_to(self.root).as_posix())
                   for package in sorted(packages, key=lambda x: x.id)]
        if default is None and packages:
            previous_default = before.get('default_character')
            default = previous_default if previous_default in {p.id for p in packages} else packages[0].id
        # An empty library has no default_character.
        payload = dict(schema=SCHEMA, characters=entries, **(dict(default_character=default) if default is not None else {}),
                       **({"unpacked": False} if before.get("unpacked") is False else {}))
        snapshot = dict(payload, revision=before["revision"] + 1)
        fsutil.atomic_write_text(self.root / CURRENT_CATALOG, json_bytes(dict(snapshot, characters=entries + before["unread"])).decode())
        try: sync_directory(self.root)
        except OSError as error:
            if character is not None: raise CatalogSyncUnconfirmed(character, error) from error
            raise
        return snapshot


def _mark_not_carried(outfit_index, failures):
    """Mark the import record of each failure ((kind, record), reason) not carried over: a motion take's record itself, an
    outfit's live records of its appearance in outfit_index, which keep the reason."""
    when = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    for (kind, record), reason in failures:
        if kind == "outfit":
            for entry in (outfit_index or {}).get("imports", []):
                if isinstance(entry, dict) and entry.get("appearance") == record and entry.get("removed_at") is None:
                    entry.update(removed_at=when, migration_failure=reason)
        else: record["removed_at"] = when


def reapply(target, base, previous, work):
    """Publish the overlay of base, the package installed in target (the one Library.install replaced previous with),
    rebuilt from the live imports of previous, the user's package of its character; returns their failures as
    (record, reason). Each import writes into a copy of the overlay the ones before it wrote: graft(package, donor, overlay,
    appearances) and import_file(package, source, format, overlay, ...) see package as base with that overlay. An import that
    cannot be rebuilt is left out and its record marked; an overlay that cannot be published marks every record. Only a
    verdict on the import's data (import_errors) marks a record: any other error (disk full) aborts the install. MMD motions
    are left to mmd-sync, which bakes them again later."""
    outfits, motions = target.import_index(base.id, "outfit"), target.import_index(base.id, "motion")
    if not outfits.exists() and not motions.exists(): return []
    # Imported only here: a library without imports needs none of the importers.
    import motion_tool
    import outfit_tool
    from motion.zip_import import Failure
    # What a malformed import or a file missing from it raises.
    import_errors = (Failure, ValueError, LookupError, TypeError, FileNotFoundError)
    outfit_index = read_json(outfits) if outfits.exists() else None
    motion_index = read_json(motions) if motions.exists() else None
    take = motion_tool.motion_import(".take") if motion_index is not None else None
    # An import base already holds (a file sealed with previous's overlay) stays as it is: importing it again is refused.
    held = set(outfit_tool.imported(base))
    appearances = [a for a in outfit_tool.imported(previous) if a not in held]
    takes = [e for e in (motion_index or {}).get("imports", [])
             if e["format"] != "vmd" and e["removed_at"] is None and e["action"] is not None]
    if takes:
        held = {row["id"] for row in read_json(motion_tool.pack_folder(base)[1] / "animation/actions.json")["actions"]}
        takes = [e for e in takes if e["action"] not in held]
    if not appearances and not takes: return []
    built_from = base.key_text
    overlay, applied, failures = None, [], []

    def stage(name):
        output = work / name
        if overlay is None: output.mkdir()
        else: shutil.copytree(overlay, output)
        return output, Package(base.path, output, base.unpacked)
    for n, appearance in enumerate(appearances):
        try:
            output, current = stage("outfit-%d" % n)
            outfit_tool.graft(current, previous, output, [appearance])
        except import_errors as error:
            shutil.rmtree(work / ("outfit-%d" % n), ignore_errors=True)
            failures.append((("outfit", appearance), "%s: %s" % (type(error).__name__, plain_text(str(error)))))
        else: overlay = output; applied.append(("outfit", appearance))
    for n, entry in enumerate(takes):
        sources = motions.parent
        try:
            output, current = stage("motion-%d" % n)
            report = previous.root / "provenance" / (entry["format"] + "-" + entry["action"][len(entry["format"]) + 1:] + ".json")
            options = read_json(report) if report.exists() else None
            parts = motion_tool.motion_import(".pipeline").import_file(
                current, sources / entry["source"]["file"], entry["format"], output,
                take=options["source"]["take"] if options else 0, title=entry["title"],
                bgm=sources / entry["bgm"]["file"] if entry["bgm"] else None,
                bgm_start=entry["bgm"]["offset_s"] if entry["bgm"] else None,
                foot_lock=options["tracks"]["body"]["foot_lock"] if options else True)
        except import_errors as error:
            shutil.rmtree(work / ("motion-%d" % n), ignore_errors=True)
            failures.append((("motion", entry), "%s: %s" % (type(error).__name__, plain_text(str(error)))))
        else:
            overlay = output; applied.append(("motion", entry))
            entry["action"], entry["clip"] = parts["action"]["id"], parts["action"]["clip"]
    if overlay is not None:
        try: target.publish_overlay(base.id, overlay, built_from=built_from)
        except ValueError as error:
            failures += [(record, "publish_failed: %s" % plain_text(str(error))) for record in applied]
    for (kind, record), reason in failures:
        print("%s: %s import %s not carried over: %s" % (base.id, kind, record if kind == "outfit" else record["title"], reason), file=sys.stderr)
    _mark_not_carried(outfit_index, failures)
    if outfit_index is not None: write_json(outfits, outfit_index)
    if motion_index is not None: take.check_index(motion_index); write_json(motions, motion_index)
    return failures


def carry_chains(target, previous, stage):
    """Publish the overlay of the package installed in target in place of previous with the CHAIN_LINKS previous's overlay
    changed set again, as motion_tool chain sets them, built in the new directory stage. An edit the new package refuses by
    itself (a clip it lacks) is left out; a refusal of their chains leaves them all out. Returns how many edits were left out."""
    import motion_tool
    chain_edit = motion_tool.motion_import(".chain_edit")
    rows, shipped = read_json(previous.root / MOTION_MAP)["clips"], previous.shipped(MOTION_MAP)["clips"]
    names = {field: key for key, field in chain_edit.SET_FIELDS.items()}
    edits = [{"op": "set", "clip": clip, names[field]: row.get(field)} for clip, row in rows.items() for field in CHAIN_LINKS
             if row.get(field) != shipped.get(clip, {}).get(field)]
    base = target.package(previous.id)
    staged = motion_tool.on_stage(base, stage)
    proposal = dict(schema=chain_edit.SCHEMA, character=base.id, package_key=staged.key_text)
    carried = edits
    try: chain_edit.chain_package(staged, stage, dict(proposal, edits=carried))
    except chain_edit.Refused as error:
        refused = {problem["edit"] for problem in error.problems}
        carried = [] if None in refused else [edit for n, edit in enumerate(edits) if n not in refused]
        try:
            if carried: chain_edit.chain_package(staged, stage, dict(proposal, edits=carried))
        except (ValueError, LookupError, TypeError): carried = []
    except (ValueError, LookupError, TypeError): carried = []
    if carried: target.publish_overlay(base.id, stage, built_from=base.key_text)
    left = sorted({edit["clip"] for edit in edits if edit not in carried})
    if left: print("%s: chain edits of %s not carried over" % (base.id, ", ".join(left)), file=sys.stderr)
    return len(edits) - len(carried)


def without_voice_model(package):
    """(character.json bytes, package files) of package as it leaves its owner's devices: one with a voice model loses its
    voice component and the model's files, its character.json rewritten; one without keeps its own (bytes None)."""
    if not package.voice_files: return None, package.files()
    document = copy.deepcopy(package.document)
    del document["components"]["voice"]
    return json_bytes(document), [name for name in package.files() if name not in package.voice_files]


def write_package(package, output, definition=None, names=None):
    """Write the merged entries names (default all) of package to the new file output, character.json as definition when
    given. The caller places output."""
    names = ["character.json", *(package.files() if names is None else names)]
    with merged_entries(package, names) as entries:
        if definition is not None: entries["character.json"] = definition
        container.write(output, entries)


def export_package(package, output):
    """The new file output: a copy of package's file when it has no overlay and no voice model to leave out, else a new
    file of its merged entries without the voice model."""
    output = Path(output)
    need(output.suffix == SUFFIX, "unsupported_package_file")
    need(not output.exists(), "output_already_exists")
    output.parent.mkdir(parents=True, exist_ok=True)
    definition, files = without_voice_model(package)
    fd, temporary = tempfile.mkstemp(prefix=".export-", suffix=".tmp", dir=output.parent); os.close(fd)
    try:
        if definition is None and not package.has_overlay(): shutil.copyfile(package.path, temporary)
        else: write_package(package, temporary, definition, files)
        os.rename(temporary, output)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)
