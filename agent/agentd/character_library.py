"""Immutable character packages and one atomic catalog for UI, persona and Metal.

Only data is installed. Native resource/ABI/GPU checks remain the renderer's job;
an installed package is not a claim of visual or hardware acceptance.
"""
from contextlib import contextmanager, suppress
import copy
import hashlib
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import stat
import subprocess
import tempfile
from types import SimpleNamespace
from uuid import uuid4
import zipfile
import fsutil
from character import pack_rows
from infra.errors_generated import DETAIL_MAX, ERRORS
from infra.platform import CLONES_FILES, lock_file, open_private_file, plain_path, sync_directory
import pool_codec
from resource_store import ResourceRepository, clone_or_copy, digest

ID = re.compile(r"^[a-z0-9_]+$")
UNINSTALL_INTENT = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
SHA = re.compile(r"^[0-9a-f]{64}$")
IMPORT_CONFIRMATION = re.compile(r"[0-9a-f]{64}\.[0-9a-f]{64}")
CURRENT_CATALOG = "current.json"
IMPORT_STAGE = re.compile(r"\.importing-[0-9a-f]{32}")
NATIVE_CATALOG = re.compile(r"native-[0-9a-f]{64}\.json")
BASE = {"render.default", "motion.idle", "motion.preview", "persona.dialogue"}
# A package whose components have no render key is text-only and needs only these.
TEXT_ONLY_BASE = {"persona.dialogue"}
EXECUTABLES = {".py", ".pyc", ".sh", ".command", ".dylib", ".so", ".exe", ".dll"}
NATIVE_FIELDS = ("presentation", "actor_archive", "source", "library", "graph", "lighting", "library_ssaa1")
# The Windows frame table.
VULKAN_FIELDS = ("vulkan_frame",)
MAX_FILES = 50000
MAX_BYTES = 32 * 1024 ** 3
# The largest character.json check reads; the release packages' are under 1 MiB.
MAX_DEFINITION_BYTES = 16 * 1024 * 1024
# A voice component's optional model: gsv.cpp's AR GGUF of one generation, whose shared base set is not in the package.
VOICE_ENGINES = ("gsv-gguf",)
VOICE_VARIANTS = ("v5dev", "v5turbo")
VOICE_LANGUAGES = ("ja", "zh")
GGUF_MAGIC = b"GGUF"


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
# Seconds the host may take to load a package's native bundle.
VALIDATE_TIMEOUT = 300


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


def copy_hashed(src, dst):
    """Copies stream src to stream dst; the SHA-256 of the bytes copied."""
    h = hashlib.sha256()
    while chunk := src.read(1024 * 1024): h.update(chunk); dst.write(chunk)
    return h.hexdigest()


def safe_extract_zip(source: Path, stage: Path, *, max_files: int, max_bytes: int, decode_cp932: bool = False, skip=None,
                     written=None) -> list[Path]:
    """Every entry checked before any is written; returns the files written under stage, skipping names skip(name) accepts.
    written(target, sha256) is called after each file is written, with the SHA-256 of its bytes."""
    with zipfile.ZipFile(source) as archive:
        infos = archive.infolist()
        need(0 < len(infos) <= max_files, "archive_file_limit")
        members = []; total = 0; folded = set()
        for item in infos:
            name = item.filename
            # zipfile reads a name without the UTF-8 flag as cp437; Japanese archivers write cp932.
            if decode_cp932 and not item.flag_bits & 0x800:
                try: name = name.encode("cp437").decode("cp932")
                except UnicodeError: pass
            if item.is_dir(): name = name.rstrip("/")
            target = stage / relative(name)
            need(stage in target.parents, "escaping_path")
            need(name.casefold() not in folded, "duplicate_archive_path"); folded.add(name.casefold())
            mode = item.external_attr >> 16
            need(not (stat.S_ISLNK(mode) or (not item.is_dir() and mode & 0o111) or item.flag_bits & 1), "archive_executable_or_link")
            need(item.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), "unsupported_archive_compression")
            total += item.file_size; need(total <= max_bytes, "archive_byte_limit")
            members.append((item, name, target))
        files = []
        for item, name, target in members:
            if skip is not None and skip(name): continue
            if item.is_dir(): target.mkdir(parents=True, exist_ok=True); continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as src, target.open("xb") as dst:
                sha = copy_hashed(src, dst)
            need(target.stat().st_size == item.file_size, "archive_length_mismatch")
            if written is not None: written(target, sha)
            files.append(target)
        return files


def contained(root, value, *, reject_junctions=False):
    # relative() refuses "..", so with no link below root the file cannot resolve outside it.
    relative(value)
    path = str(root)
    for part in value.split("/"):
        path += os.sep + part
        try: mode = os.lstat(path).st_mode
        except (FileNotFoundError, NotADirectoryError): raise PackageError("missing_or_escaping_file: " + value) from None
        need(not stat.S_ISLNK(mode) and not (reject_junctions and os.path.isjunction(path)), "runtime_symlink")
    need(stat.S_ISREG(mode), "missing_or_escaping_file: " + value)
    return root / value


def validate_ref(ref):
    need(isinstance(ref, dict), "invalid_reference")
    relative(ref.get("file"))
    need(isinstance(ref.get("sha256"), str) and SHA.fullmatch(ref["sha256"]), "invalid_sha256")
    need(type(ref.get("byte_count")) is int and ref["byte_count"] >= 0, "invalid_byte_count")


def _matches_ref(indexed, ref):
    return all(indexed.get(key) == ref[key] for key in ("file", "sha256", "byte_count"))


def _indexed_path(root, inventory, ref, *, reject_junctions=False):
    validate_ref(ref)
    expected = inventory.get(ref["file"], {})
    need(_matches_ref(expected, ref), "unindexed_component")
    path = contained(root, ref["file"], reject_junctions=reject_junctions)
    need(path.stat().st_size == ref["byte_count"], "component_length_mismatch")
    return path


def _pinned_metadata(root, ref, mismatch):
    """Read one existing manifest against its published reference, within a write transaction."""
    validate_ref(ref)
    path = contained(root, ref["file"], reject_junctions=True)
    need(path.stat().st_size == ref["byte_count"], mismatch)
    with path.open("rb") as stream:
        raw = stream.read(ref["byte_count"] + 1)
    need(len(raw) == ref["byte_count"] and hashlib.sha256(raw).hexdigest() == ref["sha256"], mismatch)
    try:
        return json.loads(raw, object_pairs_hook=unique_pairs, parse_constant=nonfinite)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise PackageError("invalid_json: " + ref["file"]) from error


