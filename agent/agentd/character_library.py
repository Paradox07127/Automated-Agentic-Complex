"""Immutable character packages and one atomic catalog for UI, persona and Metal.

Only data is installed. Native resource/ABI/GPU checks remain the renderer's job;
an installed package is not a claim of visual or hardware acceptance.
"""
from contextlib import contextmanager, suppress
import copy
import errno
from functools import cached_property
import hashlib
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import stat
import tempfile
from types import SimpleNamespace
import unicodedata
import zipfile
import fsutil
from infra.errors_generated import DETAIL_MAX, ERRORS
from infra.platform import lock_file, long_path, open_private_file, plain_path, sync_directory
from resource_store import ResourceRepository, clone_or_copy, digest

ID = re.compile(r"^[a-z0-9_]+$")
UNINSTALL_INTENT = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
SHA = re.compile(r"^[0-9a-f]{64}$")
CURRENT_CATALOG = "current.json"
# tempfile.mkdtemp's name: the prefix and 8 characters of its random name sequence.
IMPORT_STAGE = re.compile(r"\.import-[a-z0-9_]{8}")
NATIVE_CATALOG = re.compile(r"native-[0-9a-f]{64}\.json")
EXECUTABLES = {".py", ".pyc", ".sh", ".command", ".dylib", ".so", ".exe", ".dll"}
NATIVE_FIELDS = ("presentation", "actor_archive", "source", "library", "graph", "lighting", "library_ssaa1")
# The Windows frame table.
VULKAN_FIELDS = ("vulkan_frame",)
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


def zip_file_manager_entry(name):
    """An archive member Finder's zips or a browsed folder add: under __MACOSX/, or a file_manager_file."""
    return name.split("/", 1)[0] == "__MACOSX" or file_manager_file(name.rstrip("/").rsplit("/", 1)[-1])


class PackageError(ValueError):
    pass


def need(value, reason):
    if not value:
        raise PackageError(reason)


def package_failure(error):
    """(code, detail) of a failed package check on one line: the errors.json code its message starts with and what follows
    it (None for a bare code); else invalid_package with the message, prefixed with its class when it is no PackageError."""
    message = " ".join(str(error).split())
    code, _, rest = message.partition(":")
    if code in ERRORS: detail = rest.strip() or None
    else: code, detail = "invalid_package", message if isinstance(error, PackageError) else f"{type(error).__name__}: {message}"
    return code, detail and detail[:DETAIL_MAX]


def pack_row(read, *args):
    """read(*args) of pack_rows, its ValueError a PackageError as every package check raises."""
    try: return read(*args)
    except ValueError as error: raise PackageError(str(error)) from None


def version_key(version):
    return tuple(map(int, version.split(".")))


def package_sources(paths):
    """The packages among paths: a file or package folder itself, a package's character.json its folder; in any other folder each
    .endfield-character and each folder with character.json directly in it, by name."""
    found = []
    for path in map(Path, paths):
        # Windows's file panel cannot pick a folder: its character.json stands for it.
        if path.name == "character.json" and path.is_file(): path = path.parent
        if not path.is_dir() or (path / "character.json").exists(): found.append(path); continue
        for child in sorted(path.iterdir(), key=lambda p: p.name):
            if not child.is_symlink() and (child.is_file() and child.suffix.lower() == ".endfield-character" or
                                           child.is_dir() and (child / "character.json").is_file()): found.append(child)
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


def read_json(path):
    try:
        return fsutil.read_json(path, object_pairs_hook=unique_pairs, parse_constant=nonfinite)
    except (FileNotFoundError, NotADirectoryError) as error:
        raise PackageError("missing_or_escaping_file: " + plain_path(path)) from error
    except (OSError, json.JSONDecodeError, TypeError) as error:
        raise PackageError("invalid_json: " + plain_path(path)) from error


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
    for field in (f for f in NATIVE_FIELDS if f != "library_ssaa1"):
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


