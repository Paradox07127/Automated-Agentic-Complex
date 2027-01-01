import base64
from dataclasses import dataclass
import os
from pathlib import Path
import re
import secrets
import shutil
import threading
import zipfile
import zlib

from character_library import PackageError, extract_zip
from fsutil import atomic_write_json, read_json
from infra import plugins
from infra.set_aside import set_aside
from plugins.manifest import ICON_TYPES, Manifest, PluginError, check_size, files, load, valid

STATE = "state.json"
STAGING = ".staging"
REPLACED = "-replaced"
ARCHIVES = (".acplugin", ".zip")
# The ids of the plug-ins made in the app, the ones its form can edit; no import may take one.
MADE = re.compile(r"mine\.[0-9a-f]{8}")


@dataclass(frozen=True)
class Loaded:
    manifest: Manifest | None
    icon: str | None
    reason: str | None = None


def _skipped(name):
    parts = name.split("/")
    return parts[0] == "__MACOSX" or any(part.startswith(".") for part in parts)


def _unzip(source, stage):
    try:
        with zipfile.ZipFile(source) as archive:
            infos = [info for info in archive.infolist() if not info.is_dir() and not _skipped(info.filename)]
        # zipfile stops each entry at its declared size, so the declared sizes bound what is written.
        check_size(len(infos), sum(info.file_size for info in infos))
        stage.mkdir()
        extract_zip(source, stage, skip=_skipped)
    except (PackageError, zipfile.BadZipFile, zlib.error, EOFError, OSError):
        raise PluginError("invalid_package: archive") from None


def _package(stage):
    if (stage / "plugin.json").exists():
        return stage
    children = [child for child in stage.iterdir() if not child.name.startswith(".")]
    return children[0] if len(children) == 1 and children[0].is_dir() else stage


def _loaded(folder):
    manifest = load(folder)
    if manifest.id == STATE:
        raise PluginError("invalid_manifest: id")
    if manifest.icon is None:
        return Loaded(manifest, None)
    kind = ICON_TYPES[Path(manifest.icon).suffix.lower()]
    return Loaded(manifest, f"data:{kind};base64," + base64.b64encode((folder / manifest.icon).read_bytes()).decode())


def _values(rows, saved):
    return {row["key"]: saved[row["key"]] if row["key"] in saved and valid(row, saved[row["key"]]) else row["default"]
            for row in rows}


