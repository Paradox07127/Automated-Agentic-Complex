"""User plug-ins under <state>/plugins: <root>/<id>/ holds a package's files and <root>/state.json each one's switch,
settings and install time; an import is unpacked and checked under <root>/.staging/<token>/ until the user confirms it."""
import base64
from dataclasses import dataclass
import os
from pathlib import Path
import secrets
import shutil
import tempfile
import threading
import zipfile
import zlib

from character_library import PackageError, extract_zip
from fsutil import atomic_write_json, read_json
from infra import plugins
from infra.localtime import wall
from plugins.manifest import ICON_TYPES, MAX_BYTES, MAX_FILES, Manifest, PluginError, files, load, valid

STATE = "state.json"
STAGING = ".staging"
REPLACED = "-replaced"
ARCHIVES = (".acplugin", ".zip")


@dataclass(frozen=True)
class Loaded:
    """An installed or staged package: its manifest and icon as a data: URL, or why it did not load."""
    manifest: Manifest | None
    icon: str | None
    reason: str | None = None


def _skipped(name):
    """macOS resource forks and hidden files are no part of a package."""
    parts = name.split("/")
    return parts[0] == "__MACOSX" or any(part.startswith(".") for part in parts)


def _unzip(source, stage):
    try:
        with zipfile.ZipFile(source) as archive:
            infos = [info for info in archive.infolist() if not info.is_dir() and not _skipped(info.filename)]
        if len(infos) > MAX_FILES:
            raise PluginError("invalid_package: files")
        # zipfile stops each entry at its declared size, so the declared sizes bound what is written.
        if sum(info.file_size for info in infos) > MAX_BYTES:
            raise PluginError("invalid_package: bytes")
        extract_zip(source, stage, skip=_skipped)
    except (PackageError, zipfile.BadZipFile, zlib.error, EOFError, OSError):
        raise PluginError("invalid_package: archive") from None


def _package(stage):
    """The folder holding plugin.json: stage, or the one folder a ZIP of a folder unpacks to."""
    if (stage / "plugin.json").exists():
        return stage
    children = [child for child in stage.iterdir() if not child.name.startswith(".")]
    return children[0] if len(children) == 1 and children[0].is_dir() else stage


def _loaded(folder):
    manifest = load(folder)
    if manifest.id == STATE:  # its folder would take the state file's place
        raise PluginError("invalid_manifest: id")
    if manifest.icon is None:
        return Loaded(manifest, None)
    kind = ICON_TYPES[Path(manifest.icon).suffix.lower()]
    return Loaded(manifest, f"data:{kind};base64," + base64.b64encode((folder / manifest.icon).read_bytes()).decode())


def _values(rows, saved):
    """Each row's saved value when it still fits the row, else its default."""
    return {row["key"]: saved[row["key"]] if row["key"] in saved and valid(row, saved[row["key"]]) else row["default"]
            for row in rows}


def _unmet(manifest):
    return [item for item in manifest.requires if not any(plugins.on(part) for part in item.split("|"))]


