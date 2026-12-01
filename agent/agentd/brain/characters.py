"""Character data by id.The app passes a character library (Repository with a catalog); without one,
development and tests read $AGENTD_DEV_CATALOG, else the public sample library characters/sample-library/current.json.
The id is also the TTS service's character unless the card's tts block says otherwise."""
import copy
import hashlib
import json
import logging
import os
from pathlib import Path
import threading

from brain.language import SUPPORTED
from brain.persona import validate_i18n
from infra.platform import long_path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]  # the repository; the app passes its own library, so only development reads this one
DEV_CATALOG = Path(os.environ.get("AGENTD_DEV_CATALOG") or ROOT / "characters/sample-library/current.json")
LOG = logging.getLogger(__name__)


def ids():
    return _DEV.ids()


def default():
    return _DEV.default()


def card_path(cid):
    return _DEV.card_path(cid)


def lore_path(cid):
    return _DEV.lore_path(cid)


def load_card(cid):
    return _DEV.load_card(cid)


def names():
    return _DEV.names()


def revision(cid):
    """First 12 hex digits of the card file's sha256."""
    return _DEV.revision(cid)


def _stamps(paths):
    """File identity and timestamps of each path, None for a missing one."""
    result = []
    for path in paths:
        try:
            stat = path.stat()
            result.append((stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size))
        except (FileNotFoundError, NotADirectoryError):
            result.append(None)
    return result