class Package:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.document = d = read_json(self.root / "character.json")
        self.render_enabled = isinstance(d, dict) and isinstance(d.get("components"), dict) and "render" in d["components"]
        need(isinstance(d, dict) and isinstance(d.get("id"), str) and ID.fullmatch(d["id"]), "invalid_character_id")
        need(isinstance(d.get("version"), str) and VERSION.fullmatch(d["version"]), "invalid_character_version")
        self.id, self.version = d["id"], d["version"]
        # A local change's: the sha256 of the published character.json it derives from; None for a published package.
        self.base_sha256 = d.get("base_sha256")
        display = d.get("display")
        names = display.get("name") if isinstance(display, dict) else None
        need(isinstance(names, dict) and all(isinstance(v, str) and v.strip() for v in names.values()) and names, "missing_display_name")
        self.name = names.get("zh-Hans") or names[sorted(names)[0]]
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
            self.head_ref = ui["head"] if "head" in ui else None
        except (KeyError, TypeError) as error:
            raise PackageError("missing_base_component") from error
        card, game = self.card(), self.game_data() if self.game_ref is not None else None
        need(card.get("name") == self.name and (game is None or game.get("id") == self.id and game.get("name") == self.name),
             "component_identity_mismatch")
        from brain.persona import render_persona
        try:
            render_persona(card)
            from brain.lorebook import Lorebook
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
            need(isinstance(entry, dict) and isinstance(entry.get("ar"), dict) and isinstance(entry.get("reference"), dict),
                 "invalid_voice_model: " + code)
            text = entry["reference"].get("text")
            need(isinstance(text, str) and text.strip(), "missing_voice_reference_text: " + code)
            files.update((relative(entry["ar"]["file"]), relative(entry["reference"]["file"])))
        return files

    @cached_property
    def sha256(self):
        """The SHA-256 of character.json: the package's identity for an upgrade base and stale motion chains."""
        return digest(self.root / "character.json")

    def resolve(self, ref):
        return referenced(self.root, ref)

    def named(self, folder, name):
        """The path of the package file name in folder, the name a pack row gives."""
        return self.root / folder / relative(name)

    def files(self):
        """Every file of the package but character.json, by its path in the package; what Finder or Explorer adds is left out."""
        return sorted(path.relative_to(self.root).as_posix() for path in self.root.rglob("*")
                      if path.is_file() and not file_manager_file(path.name) and path != self.root / "character.json")

    def card(self): return read_json(self.resolve(self.card_ref))
    def game_data(self): return read_json(self.resolve(self.game_ref))

    def view(self):
        return dict(id=self.id, name=self.name, version=self.version, root=plain_path(self.root), definition_sha256=self.sha256,
                    aliases=self.aliases, capabilities=self.capabilities, voice_enabled=self.voice_enabled,
                    persona=plain_path(self.resolve(self.card_ref)), lore=plain_path(self.resolve(self.lore_ref)),
                    head=plain_path(self.resolve(self.head_ref)) if self.head_ref is not None else None,
                    game_data=self.game_data() if self.game_ref is not None else None)