class UserPlugins:
    def __init__(self, root: Path, account):
        self.root, self.account = Path(root), account
        self._lock = threading.Lock()
        self._installed = {}
        self._state = {}
        self._staged = {}
        # None, or why state.json did not read: "refused" (could not be opened) or "damaged".
        self._unreadable = None

    def scan(self):
        shutil.rmtree(self.root / STAGING, ignore_errors=True)
        (self.root / STAGING).mkdir(parents=True, exist_ok=True)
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
            except (PluginError, OSError) as error:
                found = Loaded(None, None, str(error))
            installed[folder.name] = found
        with self._lock:
            self._installed = installed
            self._load_state()

    def _load_state(self):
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
        if self._unreadable:
            self._load_state()
        if self._unreadable == "refused":
            raise PluginError("state_unreadable")
        if self._unreadable and change:
            try:
                set_aside(self.root / STATE)
            except OSError:
                raise PluginError("state_unreadable") from None

    @staticmethod
    def _record(found, saved):
        saved = saved if isinstance(saved, dict) else {}
        settings = saved["settings"] if isinstance(saved.get("settings"), dict) else {}
        return {"on": saved["on"] if isinstance(saved.get("on"), bool) else True,
                "settings": _values(found.manifest.settings, settings) if found.manifest else settings}

    def _write(self):
        try:
            atomic_write_json(self.root / STATE, self._state, ensure_ascii=False, indent=2)
        except OSError:
            self._load_state()
            raise
        self._unreadable = None

    def _import_record(self, manifest):
        settings = self._state.get(manifest.id, {}).get("settings", {})
        return {"on": True, "settings": _values(manifest.settings, settings)}

    def stage(self, path):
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
            if MADE.fullmatch(found.manifest.id):
                raise PluginError("invalid_manifest: id")
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise
        manifest = found.manifest
        with self._lock:
            self._staged[token] = (folder, found)
            old = self._installed.get(manifest.id)
            record = self._import_record(manifest)
        replaces = None
        if old is not None:
            before = old.manifest
            replaces = {"version": before.version if before else None, "added": {
                field: [item for item in getattr(manifest, field) if item not in (getattr(before, field) if before else [])]
                for field in ("requires", "outbound", "permissions")}}
        return {"token": token, "preview": {**self._entry(manifest.id, found, record), "replaces": replaces}}

    def confirm(self, token):
        """Its id, None for an unknown token; a replaced plug-in keeps its settings."""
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
                self._state[plugin_id] = self._import_record(found.manifest)
                self._write()
            except OSError:
                shutil.rmtree(target, ignore_errors=True)
                if replacing:
                    os.replace(aside, target)
                raise
            shutil.rmtree(self.root / STAGING / token, ignore_errors=True)
            shutil.rmtree(aside, ignore_errors=True)
            self._installed[plugin_id] = found
        return plugin_id

    def make(self, name, prompt, reads, plugin_id=None):
        """Writes a plug-in of one action, or plugin_id's again; its id, None when plugin_id was not made here."""
        with self._lock:
            if plugin_id is not None and not (plugin_id in self._installed and MADE.fullmatch(plugin_id)):
                return None
            self._writable()
            plugin_id = plugin_id or "mine." + secrets.token_hex(4)
            self._state.setdefault(plugin_id, {"on": True, "settings": {}})
            self._write()
            folder = self.root / plugin_id
            folder.mkdir(exist_ok=True)
            atomic_write_json(folder / "plugin.json", {"id": plugin_id, "name": name, "actions": [
                {"id": "ask", "title": name, "inputs": [] if reads == "none" else [reads], "prompt": prompt}]},
                ensure_ascii=False, indent=2)
            self._installed[plugin_id] = _loaded(folder)
        return plugin_id

    def cancel(self, token):
        with self._lock:
            staged = self._staged.pop(token, None)
        shutil.rmtree(self.root / STAGING / token, ignore_errors=True)
        return staged is not None

    def remove(self, plugin_id):
        with self._lock:
            if plugin_id not in self._installed:
                return False
            self._writable()
            folder = self.root / plugin_id
            if os.path.islink(folder) or os.path.isjunction(folder):  # rmtree refuses a link; only the link goes
                os.unlink(folder)
            else:
                shutil.rmtree(folder)
            # An old version that could not be deleted when it was replaced; the next scan would put it back.
            shutil.rmtree(self.root / f".{plugin_id}{REPLACED}", ignore_errors=True)
            del self._installed[plugin_id]
            del self._state[plugin_id]
            self._write()
        return True

    def set(self, plugin_id, on=None, settings=None):
        with self._lock:
            found = self._installed[plugin_id]
            rows = {row["key"]: row for row in (found.manifest.settings if found.manifest else [])}
            for key, value in (settings or {}).items():
                if key not in rows or not valid(rows[key], value):
                    raise PluginError("invalid_setting: " + key)
            self._writable()
            record = self._state[plugin_id]
            self._state[plugin_id] = {"on": record["on"] if on is None else on,
                                      "settings": {**record["settings"], **(settings or {})}}
            self._write()
        return self.entry(plugin_id)

    def installed(self, plugin_id):
        with self._lock:
            return self._installed.get(plugin_id)

    def values(self, plugin_id):
        with self._lock:
            return dict(self._state[plugin_id]["settings"])

    def on(self, plugin_id):
        with self._lock:
            found, record = self._installed.get(plugin_id), self._state.get(plugin_id)
        return found is not None and found.manifest is not None and record["on"] and not plugins.unmet(found.manifest.requires)

    def entry(self, plugin_id):
        with self._lock:
            found, record = self._installed[plugin_id], self._state[plugin_id]
        return self._entry(plugin_id, found, record)

    def entries(self):
        with self._lock:
            rows = [(plugin_id, self._installed[plugin_id], self._state[plugin_id]) for plugin_id in sorted(self._installed)]
        return [self._entry(*row) for row in rows]

    def _entry(self, plugin_id, found, record):
        manifest = found.manifest
        entry = {"id": plugin_id, "kind": "user", "icon": found.icon, "section": "custom", "default": True,
                 "requires": [], "permissions": [], "outbound": [], "cost": "model", "on": record["on"],
                 "name": plugin_id, "description": None, "author": None, "version": None, "prompt": None,
                 "settings": [], "actions": [], "skipped": [], "state": "broken", "reason": found.reason, "unmet": []}
        if manifest is None:
            return entry
        unmet = plugins.unmet(manifest.requires)
        state = "off" if not record["on"] else "missing_prerequisite" if unmet \
            else "missing_account" if not self.account()["ready"] else "usable"
        return {**entry, "requires": manifest.requires, "permissions": manifest.permissions,
                "outbound": manifest.outbound, "name": manifest.name,
                "description": manifest.description, "author": manifest.author, "version": manifest.version,
                "prompt": manifest.actions[0]["prompt"] if MADE.fullmatch(plugin_id) else None,
                "settings": [{**row, "value": record["settings"][row["key"]]} for row in manifest.settings],
                "actions": [{key: action[key] for key in ("id", "title", "inputs")} for action in manifest.actions],
                "skipped": manifest.skipped,
                "state": state, "reason": "state_unreadable" if self._unreadable else None, "unmet": unmet}
