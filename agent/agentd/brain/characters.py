from contextlib import suppress
import copy
import hashlib
import json
import logging
import os
from pathlib import Path
import threading

from brain.language import SUPPORTED
from infra.platform import long_path

DEV_CATALOG = os.environ.get("AGENTD_DEV_CATALOG") or None
LOG = logging.getLogger(__name__)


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
    def __init__(self, catalog=None):
        catalog = catalog or DEV_CATALOG
        self.catalog = None if catalog is None else Path(long_path(Path(catalog).resolve()))
        self._refresh_lock = threading.Lock()
        self._packages = {}
        self._unavailable = {}
        self._damaged = []
        self._entries = []
        self._checks = {}
        self._verified = None
        self._cards = {}
        self._default = None

    def _current(self, cid):
        """Whether the catalog and cid's files, or with None every character's, are as last read."""
        verified = self._verified
        if verified is None:
            return False
        paths, stamps = verified
        if (check := self._checks.get(cid)) is not None:
            paths, stamps = [self.catalog, *check[1]], [stamps[0], *check[2]]
        return _stamps(paths) == stamps

    def _refresh(self, cid=None):
        if self.catalog is None or self._current(cid):
            return
        with self._refresh_lock:
            if not self._current(cid):
                try:
                    self._reload()
                finally:
                    keys = ((package.key, package.card_ref["file"]) for package in self._packages.values())
                    self._cards = {key: cached for key in keys if (cached := self._cards.get(key)) is not None}

    def _reload(self):
        from character_library import PackageError, package_failure, refused_read
        paths = [self.catalog]
        stamps = _stamps(paths)
        library = self.library()
        try:
            snapshot = library.snapshot()
        except ValueError as error:
            LOG.warning("character catalog unreadable, no characters until it changes: %s", error)
            snapshot = dict(revision="", characters=[])
        checks, packages, unavailable, damaged, entries = {}, {}, {}, [], []
        for entry in snapshot["characters"]:
            cid, ref = entry["id"], entry["package"]
            previous = self._checks.get(cid)
            watch = previous[1] if previous is not None and previous[0] == ref else []
            seen = _stamps(watch)
            # One that was only held or denied is tried again: no stamp tells when it is let go.
            if previous is not None and previous[:3] == (ref, watch, seen) and (previous[3] is not None or previous[5]):
                package, error, broken = previous[3:]
            else:
                try:
                    package, error, broken = library.load_entry(entry), None, False
                    watch = [package.path, package.overlay]
                    seen = _stamps(watch)
                    self._read_package_card(package, preparing=True)
                except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as caught:
                    if not watch:
                        with suppress(PackageError, OSError):
                            watch = [library.damaged_root(entry), library.overlay_dir(cid, entry["version"])]
                        seen = _stamps(watch)
                    code, detail = package_failure(caught)
                    if isinstance(caught, OSError) and code != "file_in_use":
                        code = "missing_or_escaping_file"
                    elif not isinstance(caught, (PackageError, OSError)):
                        code = "invalid_persona_or_lore"
                    package, error, broken = None, code + (f": {detail}" if detail else ""), not refused_read(caught)
                    if previous is None or previous[4] is None:
                        LOG.warning("character package %s unavailable: %s", cid, code)
            checks[cid] = (ref, watch, seen, package, error, broken)
            paths.extend(watch)
            stamps.extend(seen)
            if package is None:
                unavailable[cid] = error
                if broken: damaged.append(self._refusal(cid, error))
            else:
                packages[cid] = package
            entries.append((entry, package, None if package else self._refusal(cid, error)))
        self._checks, self._packages, self._unavailable, self._damaged, self._entries = checks, packages, unavailable, damaged, entries
        self._default = snapshot.get("default_character")
        self._verified = (paths, stamps) if len(packages) + len(damaged) == len(checks) else None

    def library(self):
        from character_library import Library
        return Library(self.catalog.parent, catalog_name=self.catalog.name)

    def entries(self):
        """(catalog row, package or None, why there is none) of every character."""
        self._refresh()
        return self._entries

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

    def motion_titles(self, cid):
        """{action id: the name the user gave it} of cid's motions."""
        return self.library().motion_titles(cid) if self.catalog is not None else {}

    def tabled_motions(self, cid):
        """character_library.Library.tabled_motions of cid."""
        return self.library().tabled_motions(cid) if self.catalog is not None else {}

    def startup(self, requested=None):
        self._refresh()
        cid = self.default() if requested is None else requested or None
        if cid is None or cid in self._unavailable:
            return None
        self.load_card(cid)
        return cid

    def refusal(self, requested=None):
        """What GET /state says of the character startup did not take, None for no character."""
        self._refresh()
        cid = self.default() if requested is None else requested
        return self._refusal(cid, self._unavailable[cid]) if cid in self._unavailable else None

    @staticmethod
    def _refusal(cid, error):
        code, _, detail = error.partition(": ")
        return {"id": cid, "code": code, **({"detail": detail} if detail else {})}

    def damaged(self):
        """The refusal of each character whose package is damaged; one that could not be read just now is not among them."""
        self._refresh()
        return self._damaged

    def package(self, cid):
        self._refresh(cid)
        if cid in self._unavailable:
            from character_library import PackageError
            raise PackageError(self._unavailable[cid])
        package = self._packages.get(cid)
        if package is None: raise ValueError(f"unknown character {cid!r}")
        return package

    def lore_file(self, cid):
        package = self.package(cid)
        return package.resolve(package.lore_ref)

    def _read_package_card(self, package, *, preparing=False):
        key = (package.key, package.card_ref["file"])
        cached = self._cards.get(key)
        if cached is None:
            data = package.resolve(package.card_ref).read_bytes()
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
            cached = (card, data)
            # A reader that already holds a retired generation must not put it back in the cache.
            if preparing or self._packages.get(package.id) is package:
                self._cards[key] = cached
        return cached

    def load_card(self, cid):
        return copy.deepcopy(self._read_package_card(self.package(cid))[0])

    def named_cards(self):
        cards = {}
        for cid in self.ids():
            if cid in self._unavailable:
                continue
            try:
                cards[cid] = self._read_package_card(self.package(cid))[0]
            except (ValueError, FileNotFoundError, NotADirectoryError):
                if cid not in self._unavailable:
                    raise
        return cards

    def names(self):
        return list(dict.fromkeys(name for card in self.named_cards().values() for name in
                                  [card["name"], *(entry["name"] for entry in card.get("i18n", {}).values() if "name" in entry)]))

    def revision(self, cid):
        return hashlib.sha256(self._read_package_card(self.package(cid))[1]).hexdigest()[:12]

    def voice(self, cid):
        voice = self.package(cid).components.get("voice")
        return (voice["character"], voice["language"]) if voice else None