def _plain_entry(path, kind):
    """Check a file or directory without following a symlink or Windows reparse point."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return kind(info.st_mode) and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT


def _retire_import_stage(stage):
    # Keep the lease marker when any payload remains, including an inaccessible path.
    try:
        (stage / "payload").lstat()
    except FileNotFoundError:
        (stage / "lease").unlink(missing_ok=True)
        stage.rmdir()


@contextmanager
def _file_lock(path, blocking=True, *, create=False):
    flags = os.O_RDWR | (os.O_CREAT if create else 0)
    with os.fdopen(open_private_file(path, flags), "r+b") as lock:
        need(stat.S_ISREG(os.fstat(lock.fileno()).st_mode), "invalid_library_lock")
        lock_file(lock, blocking=blocking)
        yield


class Library:
    def __init__(self, root, catalog_name=CURRENT_CATALOG):
        # On Windows the \\?\ form: a package's deepest files pass MAX_PATH, which only it opens without the system's long-path switch.
        self.root = Path(long_path(Path(root).resolve()))
        relative(catalog_name)
        need("/" not in catalog_name, "invalid_catalog_name")
        self.catalog_name = catalog_name
        self.resources = ResourceRepository()

    def snapshot(self):
        path = self.root / self.catalog_name
        if not path.exists():
            need(self.catalog_name == CURRENT_CATALOG, "missing_catalog")
            return dict(schema="endfield-character-library/v1", revision="", characters=[])
        doc = read_json(path)
        # Writers must not overwrite a catalog they cannot read; a bad entry is skipped.
        need(isinstance(doc, dict) and isinstance(doc.get('characters'), list), 'unsupported_catalog_schema')
        kept = {}
        for entry in doc['characters']:
            if isinstance(entry, dict) and isinstance(entry.get('id'), str) and ID.fullmatch(entry['id']):
                kept.setdefault(entry['id'], entry)
        doc['characters'] = list(kept.values())
        if doc.get('default_character') not in list(kept): doc.pop('default_character', None)
        native = doc.get('native_bundle')
        try: need("/" not in relative(native['file']), "escaping_path")
        except (PackageError, KeyError, TypeError): doc.pop('native_bundle', None)
        doc.setdefault('revision', '')
        return doc

    @classmethod
    def prune(cls, catalog, report):
        """Collect superseded files of a managed library before its readers start."""
        catalog = Path(catalog)
        root = catalog.parent
        if catalog.name != CURRENT_CATALOG or root.parent.name != "character-libraries":
            return "skipped"
        if not all(_plain_entry(path, stat.S_ISDIR) for path in (root.parent, root)):
            return "skipped"
        library = cls(root)
        try:
            with _file_lock(library.root / ".lock", blocking=False, create=True):
                return library._prune_locked(report)
        except BlockingIOError:
            report("library prune deferred: library writer or import active")
            return "busy"

    def _prune_locked(self, report):
        catalog = self.root / self.catalog_name
        if not _plain_entry(catalog, stat.S_ISREG):
            return "skipped"
        current = self.snapshot()
        # Validate the references before deleting anything.
        kept = {}
        for entry in current["characters"]:
            ref = entry["definition"]
            relative(ref["file"])
            parts = ref["file"].split("/")
            if (len(parts) != 4 or parts[:2] != ["packages", entry["id"]]
                    or parts[-1] != "character.json"):
                return "skipped"
            kept[entry["id"].casefold()] = parts[2].casefold()
        if "native_bundle" not in current:
            return "skipped"
        native = current["native_bundle"]["file"]
        if not _plain_entry(self.root / native, stat.S_ISREG):
            return "skipped"
        leftovers = list(self.root.iterdir())
        imports = []
        # No new lease can be reserved while we hold the library lock. Close every probe
        # before deleting any stage, including on Windows where an open lease pins its file.
        for stage in leftovers:
            if not IMPORT_STAGE.fullmatch(stage.name) or not _plain_entry(stage, stat.S_ISDIR):
                continue
            lease = stage / "lease"
            if _plain_entry(lease, stat.S_ISREG):
                with _file_lock(lease, blocking=False):
                    pass
                imports.append(stage)

        def remove(path, *, directory):
            try:
                if _plain_entry(path, stat.S_ISDIR if directory else stat.S_ISREG):
                    if directory:
                        shutil.rmtree(path)
                    else:
                        path.unlink()
            except OSError as error:
                report(f"library prune left {path}: {error}")

        # A failed publication sync can leave a readable pointer to the new generation.
        # Preserve the preceding generation until the new pointer can be synced.
        try:
            sync_directory(self.root)
        except OSError as error:
            report(f"library prune deferred: catalog directory sync failed: {error}")
            return "skipped"

        carry = self.root / ".carry"
        carried = {marker.name.casefold() for marker in carry.iterdir()} if _plain_entry(carry, stat.S_ISDIR) else set()
        packages = self.root / "packages"
        if _plain_entry(packages, stat.S_ISDIR):
            for role in packages.iterdir():
                if not _plain_entry(role, stat.S_ISDIR):
                    continue
                name = role.name.casefold()
                if name not in kept:
                    remove(role, directory=True)
                else:
                    for generation in role.iterdir():
                        if generation.name.casefold() != kept[name] and name + "-" + generation.name.casefold() not in carried:
                            remove(generation, directory=True)
        for path in leftovers:
            if NATIVE_CATALOG.fullmatch(path.name) and path.name.casefold() != native.casefold():
                remove(path, directory=False)
            elif path.name.startswith((".install-", ".replaced-")):
                remove(path, directory=True)
        for stage in imports:
            try:
                # Keep the lease if a Windows scanner still pins part of the payload.
                if any(path.name not in ("payload", "lease") for path in stage.iterdir()):
                    continue
                payload = stage / "payload"
                if _plain_entry(payload, stat.S_ISDIR):
                    shutil.rmtree(payload)
                _retire_import_stage(stage)
            except OSError as error:
                report(f"library prune left {stage}: {error}")
        return "pruned"

    @contextmanager
    def _import_stage(self):
        self.root.mkdir(parents=True, exist_ok=True)
        with _file_lock(self.root / ".lock", create=True):
            stage = Path(tempfile.mkdtemp(prefix=".import-", dir=self.root))
            try:
                lease = (stage / "lease").open("x+b")
                try:
                    lock_file(lease)
                except BaseException:
                    lease.close()
                    raise
            except BaseException:
                shutil.rmtree(stage, ignore_errors=True)
                raise
        payload = stage / "payload"
        try:
            payload.mkdir()
            yield payload
        finally:
            shutil.rmtree(payload, ignore_errors=True)
            lease.close()
            # Import has finished; an idle startup can also retire its empty stage.
            with suppress(OSError, PackageError), _file_lock(self.root / ".lock", blocking=False, create=True):
                _retire_import_stage(stage)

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

    def packages(self): return [self.load_entry(entry) for entry in self.snapshot()["characters"]]

    def package(self, character):
        """The installed package of character, or None; no other character's package is loaded."""
        entry = next((e for e in self.snapshot()["characters"] if e["id"] == character), None)
        return None if entry is None else self.load_entry(entry)

    def load_entry(self, entry):
        """Load one definition referenced by a catalog snapshot."""
        package = Package(referenced(self.root, entry["definition"]).parent)
        need(package.id == entry["id"], f"catalog_character_identity_mismatch: entry {entry['id']} holds {package.id}")
        return package

    def damaged_root(self, entry):
        """The affected generation, only if the library owns that exact path and none of its directories is a link."""
        ref = entry['definition']; relative(ref['file'])
        parts = ref['file'].split('/')
        need(len(parts) == 4 and parts[:2] == ['packages', entry['id']] and parts[3] == 'character.json'
             and ID.fullmatch(entry['id']) and re.fullmatch(r'\d+\.\d+\.\d+(?:-[0-9a-f]{12})?', parts[2]),
             'invalid_package: definition is not in the selected character directory')
        path = self.root
        for part in parts[:-1]:
            path /= part
            try: mode = path.lstat().st_mode
            except FileNotFoundError: continue
            need(stat.S_ISDIR(mode) and not os.path.isjunction(path), 'runtime_symlink')
        return path

    def load_or_damage(self, entry):
        """Return a verified package or the owned generation that can be repaired or removed."""
        try: return self.load_entry(entry), None
        except (ValueError, FileNotFoundError, NotADirectoryError, KeyError, TypeError, AttributeError, IndexError) as error:
            if isinstance(error.__cause__, OSError) and not isinstance(error.__cause__, (FileNotFoundError, NotADirectoryError)):
                raise  # denied or transient I/O is not evidence of damage
            return None, self.damaged_root(entry)

    def _retained_publication(self, entry, root):
        """The part of an untouched package needed to republish."""
        cid, ref = entry["id"], entry["definition"]
        doc = read_json(referenced(self.root, ref))
        need(isinstance(doc, dict) and doc.get("id") == cid, "catalog_character_identity_mismatch")
        components = doc.get("components")
        need(isinstance(components, dict), "missing_components")
        aliases = _aliases(doc, cid)
        native_ref = native = native_entry = None
        if "render" in components:
            render = components["render"]
            need(isinstance(render, dict) and "native_bundle" in render, "missing_base_component")
            native_ref = render["native_bundle"]
            native = read_json(referenced(root, native_ref))
            native_entry = _native_entry(native, cid)
        return SimpleNamespace(root=root, id=cid, aliases=aliases, render_enabled=native_ref is not None,
                               native_ref=native_ref, native=native, native_entry=native_entry)

    def _survivors(self, before, target):
        """Every catalog entry but target, loaded; a damaged one is carried forward with its row, its package unread.
        Returns the survivors and the retained catalog rows by ID."""
        survivors, retained = [], {}
        for entry in before["characters"]:
            if entry is target:
                continue
            try:
                survivors.append(self.load_entry(entry))
            except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError):
                survivors.append(self._retained_publication(entry, self.damaged_root(entry)))
                retained[entry["id"]] = entry
        return survivors, retained

    def damaged_entries(self):
        """The entries that the recovery UI can offer to replace or remove."""
        result = []
        for entry in self.snapshot()['characters']:
            try:
                _, damaged = self.load_or_damage(entry)
                if damaged is not None:
                    result.append({'id': entry['id'], 'definition': entry['definition']['file']})
            except (PackageError, OSError): continue  # an unreadable or unowned path is not a recovery target
        return result

    def entries(self): return [package.view() for package in self.packages()]

    def check(self, source):
        """What installing the package folder or archive at source would do, read from its character.json alone; nothing is
        extracted or written. relation is new, newer, older, same, same_version_different_content or damaged to the installed
        package; installed_imports holds its import_counts, none for no or a damaged package."""
        source = Path(source)
        if source.is_dir():
            with (source / "character.json").open("rb") as stream:
                data = stream.read(MAX_DEFINITION_BYTES + 1)
            need(len(data) <= MAX_DEFINITION_BYTES, "character_definition_too_large")
        else:
            need(source.is_file() and source.suffix.lower() == ".endfield-character", "unsupported_package_file")
            with zipfile.ZipFile(source) as archive:
                try: info = archive.getinfo("character.json")
                except KeyError: raise PackageError("missing_character_definition") from None
                need(info.file_size <= MAX_DEFINITION_BYTES, "character_definition_too_large")
                need(not info.flag_bits & 1, "archive_executable_or_link")
                need(info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), "unsupported_archive_compression")
                data = archive.read(info)
        try: d = json.loads(data, object_pairs_hook=unique_pairs, parse_constant=nonfinite)
        except (json.JSONDecodeError, UnicodeDecodeError): raise PackageError("invalid_json: character.json") from None
        need(isinstance(d, dict) and isinstance(d.get("id"), str) and ID.fullmatch(d["id"]), "invalid_character_id")
        need(isinstance(d.get("version"), str) and VERSION.fullmatch(d["version"]), "invalid_character_version")
        display = d.get("display")
        names = display.get("name") if isinstance(display, dict) else None
        need(isinstance(names, dict) and all(isinstance(v, str) and v.strip() for v in names.values()) and names, "missing_display_name")
        entry = next((e for e in self.snapshot()['characters'] if e['id'] == d['id']), None)
        installed, damaged = self.load_or_damage(entry) if entry is not None else (None, None)
        incoming = d["version"]
        definition_sha = hashlib.sha256(data).hexdigest()
        if damaged is not None: relation = "damaged"
        elif installed is None: relation = "new"
        # The installed package, or the published one a local change of it derives from: the user's imports stay.
        elif definition_sha in (installed.sha256, installed.base_sha256): relation = "same"
        elif installed.version == incoming: relation = "same_version_different_content"
        else: relation = "newer" if version_key(incoming) > version_key(installed.version) else "older"
        installed_version = damaged.name.split('-', 1)[0] if damaged is not None else installed.version if installed else None
        outfits, motions = self.import_counts(installed) if installed is not None else (0, 0)
        return dict(id=d["id"], name=names.get("zh-Hans") or names[sorted(names)[0]], incoming_version=incoming,
                    installed_version=installed_version, relation=relation, installed_imports=dict(outfits=outfits, motions=motions))

    def import_counts(self, package):
        """(outfits, motions): the user's live imports of package's character in this library; a shared MMD dance counts once
        package has it baked."""
        def live(path, key):
            return [entry for entry in read_json(path)[key] if entry["removed_at"] is None] if path.exists() else []
        outfits = live(self.root / "outfit-imports" / package.id / "imports.json", "imports")
        takes = live(self.root / "motion-imports" / package.id / "imports.json", "imports")
        baked = {read_json(path)["action"] for path in (package.root / "provenance").glob("vmd-*.json")}
        dances = [entry for entry in live(self.root / "mmd-library" / "index.json", "entries") if entry["id"] in baked]
        return len(outfits), len(takes) + len(dances)

    def import_path(self, source, progress=None, replace=False, repair=False):
        # progress(stage, fraction): called as each stage begins; fraction is its share of the whole import, by measured time.
        progress = progress or (lambda stage, fraction: None)
        source = Path(source)
        if source.is_dir():
            need((source / "character.json").stat().st_size <= MAX_DEFINITION_BYTES, "character_definition_too_large")
            return self.install(source, progress, replace=replace, repair=repair)
        need(source.is_file() and source.suffix.lower() == ".endfield-character", "unsupported_package_file")
        # In the library's own directory: the install links the stage's files there, which needs one volume.
        with self._import_stage() as stage:
            read_share = 0.6
            progress("read", 0.0)
            total, done, shown = 0, 0, 0.0
            def copied(size):
                nonlocal done, shown
                done += size; fraction = read_share * done / max(total, 1)
                if fraction - shown >= 0.01: shown = fraction; progress("read", fraction)
            with zipfile.ZipFile(source) as archive:
                total = sum(item.file_size for item in archive.infolist() if not zip_file_manager_entry(item.filename))
            # zipfile stops each member at its declared size, so this bounds what is written.
            if total > shutil.disk_usage(stage).free: raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC), str(source))
            extract_zip(source, stage, skip=zip_file_manager_entry, extracted=lambda item: copied(item.file_size))
            staged = stage / "character.json"
            need(not staged.is_file() or staged.stat().st_size <= MAX_DEFINITION_BYTES, "character_definition_too_large")
            package = Package(stage)
            return self.install(stage, progress, verified=package, replace=replace, repair=repair)

    def install(self, source, progress=None, verified=None, replace=False, repair=False):
        # verified: source's Package, read from a private stage nothing else writes.
        # replace: the installed package of the same ID gives way to this one, whatever its version; without it that ID is refused.
        # Returns the catalog snapshot and the names of the replaced package's imports that could not be grafted onto this one.
        package = verified or Package(source)
        self.root.mkdir(parents=True, exist_ok=True)
        with (self.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            before = self.snapshot()
            entries = before['characters']
            target = next((entry for entry in entries if entry['id'] == package.id), None)
            current, damaged = self.load_or_damage(target) if target is not None else (None, None)
            if repair:
                need(damaged is not None, 'invalid_package: the selected package is no longer damaged')
                need(replace, 'character_installed_requires_replace')
            old, retained = self._survivors(before, target)
            _check_scene(old, package)
            if current is not None:
                old.append(current)
                # A reinstall with replace writes the package again, which repairs or refreshes its files.
                if current.sha256 == package.sha256 and not replace: return before, []
                need(replace or current.version != package.version, "same_version_different_content")
                need(replace, "character_installed_requires_replace")
                # Its path in the library, refused if a link: deleting it must not follow one out of the library.
                current_root = self.damaged_root(target)
            if damaged is not None:
                need(replace, 'character_installed_requires_replace')
                # Nothing in the damaged generation can serve as canonical bytes for its replacement.
                self.resources = ResourceRepository()
            # The previous package with the user's imports stays until they are grafted onto this one.
            carry = current is not None and any(self.import_counts(current))
            for existing in old:
                if existing.id not in retained: self.resources.register(existing.root)
            if progress: progress("write", 0.6)
            packages = self.materialize(old, package, private=verified is not None, damaged=damaged)
            if carry:
                # Prune keeps the replaced package, the only copy of the imports, while this marker names it.
                marker = self.root / ".carry" / (package.id + "-" + current_root.name)
                marker.parent.mkdir(exist_ok=True); marker.touch(); sync_directory(marker.parent)
            if progress: progress("publish", 0.95)
            snapshot = self.publish(packages, before=before, retained=retained)
            # The installed entry fences off old cleanup even if its receipt cannot be discarded here.
            with suppress(OSError):
                self.discard_uninstall(package.id)
            # What a running process still holds open stays until the shell prunes the library at the next launch.
            previous = damaged if damaged is not None else current_root if current is not None else None
            if previous is not None and not carry: shutil.rmtree(previous, ignore_errors=True)
            if not carry: return snapshot, []
        # reapply publishes through upgrade, which takes the library lock again.
        import distribution_seed
        installed = next(p for p in packages if p.id == package.id)
        work = Path(tempfile.mkdtemp(prefix=".install-", dir=self.root))
        try: failures = distribution_seed.reapply(self, installed, current, work)
        except BaseException:
            self._restore(installed, current)
            marker.unlink(missing_ok=True)
            raise
        finally: shutil.rmtree(work, ignore_errors=True)
        shutil.rmtree(current_root, ignore_errors=True); marker.unlink(missing_ok=True)
        index = self.root / "outfit-imports" / package.id / "imports.json"
        outfits = {entry["appearance"]: entry["name"] for entry in read_json(index)["imports"]} if index.exists() else {}
        return self.snapshot(), [outfits.get(record, record) if kind == "outfit" else record["title"] for (kind, record), _ in failures]

    def _restore(self, installed, previous):
        """Publish previous again in place of installed while the catalog still names installed."""
        with (self.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            before = self.snapshot()
            target = next((entry for entry in before["characters"] if entry["id"] == installed.id), None)
            if target is None or self.root / target["definition"]["file"] != installed.root / "character.json": return
            old, retained = self._survivors(before, target)
            self.publish(old + [previous], before=before, retained=retained)

    def remove(self, character, cleanup=None, *, damaged=False):
        """Publish the catalog without character and delete its package; the default moves to another character."""
        with (self.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            before = self.snapshot()
            entries = before['characters']
            target = next((entry for entry in entries if entry['id'] == character), None)
            need(target is not None, 'unknown_character: ' + character)
            if damaged:
                need(cleanup is None, 'invalid_payload')
                _, root = self.load_or_damage(target)
                need(root is not None, 'invalid_package: the selected package is no longer damaged')
            else:
                self.load_entry(target)
                root = self.root / 'packages' / character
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
            snapshot = self.publish(remaining, before=before, retained=retained)
            # What a running process still holds open stays until the shell prunes the library at the next launch.
            shutil.rmtree(root, ignore_errors=True)
            if damaged:
                with suppress(OSError): root.parent.rmdir()
            return snapshot

    def upgrade(self, source, built_from=None):
        """Publish a higher version of an installed character built from its current package, or a local change of the installed
        package (package_copy.local_change) at its version, under the same catalog path. built_from: the sha256 of the installed
        package a chain of local changes started from; a single change names it as its previous_sha256.

        The base package directory stays on disk until the shell removes it at the next app launch.
        """
        package = Package(source)
        with (self.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            before = self.snapshot()
            target = next((entry for entry in before["characters"] if entry["id"] == package.id), None)
            need(target is not None, "unknown_character")
            current = self.load_entry(target)
            local = package.base_sha256 is not None and package.base_sha256 == (current.base_sha256 or current.sha256)
            need(local and package.version == current.version or version_key(package.version) > version_key(current.version),
                 "upgrade_requires_higher_version")
            # Another change published since this one was built would be silently replaced.
            if local: need((built_from or package.document.get("previous_sha256")) == current.sha256, "upgrade_base_changed")
            old, retained = self._survivors(before, target)
            old.append(current)
            for existing in old:
                if existing.id not in retained: self.resources.register(existing.root)
            return self.publish(self.materialize(old, package), before=before, retained=retained)

    def materialize(self, old, package, private=False, damaged=None):
        """Copy package to a new packages/<id>/<version> under the held lock, or packages/<id>/<version>-<sha256 prefix> while the
        catalog names the first; returns the catalog's packages with it in place of its ID. No directory the catalog names changes.
        private: package is a stage nothing else writes and its caller removes, so its files may be linked."""
        _check_aliases([x for x in old if x.id != package.id] + [package])
        parent = self.root / "packages" / package.id
        destination = parent / package.version
        referenced = {x.root for x in old} | {damaged}
        if destination in referenced: destination = parent / (package.version + "-" + package.sha256[:12])
        stage = Path(tempfile.mkdtemp(prefix=".install-", dir=self.root))
        try:
            for name in ["character.json", *package.files()]:
                self.resources.materialize(package.root / name, stage / name, source_private=private)
            installed = Package(stage)
            parent.mkdir(parents=True, exist_ok=True)
            # No catalog names it: what an earlier install left, unverified.
            if destination.exists():
                left = Path(tempfile.mkdtemp(prefix=".replaced-", dir=self.root))
                destination.rename(left / "package"); shutil.rmtree(left, ignore_errors=True)
            stage.rename(destination)
            installed.root = destination
            self.resources.relocate(stage, destination)
        except ValueError as error:
            raise PackageError(str(error)) from error
        finally:
            if stage.exists(): shutil.rmtree(stage)
        return [x for x in old if x.id != package.id] + [installed]

    def _native_projection(self, package):
        if not package.render_enabled:
            return None, None
        root = PurePosixPath(package.root.relative_to(self.root).as_posix())
        prefix = root / PurePosixPath(package.native_ref["file"]).parent
        entry = copy.deepcopy(package.native_entry)
        for field in NATIVE_FIELDS + VULKAN_FIELDS:
            if field in entry:
                entry[field]["file"] = str(prefix / entry[field]["file"])
        scene = package.native.get("scene")
        if scene is not None:
            scene = dict(scene["objects"], file=str(prefix / scene["objects"]["file"]))
        return entry, scene

    def publish(self, packages, default=None, *, before=None, retained=None):
        # before: the catalog this locked operation read; retained: the rows of carried-forward roles by ID.
        if default is not None: need(default in {p.id for p in packages}, "unknown_default_character")
        retained = retained or {}
        entries, native_entries, scene = [], [], None
        for package in sorted(packages, key=lambda x: x.id):
            prefix = package.root.relative_to(self.root).as_posix()
            entries.append(retained.get(package.id) or dict(id=package.id, definition=dict(file=prefix + "/character.json")))
            entry, shared = self._native_projection(package)
            if entry is not None:
                native_entries.append(entry)
            # Characters sharing a scene each carry a copy of it; the first one's is published.
            if shared is not None and scene is None: scene = dict(objects=shared)
        native = dict(schema="metal-native-character-bundle/v1", characters=native_entries, **(dict(scene=scene) if scene else {}))
        native_bytes = json_bytes(native); sha = hashlib.sha256(native_bytes).hexdigest()
        native_file = "native-" + sha + ".json"; write_json(self.root / native_file, native)
        if default is None and packages:
            previous_default = (before if before is not None else self.snapshot()).get('default_character')
            default=previous_default if previous_default in {p.id for p in packages} else packages[0].id
        # An empty library has no default_character.
        payload = dict(schema="endfield-character-library/v1", characters=entries,
                       native_bundle=dict(file=native_file),
                       **(dict(default_character=default) if default is not None else {}))
        snapshot = dict(payload, revision=hashlib.sha256(json_bytes(payload)).hexdigest())
        write_json(self.root / CURRENT_CATALOG, snapshot)
        return snapshot


def without_voice_model(package):
    """(character.json bytes, package files) of package as it leaves its owner's devices: one with a voice model loses its
    voice component and the model's files, its character.json rewritten; one without keeps its own (bytes None)."""
    if not package.voice_files: return None, package.files()
    document = copy.deepcopy(package.document)
    del document["components"]["voice"]
    return json_bytes(document), [name for name in package.files() if name not in package.voice_files]


def copy_without_voice_model(package, output):
    """package, which has a voice model, copied to the new directory output by without_voice_model; returns output."""
    definition, files = without_voice_model(package)
    for name in files:
        target = output / name; target.parent.mkdir(parents=True, exist_ok=True)
        clone_or_copy(package.root / name, target)
    (output / "character.json").write_bytes(definition)
    return output


def export_package(source, output):
    package = Package(source); output = Path(output)
    need(output.suffix == ".endfield-character", "unsupported_package_file")
    need(not output.exists(), "output_already_exists")
    output.parent.mkdir(parents=True, exist_ok=True)
    definition, files = without_voice_model(package)
    fd, temporary = tempfile.mkstemp(prefix=".export-", dir=output.parent); os.close(fd)
    try:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as archive:
            for name in ["character.json", *files]:
                info = zipfile.ZipInfo(name); info.external_attr = 0o100644 << 16
                with archive.open(info, "w", force_zip64=True) as dst:
                    if name == "character.json" and definition is not None: dst.write(definition); continue
                    with (package.root / name).open("rb") as src: shutil.copyfileobj(src, dst, 1024 * 1024)
        os.rename(temporary, output)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)