def _set_aside(path):
    """Copies the file at path to the first free name of <name>.unreadable, -2, -3 …, made as atomic_write_text
    makes path, so the copy is as private as the file."""
    aside, n = path.with_name(path.name + ".unreadable"), 1
    while aside.exists():
        n += 1
        aside = path.with_name(f"{path.name}.unreadable-{n}")
    fd, temporary = tempfile.mkstemp(prefix=f".{aside.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(path.read_bytes())
        os.replace(temporary, aside)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class UserPlugins:
    def __init__(self, root: Path, account):
        """account() -> the chat kernel's readiness {"ready", "error"}, as models.plugin_state.account reports it."""
        self.root, self.account = Path(root), account
        self._lock = threading.Lock()
        self._installed = {}  # id -> Loaded
        self._state = {}  # id -> {"on", "settings", "installed_at"}
        self._staged = {}  # token -> (package folder, Loaded)
        # state.json is there but did not read, "refused" (could not be opened) or "damaged" (its content is no state):
        # every plug-in off and nothing written until the user changes one
        self._unreadable = None

    def scan(self):
        """Loads every installed package; one that fails is listed broken. Empties staging, and puts back a version
        a reimport moved aside when agentd ended before the new one took its place."""
        shutil.rmtree(self.root / STAGING, ignore_errors=True)
        (self.root / STAGING).mkdir(parents=True)
        for aside in self.root.glob(".*" + REPLACED):
            target = self.root / aside.name[1:-len(REPLACED)]
            if target.exists():
                shutil.rmtree(aside, ignore_errors=True)
            else:
                os.replace(aside, target)
        installed = {}
        for folder in sorted(self.root.iterdir()):
            if not folder.is_dir() or folder.name.startswith("."):
                continue
            try:
                found = _loaded(folder)
                if found.manifest.id != folder.name:
                    raise PluginError("invalid_manifest: id")
            except PluginError as error:
                found = Loaded(None, None, str(error))
            installed[folder.name] = found
        with self._lock:
            self._installed = installed
            self._load_state()

    def _load_state(self):
        """Reads state.json into the records; missing, every plug-in takes its defaults."""
        refused = False
        try:
            saved = read_json(self.root / STATE)
        except FileNotFoundError:
            saved = {}
        except OSError:
            saved, refused = None, True
        except ValueError:
            saved = None
        self._unreadable = None if isinstance(saved, dict) else "refused" if refused else "damaged"
        self._state = {plugin_id: self._record(found, {"on": False} if self._unreadable else saved.get(plugin_id))
                       for plugin_id, found in self._installed.items()}

    def _writable(self, change=True):
        """PluginError `state_unreadable` while state.json still cannot be opened; a change would write over it. A
        change to a state.json damaged past reading first copies it aside, then writes every plug-in off but this one."""
        if self._unreadable:
            self._load_state()
        if self._unreadable == "refused":
            raise PluginError("state_unreadable")
        if self._unreadable and change:
            try:
                _set_aside(self.root / STATE)
            except OSError:
                raise PluginError("state_unreadable") from None
            self._unreadable = None

    @staticmethod
    def _record(found, saved):
        saved = saved if isinstance(saved, dict) else {}
        settings = saved["settings"] if isinstance(saved.get("settings"), dict) else {}
        return {"on": saved["on"] if isinstance(saved.get("on"), bool) else True,
                "settings": _values(found.manifest.settings, settings) if found.manifest else settings,  # kept until it loads again
                "installed_at": saved["installed_at"] if isinstance(saved.get("installed_at"), str) else None}

    def _write(self):
        try:
            atomic_write_json(self.root / STATE, self._state, ensure_ascii=False, indent=2)
        except OSError:
            self._load_state()  # a change that was not saved does not run either
            raise

    def stage(self, path):
        """Copies or unpacks the folder or .acplugin/.zip file at path into staging and checks it: {token, preview}, the
        preview being its table entry once installed plus `replaces`. PluginError for a package agentd refuses."""
        with self._lock:
            self._writable(change=False)
        path = Path(path)
        token = secrets.token_hex(16)
        stage = self.root / STAGING / token
        try:
            if path.is_dir():
                files(path)
                shutil.copytree(path, stage)
            elif path.suffix.lower() in ARCHIVES:
                _unzip(path, stage)
            else:
                raise PluginError("invalid_package: kind")
            folder = _package(stage)
            found = _loaded(folder)
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise
        manifest = found.manifest
        with self._lock:
            self._staged[token] = (folder, found)
            old = self._installed.get(manifest.id)
            record = {"on": True, "settings": _values(manifest.settings, self._state.get(manifest.id, {}).get("settings", {})),
                      "installed_at": None}
        replaces = None
        if old is not None:
            before = old.manifest
            replaces = {"version": before.version if before else None, "added": {
                field: [item for item in getattr(manifest, field) if item not in (getattr(before, field) if before else [])]
                for field in ("requires", "outbound", "permissions")}}
        return {"token": token, "preview": {**self._entry(manifest.id, found, record), "replaces": replaces}}

    def confirm(self, token):
        """Moves the staged package into place, replacing an installed one of its id but keeping its saved settings, and
        turns it on: its id, None for an unknown token. PluginError `state_unreadable` keeps it staged."""
        with self._lock:
            if token not in self._staged:
                return None
            self._writable()
            folder, found = self._staged.pop(token)
            plugin_id = found.manifest.id
            # Beside the installed one, not in staging, so the next scan puts it back if agentd ends in between.
            target, aside = self.root / plugin_id, self.root / f".{plugin_id}{REPLACED}"
            replacing = target.exists()
            if replacing:
                os.replace(target, aside)
            try:
                os.replace(folder, target)
            except OSError:
                if replacing:
                    os.replace(aside, target)
                raise
            shutil.rmtree(self.root / STAGING / token, ignore_errors=True)
            shutil.rmtree(aside, ignore_errors=True)
            self._installed[plugin_id] = found
            self._state[plugin_id] = {"on": True, "installed_at": wall(), "settings": _values(
                found.manifest.settings, self._state.get(plugin_id, {}).get("settings", {}))}
            self._write()
        return plugin_id

    def cancel(self, token):
        """Drops a staged package; False for an unknown token."""
        with self._lock:
            staged = self._staged.pop(token, None)
        shutil.rmtree(self.root / STAGING / token, ignore_errors=True)
        return staged is not None

    def remove(self, plugin_id):
        """Deletes an installed package and its state; False when none has that id. A failure on disk keeps it listed."""
        with self._lock:
            if plugin_id not in self._installed:
                return False
            self._writable()
            folder = self.root / plugin_id
            if os.path.islink(folder) or os.path.isjunction(folder):  # rmtree refuses a link; only the link goes
                os.unlink(folder)
            else:
                shutil.rmtree(folder)
            del self._installed[plugin_id]
            del self._state[plugin_id]
            self._write()
        return True

    def set(self, plugin_id, on=None, settings=None):
        """Changes the switch and settings values of an installed plug-in: its entry. KeyError for an unknown id,
        PluginError `invalid_setting: <key>` for a key it has no row of or a value that does not fit the row."""
        with self._lock:
            found = self._installed[plugin_id]
            rows = {row["key"]: row for row in (found.manifest.settings if found.manifest else [])}
            for key, value in (settings or {}).items():
                if key not in rows or not valid(rows[key], value):
                    raise PluginError("invalid_setting: " + key)
            self._writable()
            record = self._state[plugin_id]
            self._state[plugin_id] = {**record, "on": record["on"] if on is None else on,
                                      "settings": {**record["settings"], **(settings or {})}}
            self._write()
        return self.entry(plugin_id)

    def installed(self, plugin_id):
        """The Loaded package of an installed id, or None."""
        with self._lock:
            return self._installed.get(plugin_id)

    def values(self, plugin_id):
        """Its current settings values by key."""
        with self._lock:
            return dict(self._state[plugin_id]["settings"])

    def on(self, plugin_id):
        """Whether it runs: it loaded, its switch is on and every `requires` item has a part that runs."""
        with self._lock:
            found, record = self._installed.get(plugin_id), self._state.get(plugin_id)
        return found is not None and found.manifest is not None and record["on"] and not _unmet(found.manifest)

    def entry(self, plugin_id):
        with self._lock:
            found, record = self._installed[plugin_id], self._state[plugin_id]
        return self._entry(plugin_id, found, record)

    def entries(self):
        with self._lock:
            rows = [(plugin_id, self._installed[plugin_id], self._state[plugin_id]) for plugin_id in sorted(self._installed)]
        return [self._entry(*row) for row in rows]

    def _entry(self, plugin_id, found, record):
        """Its GET /plugins entry."""
        manifest = found.manifest
        entry = {"id": plugin_id, "kind": "user", "icon": found.icon, "section": "custom", "default": True,
                 "requires": [], "permissions": [], "outbound": [], "cost": "model", "on": record["on"],
                 "name": plugin_id, "description": None, "author": None, "version": None, "source": "file",
                 "settings": [], "actions": [], "state": "broken", "reason": found.reason, "requires_unmet": []}
        if manifest is None:
            return entry
        unmet = _unmet(manifest)
        state = "off" if not record["on"] else "missing_prerequisite" if unmet \
            else "missing_account" if not self.account()["ready"] else "usable"
        return {**entry, "requires": manifest.requires, "permissions": manifest.permissions,
                "outbound": manifest.outbound, "cost": manifest.cost, "name": manifest.name,
                "description": manifest.description, "author": manifest.author, "version": manifest.version,
                "settings": [{**row, "value": record["settings"][row["key"]]} for row in manifest.settings],
                "actions": [{key: action[key] for key in ("id", "title", "inputs")} for action in manifest.actions],
                "state": state, "reason": "state_unreadable" if self._unreadable else None, "requires_unmet": unmet}