SETTING_ID = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
SETTING_CATEGORIES = ("clothing", "accessory", "hair", "color", "other")
# A setting's `icon`: a PNG data URL of at most ICON_BYTES characters.
ICON_PREFIX, ICON_BYTES = "data:image/png;base64,", 32768
TEXTURE_FORMAT = ("dimension", "rd_format_name", "storage_color_space_raw")
TEXTURE_SIZE = ("width", "height", "depth", "mip_count", "face_count", "array_length")


def check_mod_settings(table, appearances, source, indexed):
    """endfield-mod-settings/v1 against the source manifest's draws and texture_variants; indexed(variant) is true for a packaged file."""
    def ok(value, reason): need(value, "invalid_mod_settings:" + reason)
    def label(x): return isinstance(x, str) and 0 < len(x.encode()) <= 64
    ok(isinstance(table, dict) and table.get("schema") == "endfield-mod-settings/v1", "schema")
    ok(isinstance(table.get("appearances"), dict), "shape")
    draws = [d for d in source.get("draws", []) if isinstance(d, dict)]
    variants = source.get("texture_variants", [])
    ok(isinstance(variants, list) and all(isinstance(v, dict) for v in variants), "shape")
    by_id = {v.get("id"): v for v in variants}
    ok(len(by_id) == len(variants), "shape")
    def slots(mesh, names, block=None):
        return [r["texture"] for d in draws if d.get("mesh") == mesh and block in (None, (d.get("indices") or {}).get("sha256"))
                for r in d.get("resources", [])
                if isinstance(r, dict) and r.get("category") == "separate_images" and isinstance(r.get("texture"), dict) and
                isinstance(r.get("names"), list) and set(names).intersection(x for x in r["names"] if isinstance(x, str))]
    for appearance, entry in table["appearances"].items():
        ok(appearance in appearances, "unknown_appearance")
        ok(isinstance(entry, dict) and all(isinstance(entry.get(k), list) for k in ("settings", "segments", "textures")), "shape")
        ok(len(entry["settings"]) <= 64, "limit")
        settings = {}
        for s in entry["settings"]:
            ok(isinstance(s, dict) and isinstance(s.get("id"), str) and SETTING_ID.fullmatch(s["id"]) and s["id"] not in settings and
               label(s.get("name")) and isinstance(s.get("values"), list) and s["values"] and
               ("origin" not in s or isinstance(s["origin"], dict)) and s.get("category", "other") in SETTING_CATEGORIES and
               ("icon" not in s or isinstance(s["icon"], str) and s["icon"].startswith(ICON_PREFIX) and len(s["icon"]) <= ICON_BYTES), "shape")
            ok(len(s["values"]) <= 16, "limit")
            values = [v.get("value") if isinstance(v, dict) and label(v.get("name")) else None for v in s["values"]]
            ok(all(type(v) is int and 0 <= v <= 255 for v in values) and len(set(values)) == len(values), "shape")
            ok(type(s.get("default")) is int and s["default"] in values, "default_not_in_values")
            settings[s["id"]] = set(values)
        def condition(when):
            ok(isinstance(when, dict), "shape")
            for key, allowed in when.items():
                ok(key in settings, "unknown_setting")
                ok(isinstance(allowed, list) and allowed and all(type(v) is int for v in allowed) and len(set(allowed)) == len(allowed), "shape")
                ok(settings[key].issuperset(allowed), "unknown_value")
        ok(len(entry["segments"]) <= 1024, "limit")
        runs = {}
        for g in entry["segments"]:
            ok(isinstance(g, dict) and isinstance(g.get("mesh"), str) and isinstance(g.get("indices_sha256"), str) and
               type(g.get("first")) is int and type(g.get("count")) is int and ("origin" not in g or isinstance(g["origin"], dict)), "shape")
            meshes = [d for d in draws if d.get("mesh") == g["mesh"]]
            ok(meshes, "unknown_mesh")
            counts = {d.get("index_count") for d in meshes if isinstance(d.get("indices"), dict) and d["indices"].get("sha256") == g["indices_sha256"]}
            ok(counts, "unknown_indices")
            # Every pass sharing the index block draws the same runs, so they must agree on its length.
            ok(len(counts) == 1, "index_count_mismatch")
            total = counts.pop()
            ok(type(total) is int and g["first"] >= 0 and g["count"] > 0 and g["first"] % 3 == 0 and g["count"] % 3 == 0 and
               g["first"] + g["count"] <= total, "segment_out_of_range")
            condition(g.get("visible_when"))
            runs.setdefault((g["mesh"], g["indices_sha256"]), []).append((g["first"], g["count"]))
        for spans in runs.values():
            spans.sort()
            ok(all(a[0] + a[1] <= b[0] for a, b in zip(spans, spans[1:])), "segment_overlap")
        targets, count = set(), 0
        for t in entry["textures"]:
            ok(isinstance(t, dict) and isinstance(t.get("mesh"), str) and isinstance(t.get("resource"), str) and
               isinstance(t.get("indices_sha256", ""), str) and (t["mesh"], t.get("indices_sha256"), t["resource"]) not in targets and
               isinstance(t.get("variants"), list) and t["variants"], "shape")
            targets.add((t["mesh"], t.get("indices_sha256"), t["resource"])); count += len(t["variants"])
            ok(count <= 64, "limit")
            ok(any(d.get("mesh") == t["mesh"] for d in draws), "unknown_mesh")
            ok("indices_sha256" not in t or any(d.get("mesh") == t["mesh"] and isinstance(d.get("indices"), dict) and
                                                d["indices"].get("sha256") == t["indices_sha256"] for d in draws), "unknown_indices")
            ok(slots(t["mesh"], [t["resource"]], t.get("indices_sha256")), "unknown_resource")
            picked = set()
            for v in t["variants"]:
                ok(isinstance(v, dict) and isinstance(v.get("variant"), str) and v["variant"] not in picked, "shape")
                picked.add(v["variant"])
                condition(v.get("when"))
                variant = by_id.get(v["variant"])
                ok(variant is not None, "unknown_variant")
                names = variant.get("resource_names")
                ok(isinstance(names, list) and names and all(isinstance(x, str) for x in names) and isinstance(variant.get("texture"), dict) and
                   isinstance(variant.get("file"), str) and isinstance(variant.get("sha256"), str) and indexed(variant), "shape")
                ok(variant.get("mesh") == t["mesh"] and variant.get("indices_sha256") == t.get("indices_sha256") and t["resource"] in names,
                   "variant_mesh_mismatch")
                for slot in slots(t["mesh"], names, t.get("indices_sha256")):
                    ok(all(slot.get(k) == variant["texture"].get(k) for k in TEXTURE_FORMAT), "variant_format_mismatch")
                    ok(all(slot.get(k) == variant["texture"].get(k) for k in TEXTURE_SIZE), "variant_size_mismatch")


