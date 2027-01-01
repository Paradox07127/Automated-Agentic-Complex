from collections import namedtuple
from contextlib import suppress
import copy
import hashlib
import json
import logging
import os
from pathlib import Path
import threading

from brain.language import SUPPORTED
from brain.persona import names_of
from infra.platform import long_path

DEV_CATALOG = os.environ.get("AGENTD_DEV_CATALOG") or None
LOG = logging.getLogger(__name__)
_Entry = namedtuple("_Entry", "ref watch seen package card revision error broken", defaults=(None, None, None, None, False))


def _good_lines(lines, cid):
    """Of a card's lines, the entries that map reply languages to text; each other part is logged and left out."""
    good = {}
    for event, entries in lines.items() if isinstance(lines, dict) else [("", None)]:
        if not isinstance(entries, list):
            LOG.warning("%s: persona card lines.%s is not a list", cid, event)
            continue
        good[event] = []
        for index, entry in enumerate(entries):
            if isinstance(entry, dict) and entry and all(
                    code in SUPPORTED and isinstance(text, str) and text.strip() for code, text in entry.items()):
                good[event].append(entry)
            else:
                LOG.warning("%s: persona card lines.%s[%s] does not map reply languages to text", cid, event, index)
    return good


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
        self._damaged = []
        self._entries = []
        self._checks = {}
        self._verified = None
        self._default = None
        self._worn = {}  # look id -> the character who wears it
        self._shown = {}  # character id -> the id of the package whose body the renderer last showed her in

    def _current(self, cid):
        """Whether the catalog and cid's files, or with None every character's, are as last read."""
        verified = self._verified
        if verified is None:
            return False
        paths, stamps = verified
        if (check := self._checks.get(cid)) is not None:
            paths, stamps = [self.catalog, *check.watch], [stamps[0], *check.seen]
        try:
            return _stamps(paths) == stamps
        except OSError:
            return False  # reload identifies the package whose files are held

    def _refresh(self, cid=None):
        if self.catalog is None or self._current(cid):
            return
        with self._refresh_lock:
            if not self._current(cid):
                self._reload()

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
        checks, damaged, entries = {}, [], []
        for entry in snapshot["characters"]:
            cid, ref = entry["id"], entry["package"]
            previous = self._checks.get(cid)
            watch = previous.watch if previous and previous.ref == ref else []
            seen = []
            try:
                seen = _stamps(watch)
                # One that was only held or denied is tried again: no stamp tells when it is let go.
                if previous and previous.ref == ref and previous.seen == seen and (previous.package or previous.broken):
                    check = previous
                else:
                    package = library.load_entry(entry)
                    watch = [package.path, package.overlay]
                    seen = _stamps(watch)
                    check = _Entry(ref, watch, seen, package, *self._read_package_card(package))
            except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as caught:
                if not watch:
                    try:
                        with suppress(PackageError):
                            watch = [library.damaged_root(entry), library.overlay_dir(cid, entry["version"])]
                        seen = _stamps(watch)
                    except OSError as denied:
                        caught = denied
                code, detail = package_failure(caught)
                if isinstance(caught, OSError) and code not in ("file_in_use", "file_access_denied"):
                    code = "missing_or_escaping_file"
                elif not isinstance(caught, (PackageError, OSError)):
                    code = "invalid_persona_or_lore"
                check = _Entry(ref, watch, seen, error=code + (f": {detail}" if detail else ""), broken=not refused_read(caught))
                if previous is None or previous.error is None:
                    LOG.warning("character package %s unavailable: %s", cid, code)
            checks[cid] = check
            paths.extend(watch)
            stamps.extend(seen)
            refusal = self._refusal(cid, check.error) if check.error else None
            if check.broken: damaged.append(refusal)
            entries.append((entry, check.package, refusal))
        self._checks, self._damaged, self._entries = checks, damaged, entries
        self._default = snapshot.get("default_character")
        self._worn = {entry["id"]: entry["worn_by"] for entry in snapshot["characters"] if "worn_by" in entry}
        self._verified = None if any(c.error and not c.broken for c in checks.values()) else (paths, stamps)

    def library(self):
        from character_library import Library
        return Library(self.catalog.parent, catalog_name=self.catalog.name)

    def entries(self):
        """(catalog row, package or None, why there is none) of every character and every look worn by one."""
        self._refresh()
        return self._entries

    def ids(self):
        self._refresh()
        return sorted(self._checks.keys() - self._worn.keys())

    def worn(self, cid):
        """The packages of the user's models cid can wear as a look."""
        self._refresh()
        return [check.package for look, by in self._worn.items() if by == cid and (check := self._checks[look]).package]

    def show(self, cid, body_id):
        """The renderer shows cid in the body of the package body_id: her own, or one of worn."""
        self._shown[cid] = body_id

    def body(self, cid):
        """The package whose body cid has now, for what moves her; package has her words and her voice."""
        self._refresh()
        return self.package(self._body_id(cid))

    def _body_id(self, cid):
        shown = self._shown.get(cid)
        return shown if shown is not None and self._worn.get(shown) == cid and self._checks[shown].package else cid

    def available(self, cid):
        self._refresh(cid)
        return (check := self._checks.get(cid)) is not None and check.package is not None

    def registered(self, cid):
        self._refresh(cid)
        return cid in self._checks

    def motion_titles(self, cid):
        """{action id: the name the user gave it} of the motions of the body cid has now."""
        return self.library().motion_titles(self._body_id(cid)) if self.catalog is not None else {}

    def tabled_motions(self, cid):
        """character_library.Library.tabled_motions of cid."""
        return self.library().tabled_motions(cid) if self.catalog is not None else {}

    def startup(self, requested=None):
        self._refresh()
        cid = self._default if requested is None else requested or None
        if cid is None: return None
        check = self._checks.get(cid)
        if check is None: raise ValueError(f"unknown character {cid!r}")
        return cid if check.package else None

    def refusal(self, requested=None):
        """What GET /state says of the character startup did not take, None for no character."""
        self._refresh()
        cid = self._default if requested is None else requested
        check = self._checks.get(cid)
        return self._refusal(cid, check.error) if check and check.error else None

    @staticmethod
    def _refusal(cid, error):
        code, _, detail = error.partition(": ")
        return {"id": cid, "code": code, **({"detail": detail} if detail else {})}

    def damaged(self):
        """The refusal of each character whose package is damaged; one that could not be read just now is not among them."""
        self._refresh()
        return self._damaged

    def _loaded(self, cid):
        self._refresh(cid)
        checked = self._checks.get(cid)
        if checked is None: raise ValueError(f"unknown character {cid!r}")
        if checked.error:
            from character_library import PackageError
            raise PackageError(checked.error)
        return checked

    def package(self, cid):
        return self._loaded(cid).package

    def lore_file(self, cid):
        package = self.package(cid)
        return package.resolve(package.lore_ref)

    @staticmethod
    def _read_package_card(package):
        data = package.resolve(package.card_ref).read_bytes()
        card = json.loads(data.decode("utf-8"))
        if "lines" in card:
            card["lines"] = _good_lines(card["lines"], package.id)
        return card, hashlib.sha256(data).hexdigest()[:12]

    def load_card(self, cid):
        return copy.deepcopy(self._loaded(cid).card)

    def named_cards(self):
        self._refresh()
        return {cid: check.card for cid, check in sorted(self._checks.items()) if check.package and cid not in self._worn}

    def names(self):
        return list(dict.fromkeys(name for card in self.named_cards().values() for name in names_of(card)))

    def revision(self, cid):
        return self._loaded(cid).revision

    def voice(self, cid):
        voice = self.package(cid).components.get("voice")
        return (voice["character"], voice["language"]) if voice else None