class Repository:
    """A server-scoped character library; without a catalog, the development sample library."""
    def __init__(self, catalog=None, *, isolate_damage=False):
        # The one conversion: every library and package path below derives from it.
        self.catalog = Path(long_path(Path(catalog or DEV_CATALOG).resolve()))
        self._refresh_lock = threading.Lock()
        self._revision = None
        self._packages = {}
        self._unavailable = {}
        self._checks = {}
        self._isolate_damage = isolate_damage
        self._verified = None  # (paths, stamps): the catalog, native bundle and definitions the last refresh hashed
        self._cards = {}  # card path -> (identity, parsed card, original bytes)

    def _refresh(self):
        verified = self._verified
        if verified is not None and _stamps(verified[0]) == verified[1]:
            return
        with self._refresh_lock:
            verified = self._verified
            if verified is None or _stamps(verified[0]) != verified[1]:
                try:
                    self._reload()
                finally:
                    paths = (package.root / package.card_ref["file"] for package in self._packages.values())
                    self._cards = {path: cached for path in paths if (cached := self._cards.get(path)) is not None}

    def _reload(self):
        from character_library import Library, PackageError, contained
        from resource_store import digest
        paths = [self.catalog]
        stamps = _stamps(paths)
        library = Library(self.catalog.parent, catalog_name=self.catalog.name)
        snapshot = library.snapshot()
        if self._isolate_damage:
            self._reload_runtime(library, snapshot, paths, stamps)
            return
        packages = self._packages
        if snapshot["revision"] != self._revision:
            packages = {entry["id"]: library.load_entry(entry) for entry in snapshot["characters"]}
        if "native_bundle" in snapshot:
            paths.append(contained(library.root, snapshot["native_bundle"]["file"]))
            stamps += _stamps(paths[-1:])
        for p in packages.values():
            paths.append(p.root / "character.json")
            stamps += _stamps(paths[-1:])
            if digest(paths[-1]) != p.sha256:
                raise PackageError("definition_sha_mismatch")
        self._packages = packages
        self._default = snapshot.get("default_character")
        self._revision = snapshot["revision"]
        self._verified = (paths, stamps)

    def _reload_runtime(self, library, snapshot, paths, stamps):
        from character_library import PackageError, contained, package_failure, read_json
        native = snapshot.get("native_bundle")
        if native is not None:
            path = contained(library.root, native["file"])
            paths.append(path)
            stamps += _stamps([path])
            manifest = read_json(path)
            if not isinstance(manifest, dict) or manifest.get("schema") != "metal-native-character-bundle/v1" or not all(
                    isinstance(manifest.get(key), list) for key in ("characters", "files")):
                raise PackageError("invalid_native_catalog")
        checks, packages, unavailable = {}, {}, {}
        for entry in snapshot["characters"]:
            cid, ref = entry["id"], entry["definition"]
            previous = self._checks.get(cid)
            watch = previous[1] if previous is not None and previous[0] == ref else []
            seen = _stamps(watch)
            if previous is not None and previous[:3] == (ref, watch, seen):
                package, error = previous[3:]
            else:
                try:
                    package, error = library.load_entry(entry), None
                    watch = list(dict.fromkeys((library.root / ref["file"], package.root / "character.json",
                                                package.resolve(package.card_ref), package.resolve(package.lore_ref))))
                    seen = _stamps(watch)
                    self._read_package_card(package, preparing=True)
                except (ValueError, FileNotFoundError, NotADirectoryError, KeyError, TypeError, AttributeError, IndexError) as caught:
                    if str(caught).partition(":")[0] in {"runtime_symlink", "escaping_path", "invalid_path", "executable_payload",
                                                          "invalid_reference", "catalog_character_identity_mismatch"}:
                        raise
                    if isinstance(caught.__cause__, OSError) and not isinstance(caught.__cause__, (FileNotFoundError, NotADirectoryError)):
                        raise
                    # Supported packages use load_entry's containment and identity checks. Only a managed generation can
                    # be treated as an owned, unavailable role after a package check fails.
                    root = library.damaged_root(entry)
                    if not watch:
                        watch = [root / "character.json"]
                        seen = _stamps(watch)
                    code, detail = package_failure(caught)
                    if isinstance(caught, (FileNotFoundError, NotADirectoryError)):
                        code = "missing_or_escaping_file"
                    elif not isinstance(caught, PackageError):
                        code = "invalid_persona_or_lore"
                    package, error = None, code + (f": {detail}" if detail else "")
                    if previous is None or previous[4] is None:
                        LOG.warning("character package %s unavailable: %s", cid, code)
            checks[cid] = (ref, watch, seen, package, error)
            paths.extend(watch)
            stamps.extend(seen)
            if package is None:
                unavailable[cid] = error
            else:
                packages[cid] = package
        self._checks, self._packages, self._unavailable = checks, packages, unavailable
        self._default = snapshot.get("default_character")
        self._verified = (paths, stamps)

    def ids(self):
        self._refresh()
        return sorted(self._packages.keys() | self._unavailable.keys())

    def available(self, cid):
        self._refresh()
        return cid in self._packages

    def default(self):
        self._refresh(); return self._default

    def registered(self, cid):
        self._refresh()
        return cid in self._packages or cid in self._unavailable

    def startup(self, requested=None):
        """Validate the exact startup choice. An owned damaged role leaves the runtime without a character."""
        self._refresh()
        cid = self.default() if requested is None else requested or None
        if cid is None:
            return None
        if cid in self._unavailable:
            return None
        self.load_card(cid)
        return cid

    def package(self, cid):
        self._refresh()
        unavailable = self._unavailable.get(cid)
        if unavailable is not None:
            from character_library import PackageError
            raise PackageError(unavailable)
        package = self._packages.get(cid)
        if package is None: raise ValueError(f"unknown character {cid!r}")
        return package

    def card_path(self, cid):
        package = self.package(cid)
        return package.resolve(package.card_ref)

    def lore_path(self, cid):
        package = self.package(cid)
        return package.resolve(package.lore_ref)

    def _read_card(self, cid):
        """Parsed card from cache, parsed again (and validated) only when its file changed."""
        return self._read_package_card(self.package(cid))[1]

    def _read_package_card(self, package, *, preparing=False):
        cards = self._cards
        path = package.resolve(package.card_ref)
        # A new publication can reuse this path and its timestamps.
        identity = (_stamps([path])[0], package.card_ref["sha256"])
        cached = cards.get(path)
        if cached is None or cached[0] != identity:
            data = path.read_bytes()
            card = json.loads(data.decode("utf-8"))
            lines = card.get("lines", {})
            if not isinstance(lines, dict):
                raise ValueError("persona card lines must be an object mapping events to lists")
            for event, entries in lines.items():
                if not isinstance(entries, list):
                    raise ValueError(f"persona card lines.{event} must be a list")
                for index, entry in enumerate(entries):
                    if not isinstance(entry, dict) or not entry or not all(
                            code in SUPPORTED and isinstance(text, str) and text.strip() for code, text in entry.items()):
                        raise ValueError(f"persona card lines.{event}[{index}] must map reply languages to non-empty text")
            validate_i18n(card)
            cached = (identity, card, data)
            # A reader that already holds a retired generation must not put it back in the cache.
            if preparing or self._packages.get(package.id) is package:
                cards[path] = cached
        return cached

    def load_card(self, cid):
        """A copy of the parsed card."""
        return copy.deepcopy(self._read_card(cid))

    def named_cards(self):
        """Read the cards used for name lookup, omitting locally unavailable cards in the running service."""
        cards = {}
        for cid in self.ids():
            if cid in self._unavailable:
                continue
            try:
                cards[cid] = self._read_card(cid)
            except (ValueError, FileNotFoundError, NotADirectoryError):
                if not self._isolate_damage or cid not in self._unavailable:
                    raise
        return cards

    def names(self):
        """All base and i18n character names, from the parsed cards without a copy."""
        return list(dict.fromkeys(name for card in self.named_cards().values() for name in
                                  [card["name"], *(entry["name"] for entry in card.get("i18n", {}).values() if "name" in entry)]))
    def revision(self, cid):
        """Hash the same card bytes used by the parser for the history revision."""
        return hashlib.sha256(self._read_package_card(self.package(cid))[2]).hexdigest()[:12]
    def voice(self, cid):
        voice = self.package(cid).components.get("voice")
        return (voice["character"], voice["language"]) if voice else None


_DEV = Repository(DEV_CATALOG)