def definition_schema(d):
    need(isinstance(d, dict) and d.get("schema") == "endfield-character-definition" and
         type(d.get("schema_version")) is int and d["schema_version"] == 1, "unsupported_character_schema")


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


def _native_inventory(native, cid, manifest, resolve):
    entries = native.get("characters") if isinstance(native, dict) else None
    need(isinstance(entries, list) and len(entries) == 1 and isinstance(entries[0], dict) and entries[0].get("id") == cid
         and native.get("schema") == "metal-native-character-bundle/v1", "native_character_identity_mismatch")
    entry = entries[0]
    prefix = PurePosixPath(manifest["file"]).parent
    need(isinstance(native.get("files"), list) and native["files"], "empty_native_inventory")
    index, folded = {}, set()
    for ref in native["files"]:
        validate_ref(ref)
        name = ref["file"]
        need(name.casefold() not in folded, "duplicate_native_inventory")
        folded.add(name.casefold())
        index[name] = ref
        resolve(dict(ref, file=str(prefix / name)))
    for field in NATIVE_FIELDS + VULKAN_FIELDS:
        if field in ("library_ssaa1", *VULKAN_FIELDS) and field not in entry:
            continue
        ref = entry.get(field)
        validate_ref(ref)
        need(_matches_ref(index.get(ref["file"], {}), ref), "native_reference_not_indexed")
    if "scene" in native:
        need(isinstance(native["scene"], dict) and isinstance(native["scene"].get("objects"), dict), "invalid_native_scene")
        ref = native["scene"]["objects"]
        validate_ref(ref)
        need(_matches_ref(index.get(ref["file"], {}), ref), "native_reference_not_indexed")
    return entry, index, prefix


class Package:
    def __init__(self, root, deep=True, digests=None):
        # digests: {inventory file: sha256} of the bytes a stage was written with, checked in place of hashing those files.
        need(not Path(root).is_symlink(), "runtime_symlink")
        self.root = Path(root).resolve()
        self.document = d = read_json(contained(self.root, "character.json"))
        definition_schema(d)
        self.render_enabled = isinstance(d.get("components"), dict) and "render" in d["components"]
        need((isinstance(d.get("game"), str) or not self.render_enabled) and
             isinstance(d.get("id"), str) and ID.fullmatch(d["id"]), "invalid_character_id")
        need(isinstance(d.get("version"), str) and VERSION.fullmatch(d["version"]), "invalid_character_version")
        self.id, self.version = d["id"], d["version"]
        self.sha256 = digest(self.root / "character.json")
        source = d.get("source_identity")
        need(isinstance(source, dict) and isinstance(source.get("character_id"), str) and source["character_id"] and
             isinstance(source.get("snapshot"), str) and source["snapshot"], "missing_source_identity")
        display = d.get("display")
        names = display.get("name") if isinstance(display, dict) else None
        need(isinstance(names, dict) and all(isinstance(v, str) and v.strip() for v in names.values()) and names, "missing_display_name")
        self.name = names.get("zh-Hans") or names[sorted(names)[0]]
        self.aliases = _aliases(d, self.id)
        self.inventory = {}
        folded = set()
        need(isinstance(d.get("inventory"), list) and d["inventory"], "empty_inventory")
        for ref in d["inventory"]:
            validate_ref(ref); key = ref["file"]
            need(key not in self.inventory and key.casefold() not in folded, "duplicate_inventory")
            self.inventory[key] = ref; folded.add(key.casefold())
            # A folder import leaves these out of its copy, so a package that lists one cannot be imported from a folder.
            if file_manager_file(PurePosixPath(key).name):
                need((self.root / key).is_file(), "file_manager_metadata_in_inventory: " + key)
            path = contained(self.root, key)
            need(path.stat().st_size == ref["byte_count"], "file_length_mismatch: " + key)
            if digests is not None: need(digests.get(key) == ref["sha256"], "file_sha_mismatch: " + key)
            elif deep: need(digest(path) == ref["sha256"], "file_sha_mismatch: " + key)
        need(isinstance(d.get("capabilities"), list) and all(isinstance(x, str) for x in d["capabilities"]) and
             len(set(d["capabilities"])) == len(d["capabilities"]) and
             (BASE if self.render_enabled else TEXT_ONLY_BASE).issubset(d["capabilities"]), "missing_base_capability")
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
        for ref in (self.native_ref, self.card_ref, self.lore_ref):
            if self.render_enabled or ref is not None: self.resolve(ref)
        for ref in (self.game_ref, self.head_ref):
            if ref is not None: self.resolve(ref)
        for kind in ('portrait', 'background'):
            art = ui.get(kind)
            need((art is not None) == ('ui.' + kind in d['capabilities']), kind + '_capability_mismatch')
            if art is not None: self.resolve(art)
        card, game = self.card(), self.game_data() if self.game_ref is not None else None
        need(card.get("name") == self.name and (game is None or game.get("id") == self.id and
             game.get("source_character_id") == source["character_id"] and game.get("name") == self.name), "component_identity_mismatch")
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
        # The inventory files of the voice model; export and the distribution seed leave them out.
        self.voice_files = set()
        if self.voice_enabled:
            need(isinstance(c["voice"], dict) and all(isinstance(c["voice"].get(k), str) and c["voice"][k]
                 for k in ("character", "language")), "invalid_voice_profile")
            if "model" in c["voice"]: self.voice_files = self._voice_model(c["voice"]["model"], c["voice"]["language"])
        self.native = self.native_entry = None
        if not self.render_enabled: return
        self.native = n = read_json(self.resolve(self.native_ref))
        self.native_entry, native_index, native_prefix = _native_inventory(n, self.id, self.native_ref, self.resolve)
        archive = read_json(self.resolve(dict(self.native_entry["actor_archive"], file=str(native_prefix / self.native_entry["actor_archive"]["file"]))))
        need(self.native_entry.get("default_clip") in [x.get("name") for x in archive.get("clips", [])], "missing_default_clip")
        pack = read_json(self.resolve(dict(self.native_entry["presentation"], file=str(native_prefix / self.native_entry["presentation"]["file"]))))
        need(pack.get("id") == self.id, "presentation_identity_mismatch")
        appearance=self.native_entry.get('default_appearance')
        need(appearance in [a.get('id') for a in pack.get('appearances',[])], "missing_default_appearance")
        weapon=c['render'].get('weapon_visibility')
        need((weapon is not None)==('render.weapon_toggle' in d['capabilities']), 'weapon_capability_mismatch')
        if weapon is not None:
            need(isinstance(weapon,dict) and isinstance(weapon.get('meshes'),list) and weapon['meshes'] and
                 all(isinstance(x,str) and x for x in weapon['meshes']) and len(set(weapon['meshes']))==len(weapon['meshes']), 'invalid_weapon_visibility')
            shown,hidden=weapon.get('shown_appearance'),weapon.get('hidden_appearance')
            ids={a['id'] for a in pack['appearances']}
            need(shown in ids and hidden in ids and shown!=hidden,'weapon_appearance_missing')
            meshes=read_json(self.named(native_prefix/PurePosixPath(self.native_entry['presentation']['file']).parent/'animation',pack_row(pack_rows.single,pack,'animation','palette_contract')))['meshes']
            need(set(weapon['meshes']).issubset({m['mesh'] for m in meshes}), 'weapon_mesh_missing')
            for mesh in meshes:
                show=mesh.get('appearances') is None or shown in mesh['appearances']
                hide=mesh.get('appearances') is None or hidden in mesh['appearances']
                need((show and not hide) if mesh['mesh'] in weapon['meshes'] else show==hide,'weapon_visibility_changes_body')
        # Same rules as the local build tool appearance_layers.py; agentd cannot import the pipeline.
        appearance_ids=[a.get('id') for a in pack.get('appearances',[])]
        layers=pack.get('layers')
        if layers is not None:
            palette={m['mesh']:m for m in read_json(self.named(native_prefix/PurePosixPath(self.native_entry['presentation']['file']).parent/'animation',pack_row(pack_rows.single,pack,'animation','palette_contract')))['meshes']}
            need(isinstance(layers,list) and len(layers)<=16,'invalid_layers')
            layer_ids,used=set(),set()
            for layer in layers:
                need(isinstance(layer,dict) and isinstance(layer.get('id'),str) and re.fullmatch(r'[a-z][a-z0-9_]{0,31}',layer['id']) and
                     layer['id']!='weapon' and layer['id'] not in layer_ids and isinstance(layer.get('name'),str) and
                     0<len(layer['name'].encode())<=64 and isinstance(layer.get('meshes'),list) and layer['meshes'],'invalid_layers')
                layer_ids.add(layer['id'])
                for mesh in layer['meshes']:
                    need(isinstance(mesh,str) and mesh in palette and mesh not in used and
                         'visible_with_clips' not in palette[mesh] and 'particle_palette' not in palette[mesh],'invalid_layers')
                    used.add(mesh)
                need('appearances' not in layer or isinstance(layer['appearances'],list) and
                     all(isinstance(x,str) and x in appearance_ids for x in layer['appearances']),'invalid_layers')
        for a in pack.get('appearances',[]):
            source=a.get('source')
            need(('kind' not in a or a['kind'] in ('original','imported')) and
                 ('desc' not in a or isinstance(a['desc'],str) and len(a['desc'].encode())<=200) and
                 (a.get('kind')!='imported' or 'source' in a) and
                 ('source' not in a or isinstance(source,dict) and source.get('format') in ('efmi','eff','clone') and
                  isinstance(source.get('fingerprint'),str) and SHA.fullmatch(source['fingerprint']) and
                  isinstance(source.get('imported_at'),str)),'invalid_appearances')
        presentation_dir=native_prefix/PurePosixPath(self.native_entry['presentation']['file']).parent
        if 'palette_contract' in pack.get('animation',{}):
            for mesh in read_json(self.named(presentation_dir/'animation',pack_row(pack_rows.single,pack,'animation','palette_contract')))['meshes']:
                need('scene' not in mesh or isinstance(mesh['scene'],str) and mesh['scene'],'invalid_palette_scene')
        if pack_row(pack_rows.listed,pack,'interaction','stage.json'):
            stage=read_json(self.named(presentation_dir/'interaction','stage.json'))
            number=lambda x:type(x) in (int,float)
            need(isinstance(stage,dict) and stage.get('schema')=='endfield-character-stage/v1' and isinstance(stage.get('id'),str) and stage['id'] and
                 isinstance(stage.get('display'),dict) and isinstance(stage['display'].get('name'),str) and stage['display']['name'] and
                 isinstance(stage.get('box'),dict) and all(number(stage['box'].get(k)) for k in ('aspect','height_fraction','floor_v')) and
                 isinstance(stage.get('meshes'),list) and stage['meshes'] and all(isinstance(x,str) and x for x in stage['meshes']) and
                 isinstance(stage.get('camera_hint'),dict) and all(isinstance(stage['camera_hint'].get(k),list) and len(stage['camera_hint'][k])==3 and
                     all(number(v) for v in stage['camera_hint'][k]) for k in ('position','look_at')) and
                 isinstance(stage.get('limits'),dict) and all(number(stage['limits'].get(k)) for k in ('min_camera_height_m','max_camera_distance_m')) and
                 isinstance(stage.get('excluded'),list) and all(isinstance(x,dict) and isinstance(x.get('node'),str) and
                     isinstance(x.get('reason'),str) for x in stage['excluded']) and
                 isinstance(stage.get('source_identity'),dict),'invalid_stage')
        if pack_row(pack_rows.listed,pack,'interaction','mod-settings.json'):
            table=read_json(self.named(presentation_dir/'interaction','mod-settings.json'))
            source_ref=self.native_entry['source']
            source=read_json(self.resolve(dict(source_ref,file=str(native_prefix/source_ref['file']))))
            # Variant files are relative to the manifest, like its draws' resources.
            source_dir=PurePosixPath(source_ref['file']).parent
            def indexed(ref):
                item=native_index.get(str(source_dir/ref['file']))
                if item is None: return False
                if item['byte_count']==ref.get('byte_count'): return item['sha256']==ref['sha256']
                try: raw=pool_codec.raw_identity(contained(self.root,str(native_prefix/source_dir/ref['file'])),item['byte_count'])
                except ValueError: return False
                return raw==(ref['sha256'],ref.get('byte_count'))
            check_mod_settings(table,appearance_ids,source,indexed)

    def _voice_model(self, model, language):
        """The files of a voice component's model part; of the AR only its GGUF magic is read."""
        need(isinstance(model, dict), "invalid_voice_model")
        need(model.get("engine") in VOICE_ENGINES, "unknown_voice_engine")
        need(model.get("variant") in VOICE_VARIANTS, "unknown_voice_model_variant")
        languages = model.get("languages")
        need(isinstance(languages, dict) and languages and set(languages) <= set(VOICE_LANGUAGES), "invalid_voice_model")
        need(language in languages, "voice_language_not_in_model")
        files = set()
        for code, entry in languages.items():
            need(isinstance(entry, dict) and isinstance(entry.get("ar"), dict) and isinstance(entry.get("reference"), dict),
                 "invalid_voice_model: " + code)
            text = entry["reference"].get("text")
            need(isinstance(text, str) and text.strip(), "missing_voice_reference_text: " + code)
            with self.resolve(entry["ar"]).open("rb") as stream:
                need(stream.read(len(GGUF_MAGIC)) == GGUF_MAGIC, "invalid_voice_model_ar: " + code)
            self.resolve(entry["reference"])
            files.update((entry["ar"]["file"], entry["reference"]["file"]))
        return files

    def resolve(self, ref):
        return _indexed_path(self.root, self.inventory, ref)

    def named(self, folder, name):
        """The path of the package file name in folder, the name a pack row gives; its inventory row holds its sha256."""
        file = str(folder / relative(name)); ref = self.inventory.get(file)
        need(ref is not None, "unindexed_component: " + file)
        return self.resolve(ref)

    def card(self): return read_json(self.resolve(self.card_ref))
    def game_data(self): return read_json(self.resolve(self.game_ref))

    def view(self):
        return dict(id=self.id, name=self.name, version=self.version, root=plain_path(self.root), definition_sha256=self.sha256,
                    aliases=self.aliases, capabilities=self.document["capabilities"], voice_enabled=self.voice_enabled,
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


def _directory_identity(root):
    try:
        st = root.lstat()
    except FileNotFoundError:
        return None
    return [st.st_dev, st.st_ino, st.st_ctime_ns]


class Library:
    def __init__(self, root, catalog_name=CURRENT_CATALOG):
        self.root = Path(root).resolve()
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
        need(isinstance(doc, dict) and doc.get('schema') == 'endfield-character-library/v1' and
             isinstance(doc.get('characters'), list), 'unsupported_catalog_schema')
        ids = set()
        for entry in doc['characters']:
            need(isinstance(entry, dict) and isinstance(entry.get('id'), str) and ID.fullmatch(entry['id']) and
                 entry['id'] not in ids, 'catalog_character_identity_mismatch')
            ids.add(entry['id'])
        need('default_character' not in doc or isinstance(doc['default_character'], str) and
             doc['default_character'] in ids, 'unknown_default_character')
        ref = doc["native_bundle"]; validate_ref(ref)
        need(contained(self.root, ref["file"]).stat().st_size == ref["byte_count"], "native_catalog_length_mismatch")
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
            validate_ref(ref)
            parts = ref["file"].split("/")
            if (len(parts) != 4 or parts[:2] != ["packages", entry["id"]]
                    or parts[-1] != "character.json"):
                return "skipped"
            kept[entry["id"].casefold()] = parts[2].casefold()
        native = current["native_bundle"]["file"]
        if "/" in native or not _plain_entry(self.root / native, stat.S_ISREG):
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
                        if generation.name.casefold() != kept[name]:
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
            stage = self.root / (".importing-" + uuid4().hex)
            stage.mkdir(mode=0o700)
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
        """Load and verify one definition referenced by a catalog snapshot."""
        ref = entry["definition"]; validate_ref(ref); path = contained(self.root, ref["file"])
        need(digest(path) == ref["sha256"] and path.stat().st_size == ref["byte_count"], "definition_sha_mismatch: " + ref["file"])
        package = Package(path.parent, deep=False)
        need(package.id == entry["id"], f"catalog_character_identity_mismatch: entry {entry['id']} holds {package.id}")
        return package

    def damaged_root(self, entry):
        """The affected generation, only if the library owns that exact path and none of its directories is a link."""
        ref = entry['definition']; validate_ref(ref)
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

    def damage_selection(self, entry, root):
        """Bind removal to the catalog reference and directory at the time the user saw the damage."""
        return hashlib.sha256(json_bytes([entry['definition'], _directory_identity(root)])).hexdigest()

    def _repair_selection(self, cid):
        target = next((entry for entry in self.snapshot()["characters"] if entry["id"] == cid), None)
        _, damaged = self.load_or_damage(target) if target is not None else (None, None)
        need(damaged is not None, "invalid_package: the selected package is no longer damaged")
        return self.damage_selection(target, damaged)

    def _retained_publication(self, entry, root):
        """The part of an untouched package needed to republish, verified against the existing catalog."""
        cid, ref = entry["id"], entry["definition"]
        doc = _pinned_metadata(self.root, ref, "definition_sha_mismatch: " + ref["file"])
        definition_schema(doc)
        need(doc.get("id") == cid, "catalog_character_identity_mismatch")
        components = doc.get("components")
        need(isinstance(components, dict), "missing_components")
        aliases = _aliases(doc, cid)
        native_ref = native = native_entry = None
        if "render" in components:
            render = components["render"]
            need(isinstance(render, dict) and "native_bundle" in render, "missing_base_component")
            native_ref = render["native_bundle"]
            inventory, folded = {}, set()
            need(isinstance(doc.get("inventory"), list) and doc["inventory"], "empty_inventory")
            for item in doc["inventory"]:
                validate_ref(item)
                file = item["file"]
                need(file.casefold() not in folded, "duplicate_inventory")
                inventory[file] = item
                folded.add(file.casefold())

            def resolve(component):
                return _indexed_path(root, inventory, component, reject_junctions=True)

            # Check that the local manifest itself is indexed. Its digest pins the declared scene and all native refs.
            validate_ref(native_ref)
            resolve(native_ref)
            native = _pinned_metadata(root, native_ref, "native_manifest_sha_mismatch: " + native_ref["file"])
            native_entry, _, _ = _native_inventory(native, cid, native_ref, resolve)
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
            except (ValueError, FileNotFoundError, NotADirectoryError, KeyError, TypeError, AttributeError, IndexError) as error:
                code = str(error).partition(":")[0]
                if code in {"runtime_symlink", "escaping_path", "invalid_path", "executable_payload", "invalid_reference",
                            "catalog_character_identity_mismatch"} or (
                        isinstance(error.__cause__, OSError) and not isinstance(error.__cause__, (FileNotFoundError, NotADirectoryError))):
                    raise
                root = self.damaged_root(entry)
                survivors.append(self._retained_publication(entry, root))
                retained[entry["id"]] = entry
        if retained:
            self._check_retained(before, survivors, retained)
        return survivors, retained

    def _check_retained(self, before, survivors, retained):
        """A retained role republishes the native projection of its pinned manifest; it must be what the catalog published."""
        _check_aliases(survivors)
        aggregate = _pinned_metadata(self.root, before["native_bundle"], "native_catalog_sha_mismatch")
        need(isinstance(aggregate, dict) and aggregate.get("schema") == "metal-native-character-bundle/v1"
             and set(aggregate).issubset({"schema", "characters", "files", "scene"})
             and isinstance(aggregate.get("characters"), list) and isinstance(aggregate.get("files"), list),
             "invalid_native_catalog")
        roots = {entry["id"]: PurePosixPath(entry["definition"]["file"]).parent for entry in before["characters"]}

        def owner(file):
            path = PurePosixPath(file)
            matches = [cid for cid, root in roots.items() if path.is_relative_to(root)]
            need(len(matches) == 1, "invalid_package: native file owner cannot be verified")
            return matches[0]

        files, folded, by_role = {}, set(), {}
        for ref in aggregate["files"]:
            validate_ref(ref)
            file = ref["file"]
            need(file.casefold() not in folded, "duplicate_native_inventory")
            folded.add(file.casefold())
            files[file] = ref
            by_role.setdefault(owner(file), {})[file] = ref
        entries = {}
        for entry in aggregate["characters"]:
            cid = entry.get("id") if isinstance(entry, dict) else None
            need(isinstance(cid, str) and cid in roots and cid not in entries, "native_character_identity_mismatch")
            entries[cid] = entry
            for field in NATIVE_FIELDS + VULKAN_FIELDS:
                if field in entry:
                    ref = entry[field]
                    validate_ref(ref)
                    need(_matches_ref(files.get(ref["file"], {}), ref) and owner(ref["file"]) == cid, "native_reference_not_indexed")
        scene_owner, scene = None, None
        if "scene" in aggregate:
            descriptor = aggregate["scene"]
            need(isinstance(descriptor, dict) and set(descriptor) == {"objects"}, "invalid_native_scene")
            scene = descriptor["objects"]
            validate_ref(scene)
            need(_matches_ref(files.get(scene["file"], {}), scene), "native_reference_not_indexed")
            scene_owner = owner(scene["file"])
            need(scene_owner in entries, "invalid_native_scene")
        for kept in survivors:
            if kept.id not in retained:
                continue
            entry, owned_files, declared_scene = self._native_projection(kept)
            need(entry == entries.get(kept.id) and owned_files == by_role.get(kept.id, {}),
                 "invalid_package: retained native manifest disagrees with the published catalog")
            if declared_scene is not None:
                need(scene is not None and scene["sha256"] == declared_scene["sha256"], "shared_scene_identity_mismatch")
            if scene_owner == kept.id:
                need(declared_scene == scene, "invalid_native_scene")

    def damaged_entries(self):
        """The entries that the recovery UI can offer to replace or remove."""
        result = []
        for entry in self.snapshot()['characters']:
            try:
                _, damaged = self.load_or_damage(entry)
                if damaged is not None:
                    result.append({'id': entry['id'], 'definition': entry['definition']['file'],
                                   'selection': self.damage_selection(entry, damaged)})
            except (PackageError, OSError): continue  # an unreadable or unowned path is not a recovery target
        return result

    def entries(self): return [package.view() for package in self.packages()]

    def _import_target_identity(self, cid, entry, installed, damage_selection):
        # Only the selected generation is confirmed. Other roles can be published meanwhile.
        if damage_selection is not None:
            identity = ["damaged", damage_selection]
        elif installed is not None:
            ref = entry["definition"]
            identity = ["installed", [ref[key] for key in ("file", "sha256", "byte_count")],
                        _directory_identity(installed.root)]
        else:
            identity = ["absent"]
        return hashlib.sha256(json_bytes(["import-confirmation/v1", os.path.normcase(plain_path(self.root)), cid, identity])).hexdigest()

    def check(self, source):
        """What installing the package folder or archive at source would do, read from its character.json alone; nothing is
        extracted or written. relation is new, newer, older, same or same_version_different_content to the installed package;
        confirmation: the candidate and target fingerprints an install with --confirmation requires unchanged."""
        source = Path(source)
        if source.is_dir():
            definition = contained(source.resolve(), "character.json")
            with definition.open("rb") as stream:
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
        definition_schema(d)
        need(isinstance(d.get("id"), str) and ID.fullmatch(d["id"]), "invalid_character_id")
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
        elif installed.sha256 == definition_sha: relation = "same"
        elif installed.version == incoming: relation = "same_version_different_content"
        else: relation = "newer" if version_key(incoming) > version_key(installed.version) else "older"
        installed_version = damaged.name.split('-', 1)[0] if damaged is not None else installed.version if installed else None
        result = dict(id=d["id"], name=names.get("zh-Hans") or names[sorted(names)[0]], incoming_version=incoming,
                      installed_version=installed_version, relation=relation)
        selection = self.damage_selection(entry, damaged) if damaged is not None else None
        baseline = self._import_target_identity(d["id"], entry, installed, selection)
        result["confirmation"] = f"{definition_sha}.{baseline}"
        return result

    def import_path(self, source, validate_with=None, progress=None, replace=False, repair=False, *, confirmation=None):
        # validate_with: the host executable that must load the staged native bundle; None skips that check.
        # progress(stage, fraction): called as each stage begins; fraction is its share of the whole import, by measured time.
        progress = progress or (lambda stage, fraction: None)
        host = None if validate_with is None else Path(validate_with).resolve()
        need(host is None or (host.is_file() and os.access(host, os.X_OK)), "load_failed: host executable is missing or not executable: " + str(host))
        source = Path(source)
        directory = source.is_dir()
        definition_sha, confirmed_target = None, None
        if confirmation is not None:
            need(isinstance(confirmation, str) and IMPORT_CONFIRMATION.fullmatch(confirmation), "invalid_payload")
            definition_sha, confirmed_target = confirmation.split(".")
        elif directory and host is None:
            need(contained(source.resolve(), "character.json").stat().st_size <= MAX_DEFINITION_BYTES,
                 "character_definition_too_large")
            return self.install(source, progress, replace=replace, repair=repair)
        need(directory or (source.is_file() and source.suffix.lower() == ".endfield-character"), "unsupported_package_file")
        selection = self._repair_selection(self.check(source)["id"]) if repair and confirmation is None else None
        # Extract under a private staging directory; no entry may supply executable code,
        # links, absolute paths, duplicate names or unbounded decompressed output.
        # In the library's own directory: the install links the stage's files there, which needs one volume.
        with self._import_stage() as stage:
            read_share = 0.35
            progress("read", 0.0)
            # Each staged file is hashed from the bytes written to it: on Windows a file just written is slow to read back.
            digests, total, done, shown = {}, 0, 0, 0.0
            def written(target, sha):
                nonlocal done, shown
                digests[target.relative_to(stage).as_posix()] = sha
                done += target.stat().st_size; fraction = read_share * done / max(total, 1)
                if fraction - shown >= 0.01: shown = fraction; progress("read", fraction)
            if directory:
                need(not source.is_symlink() and not os.path.isjunction(source), "runtime_symlink")
                # A Windows junction is no symlink to is_symlink, and copytree would copy what it points at.
                for walked, names, files in os.walk(source, followlinks=False):
                    for name in names: need(not os.path.isjunction(os.path.join(walked, name)), "runtime_symlink")
                    skipped = skip_file_manager_files(walked, files)
                    total += sum(os.lstat(os.path.join(walked, name)).st_size for name in files if name not in skipped)
                def copy(src, dst):
                    if not os.path.isfile(src) or os.path.islink(src): raise ValueError("resource_source_not_regular")
                    # An APFS clone writes no bytes, so reading it back costs what hashing the source would.
                    if CLONES_FILES: clone_or_copy(src, dst); sha = digest(dst)
                    else:
                        with open(src, "rb") as reader, open(dst, "xb") as writer: sha = copy_hashed(reader, writer)
                    written(Path(dst), sha)
                shutil.copytree(source, stage, dirs_exist_ok=True, symlinks=True, copy_function=copy,
                                ignore=skip_file_manager_files)
                for walked, names, files in os.walk(stage, followlinks=False):
                    for name in names + files: need(not (Path(walked) / name).is_symlink(), "runtime_symlink")
            else:
                with zipfile.ZipFile(source) as archive:
                    total = sum(item.file_size for item in archive.infolist() if not zip_file_manager_entry(item.filename))
                safe_extract_zip(source, stage, max_files=MAX_FILES, max_bytes=MAX_BYTES, skip=zip_file_manager_entry, written=written)
            staged = stage / "character.json"
            need(not staged.is_file() or staged.stat().st_size <= MAX_DEFINITION_BYTES, "character_definition_too_large")
            package = Package(stage, digests=digests)
            expected = set(package.inventory) | {"character.json"}
            actual = {p.relative_to(stage).as_posix() for p in stage.rglob("*") if p.is_file()}
            need(actual == expected, "archive_unindexed_payload")
            if definition_sha is not None:
                need(package.sha256 == definition_sha, "character_changed: staged package differs from confirmation")
            if host is not None:
                progress("validate", read_share)
                validate_pack(host, package)
            return self.install(stage, progress, verified=package, replace=replace, repair=repair, _selection=selection,
                                _confirmed_target=confirmed_target)

    def install(self, source, progress=None, verified=None, replace=False, repair=False, *,
                _selection=None, _confirmed_target=None):
        # verified: source's Package, deep-checked in a private stage nothing else writes; its copies are not hashed again.
        # replace: the installed package of the same ID gives way to this one, whatever its version; without it that ID is refused.
        need(_confirmed_target is None or verified is not None, "invalid_payload")
        package = verified or Package(source)
        selection = (_selection or self._repair_selection(package.id)) if repair and _confirmed_target is None else None
        self.root.mkdir(parents=True, exist_ok=True)
        with (self.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            before = self.snapshot()
            entries = before['characters']
            target = next((entry for entry in entries if entry['id'] == package.id), None)
            current, damaged = self.load_or_damage(target) if target is not None else (None, None)
            damage_selection = self.damage_selection(target, damaged) if damaged is not None and (repair or _confirmed_target is not None) else None
            if _confirmed_target is not None:
                baseline = self._import_target_identity(package.id, target, current, damage_selection)
                need(baseline == _confirmed_target, "character_changed: installed generation differs from confirmation")
                selection = damage_selection
            if repair:
                need(damaged is not None, 'invalid_package: the selected package is no longer damaged')
                need(replace, 'character_installed_requires_replace')
                need(damage_selection == selection, 'invalid_package: the selected package has changed')
            old, retained = self._survivors(before, target)
            if current is not None:
                old.append(current)
                if current.sha256 == package.sha256: return before
                need(replace or current.version != package.version, "same_version_different_content")
                need(replace, "character_installed_requires_replace")
            if damaged is not None:
                need(replace, 'character_installed_requires_replace')
                # Nothing in the damaged generation can serve as canonical bytes for its replacement.
                self.resources = ResourceRepository()
            for existing in old:
                if existing.id in retained:
                    continue
                for ref in existing.inventory.values():
                    self.resources.register(contained(existing.root, ref['file']), ref)
            if progress: progress("write", 0.6)
            packages = self.materialize(old, package, deep=verified is None, private=verified is not None,
                                        damaged=damaged)
            if progress: progress("publish", 0.95)
            snapshot = self.publish(packages, before=before, retained=retained)
            # The installed entry fences off old cleanup even if its receipt cannot be discarded here.
            with suppress(OSError):
                self.discard_uninstall(package.id)
            # What a running process still holds open stays until the shell prunes the library at the next launch.
            previous = damaged if damaged is not None else current.root if current is not None else None
            if previous is not None: shutil.rmtree(previous, ignore_errors=True)
            return snapshot

    def remove(self, character, cleanup=None, *, damaged_selection=None):
        """Publish the catalog without character and delete its package; the default moves to another character."""
        with (self.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            before = self.snapshot()
            entries = before['characters']
            target = next((entry for entry in entries if entry['id'] == character), None)
            need(target is not None, 'unknown_character: ' + character)
            if damaged_selection is not None:
                need(cleanup is None, 'invalid_payload')
                _, root = self.load_or_damage(target)
                need(root is not None, 'invalid_package: the selected package is no longer damaged')
                need(self.damage_selection(target, root) == damaged_selection,
                     'invalid_package: the selected package has changed')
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
            if damaged_selection is not None:
                with suppress(OSError): root.parent.rmdir()
            return snapshot

    def upgrade(self, source, base_sha256):
        """Publish a higher version of an installed character built from its current package, under the same catalog path.

        The base package directory stays on disk until the shell removes it at the next app launch.
        """
        # Checked here, not after the copy: a file reused from another installed package is never read from source.
        package = Package(source)
        with (self.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            before = self.snapshot()
            target = next((entry for entry in before["characters"] if entry["id"] == package.id), None)
            need(target is not None, "unknown_character")
            current = self.load_entry(target)
            need(current.sha256 == base_sha256, "upgrade_base_changed")
            need(version_key(package.version) > version_key(current.version), "upgrade_requires_higher_version")
            old, retained = self._survivors(before, target)
            old.append(current)
            for existing in old:
                if existing.id in retained:
                    continue
                for ref in existing.inventory.values():
                    self.resources.register(contained(existing.root, ref['file']), ref)
            return self.publish(self.materialize(old, package, deep=False), before=before, retained=retained)

    def materialize(self, old, package, deep=True, private=False, damaged=None):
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
            for ref in package.inventory.values():
                target = stage / ref["file"]; target.parent.mkdir(parents=True, exist_ok=True)
                self.resources.materialize(contained(package.root, ref["file"]), target, ref, source_verified=True, source_private=private)
            self.resources.materialize(package.root / "character.json", stage / "character.json",
                dict(sha256=package.sha256,byte_count=(package.root/'character.json').stat().st_size), source_verified=True,
                source_private=private)
            installed = Package(stage, deep=deep)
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
            return None, {}, None
        root = PurePosixPath(package.root.relative_to(self.root).as_posix())
        prefix = root / PurePosixPath(package.native_ref["file"]).parent
        entry = copy.deepcopy(package.native_entry)
        for field in NATIVE_FIELDS + VULKAN_FIELDS:
            if field in entry:
                entry[field]["file"] = str(prefix / entry[field]["file"])
        files = {str(prefix / ref["file"]): dict(ref, file=str(prefix / ref["file"])) for ref in package.native["files"]}
        scene = package.native.get("scene")
        if scene is not None:
            scene = dict(scene["objects"], file=str(prefix / scene["objects"]["file"]))
        return entry, files, scene

    def publish(self, packages, default=None, *, before=None, retained=None):
        # before: the catalog this locked operation read; retained: the rows of carried-forward roles by ID.
        if default is not None: need(default in {p.id for p in packages}, "unknown_default_character")
        retained = retained or {}
        entries, native_entries, native_files, scene = [], [], {}, None
        for package in sorted(packages, key=lambda x: x.id):
            prefix = package.root.relative_to(self.root).as_posix()
            definition = package.root / "character.json"
            row = retained.get(package.id)
            if row is None:
                row = dict(id=package.id, definition=dict(file=prefix + "/character.json", sha256=package.sha256,
                                                           byte_count=definition.stat().st_size))
            entries.append(row)
            entry, files, shared = self._native_projection(package)
            if entry is not None:
                native_entries.append(entry)
                native_files.update(files)
            if shared is not None:
                if scene: need(scene["objects"]["sha256"] == shared["sha256"], "shared_scene_identity_mismatch")
                else: scene = dict(objects=shared)
        native = dict(schema="metal-native-character-bundle/v1", characters=native_entries,
                      files=[native_files[k] for k in sorted(native_files)], **(dict(scene=scene) if scene else {}))
        native_bytes = json_bytes(native); sha = hashlib.sha256(native_bytes).hexdigest()
        native_file = "native-" + sha + ".json"; write_json(self.root / native_file, native)
        if default is None and packages:
            previous_default = (before if before is not None else self.snapshot()).get('default_character')
            default=previous_default if previous_default in {p.id for p in packages} else packages[0].id
        # An empty library has no default_character.
        payload = dict(schema="endfield-character-library/v1", characters=entries,
                       native_bundle=dict(file=native_file, sha256=sha, byte_count=len(native_bytes)),
                       **(dict(default_character=default) if default is not None else {}))
        snapshot = dict(payload, revision=hashlib.sha256(json_bytes(payload)).hexdigest())
        if before is not None:
            # Every publisher holds the library lock; only a writer outside it can have changed the catalog.
            need(self.snapshot() == before, "invalid_package: catalog changed during publication")
        write_json(self.root / CURRENT_CATALOG, snapshot)
        return snapshot


def validate_pack(host, package):
    """The renderer must load the package's native bundle; the last line of its stderr, `[error: ]<code>: <detail>`, is the
    failure reason, else load_failed with its exit status and stderr."""
    if not package.render_enabled: return
    try:
        result = subprocess.run([str(host), "--validate-pack", str(package.resolve(package.native_ref))],
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace",
                                timeout=VALIDATE_TIMEOUT)
    except subprocess.TimeoutExpired:
        # Not a PackageError: a host that cannot answer says nothing about the package.
        raise TimeoutError(f"import_check_timeout: host validation timed out after {VALIDATE_TIMEOUT} s") from None
    if result.returncode == 0: return
    lines = result.stderr.strip().splitlines()
    line = lines[-1].strip().removeprefix("error: ") if lines else ""
    if line.partition(":")[0] in ERRORS: raise PackageError(line)
    said = " ".join(result.stderr.split())
    raise PackageError(f"load_failed: host validation exited {result.returncode}" + (": " + said if said else ""))


def without_voice_model(package):
    """(character.json bytes, inventory files) of package as it leaves its owner's devices: one with a voice model loses its
    voice component and the model's files, its character.json rewritten; one without keeps its own (bytes None)."""
    if not package.voice_files: return None, sorted(package.inventory)
    document = copy.deepcopy(package.document)
    del document["components"]["voice"]
    document["inventory"] = [ref for ref in document["inventory"] if ref["file"] not in package.voice_files]
    return json_bytes(document), sorted(set(package.inventory) - package.voice_files)


def copy_without_voice_model(package, output):
    """package, which has a voice model, copied to the new directory output by without_voice_model; returns output."""
    definition, files = without_voice_model(package)
    for name in files:
        target = output / name; target.parent.mkdir(parents=True, exist_ok=True)
        clone_or_copy(contained(package.root, name), target)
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
                    with contained(package.root, name).open("rb") as src: shutil.copyfileobj(src, dst, 1024 * 1024)
        os.rename(temporary, output)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)
