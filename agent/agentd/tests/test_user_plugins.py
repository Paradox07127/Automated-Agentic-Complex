"""User plug-ins: plugin.json checks, the store under <state>/plugins, the /plugins routes and a plug-in turn's tool mode."""
from contextlib import nullcontext
import copy
import errno
import json
import os
from pathlib import Path
import random
import shutil
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest import mock
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from character_agent.integration import turn_mode
from daemon.agentd_server import AgentdServer
from plugins.manifest import MAX_BYTES, MAX_FILES, PluginError, load
from plugins.store import STATE, UserPlugins
from test_plugin_routes import request
from test_plugin_state import LIMITS, TODAY, running
from tool_gateway.registry import BUILTIN, REGISTRY

ID = "alice.screenshot-translate"
EXAMPLE = {
    "id": ID,
    "name": {"zh-Hans": "截图翻译", "en": "Screenshot translate"},
    "description": {"zh-Hans": "把你按下时那一屏里的字翻成你选的语言", "en": "Translates the text on screen"},
    "author": "alice",
    "version": "1.0.0",
    "icon": "icon.svg",
    "requires": [],
    "settings": [
        {"key": "target", "kind": "select", "title": {"zh-Hans": "翻成"}, "description": {"zh-Hans": "她念出来的语言"},
         "options": [{"value": "zh-Hans", "label": {"zh-Hans": "简体中文"}}, {"value": "en", "label": "English"}],
         "default": "zh-Hans"}],
    "actions": [
        {"id": "translate", "title": {"zh-Hans": "翻译截图"}, "inputs": ["screenshot"],
         "prompt": {"zh-Hans": "把截图里的字翻成{target}，用一两句话告诉我。",
                    "en": "Translate the text in the screenshot into {target}."}}],
}
ICON = b'<svg xmlns="http://www.w3.org/2000/svg"/>'
READY = {"ready": True, "error": None}
STEPS = 25


def package(folder, manifest=EXAMPLE, files=None):
    """A plug-in folder holding manifest as plugin.json, an icon and files ({name: bytes})."""
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "plugin.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    (folder / "icon.svg").write_bytes(ICON)
    for name, data in (files or {}).items():
        (folder / name).write_bytes(data)
    return folder


def changed(**fields):
    manifest = copy.deepcopy(EXAMPLE)
    manifest.update(fields)
    return manifest


class Scratch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def store(self):
        store = UserPlugins(self.tmp / "state" / "plugins", lambda: READY)
        store.scan()
        return store


class ManifestTest(Scratch):
    def refused(self, code, manifest=EXAMPLE, files=None):
        with self.assertRaises(PluginError) as caught:
            load(package(self.tmp / "p", manifest, files))
        self.assertEqual(str(caught.exception), code)

    def test_an_icon_outside_the_package(self):
        self.refused("invalid_manifest: icon", changed(icon="../icon.svg"))


class StoreTest(Scratch):
    def test_confirm_installs_and_turns_it_on(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        root = self.tmp / "state" / "plugins"
        self.assertTrue((root / ID / "plugin.json").is_file())
        state = json.loads((root / "state.json").read_text(encoding="utf-8"))
        self.assertEqual((state[ID]["on"], state[ID]["settings"]), (True, {"target": "zh-Hans"}))
        self.assertEqual(list((root / ".staging").iterdir()), [])
        reopened = self.store()
        self.assertEqual([(e["id"], e["on"]) for e in reopened.entries()], [(ID, True)])

    def test_cancel_drops_the_staged_package(self):
        store = self.store()
        token = store.stage(package(self.tmp / "src"))["token"]
        self.assertTrue(store.cancel(token))
        self.assertFalse(store.cancel(token))
        self.assertIsNone(store.confirm(token))
        self.assertEqual(list((self.tmp / "state" / "plugins" / ".staging").iterdir()), [])

    def test_reimport_names_what_the_new_version_adds_and_keeps_settings(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "v1"))["token"])
        store.set(ID, on=False, settings={"target": "en"})
        actions = [*EXAMPLE["actions"], {"id": "explain", "title": "Explain", "inputs": ["selection"], "prompt": "Explain."}]
        staged = store.stage(package(self.tmp / "v2", changed(version="1.1.0", actions=actions)))
        self.assertEqual(staged["preview"]["replaces"],
                         {"version": "1.0.0", "added": {"requires": [], "outbound": ["wintext"], "permissions": []}})
        store.confirm(staged["token"])
        entry = store.entry(ID)
        self.assertEqual((entry["version"], entry["on"], entry["settings"][0]["value"]), ("1.1.0", True, "en"))
        self.assertEqual([a["id"] for a in entry["actions"]], ["translate", "explain"])

    def test_remove_deletes_files_and_state(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        self.assertTrue(store.remove(ID))
        root = self.tmp / "state" / "plugins"
        self.assertFalse((root / ID).exists())
        self.assertEqual(json.loads((root / "state.json").read_text(encoding="utf-8")), {})
        self.assertFalse(store.remove(ID))

    def test_a_remove_between_the_table_s_list_and_its_read_of_an_entry_is_no_error(self):
        root = self.tmp / "state" / "plugins"
        package(root / ID)
        package(root / "bob.other", changed(id="bob.other"))
        store = self.store()
        entry = store._entry

        def raced(*args, _once=[True]):  # another HTTP thread's DELETE lands as the table reads its first entry
            if _once and _once.pop():
                store.remove("bob.other")
            return entry(*args)
        store._entry = raced
        self.assertEqual([e["id"] for e in store.entries()], [ID, "bob.other"])
        self.assertEqual([e["id"] for e in store.entries()], [ID])

    def test_a_linked_package_folder_is_removed_as_a_link(self):
        root = self.tmp / "state" / "plugins"
        root.mkdir(parents=True)
        elsewhere = package(self.tmp / "elsewhere" / ID)
        if sys.platform == "win32":  # a symlink needs a privilege there; a junction does not
            import _winapi
            _winapi.CreateJunction(str(elsewhere), str(root / ID))
        else:
            (root / ID).symlink_to(elsewhere, target_is_directory=True)
        store = self.store()
        self.assertTrue(store.remove(ID))
        self.assertFalse(os.path.lexists(root / ID))
        self.assertTrue((elsewhere / "plugin.json").is_file())  # only the link goes
        self.assertEqual((store.installed(ID), store.entries(), json.loads((root / "state.json").read_text(encoding="utf-8"))),
                         (None, [], {}))

    def test_a_remove_that_fails_on_disk_keeps_the_package_listed(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        with patch("plugins.store.shutil.rmtree", side_effect=PermissionError("in use")):
            with self.assertRaises(PermissionError):
                store.remove(ID)
        self.assertEqual(([e["id"] for e in store.entries()], store.values(ID)), ([ID], {"target": "zh-Hans"}))
        self.assertTrue(store.remove(ID))

    def test_a_reimport_whose_move_into_place_fails_keeps_the_installed_version(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "v1"))["token"])
        token = store.stage(package(self.tmp / "v2", changed(version="1.1.0")))["token"]
        moved = os.replace

        def replace(src, dst):
            if Path(src).name == token:  # the staged package into place, after the old one moved aside
                raise PermissionError("in use")
            moved(src, dst)
        with patch("plugins.store.os.replace", side_effect=replace):
            with self.assertRaises(PermissionError):
                store.confirm(token)
        self.assertEqual([(e["id"], e["version"]) for e in self.store().entries()], [(ID, "1.0.0")])

    def test_a_reimport_cut_off_by_an_exit_leaves_one_whole_version_installed(self):
        root = self.tmp / "state" / "plugins"
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "v1"))["token"])
        moved, removed = os.replace, shutil.rmtree
        # (where agentd exits, the version installed after the next start)
        for step, version in (("between the moves", "1.0.0"), ("before the old version is deleted", "1.1.0")):
            with self.subTest(step=step):
                store = self.store()
                token = store.stage(package(self.tmp / step, changed(version="1.1.0")))["token"]

                def replace(src, dst):
                    if step == "between the moves" and Path(src).name == token:
                        raise SystemExit
                    moved(src, dst)

                def rmtree(path, *args, **kwargs):
                    if step != "between the moves" and Path(path).name.endswith("-replaced"):
                        raise SystemExit
                    removed(path, *args, **kwargs)
                with patch("plugins.store.os.replace", side_effect=replace), \
                        patch("plugins.store.shutil.rmtree", side_effect=rmtree), self.assertRaises(SystemExit):
                    store.confirm(token)
                self.assertEqual([(e["id"], e["version"]) for e in self.store().entries()], [(ID, version)])
                self.assertEqual(sorted(p.name for p in root.iterdir()), [".staging", ID, "state.json"])
                shutil.rmtree(root / ID)
                package(root / ID)

    def test_a_state_file_that_cannot_be_opened_keeps_every_plug_in_off_and_is_not_written_over(self):
        root = self.tmp / "state" / "plugins"
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        store.confirm(store.stage(package(self.tmp / "other", changed(id="bob.other")))["token"])
        store.set(ID, on=False, settings={"target": "en"})
        saved = (root / "state.json").read_bytes()
        with patch("plugins.store.read_json", side_effect=PermissionError(13, "in use")):
            store = self.store()
            self.assertEqual([(e["id"], e["on"], e["state"], e["reason"]) for e in store.entries()],
                             [(ID, False, "off", "state_unreadable"), ("bob.other", False, "off", "state_unreadable")])
            self.assertFalse(store.on("bob.other"))
            for change in (lambda: store.set("bob.other", on=True), lambda: store.remove(ID),
                           lambda: store.stage(package(self.tmp / "v2", changed(version="1.1.0")))):
                with self.assertRaisesRegex(PluginError, "state_unreadable"):
                    change()
        self.assertEqual((root / "state.json").read_bytes(), saved)
        self.assertEqual(sorted(p.name for p in root.iterdir()), [".staging", ID, "bob.other", "state.json"])
        # Once the file reads again, a change keeps what it holds.
        store.set("bob.other", settings={"target": "en"})
        self.assertEqual([(e["id"], e["on"]) for e in self.store().entries()], [(ID, False), ("bob.other", True)])
        self.assertEqual(self.store().values(ID), {"target": "en"})

    def test_a_state_file_past_reading_is_kept_aside_and_the_user_s_change_starts_a_new_one_all_off(self):
        root = self.tmp / "state" / "plugins"
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        store.confirm(store.stage(package(self.tmp / "other", changed(id="bob.other")))["token"])
        saved = (root / "state.json").read_bytes()
        changes = (("switch", lambda s: s.set("bob.other", on=True), {ID: False, "bob.other": True}),
                   ("remove", lambda s: s.remove(ID), {"bob.other": False}),
                   ("import", lambda s: s.confirm(s.stage(package(self.tmp / "new", changed(id="carol.new")))["token"]),
                    {ID: False, "bob.other": False, "carol.new": True}))
        for n, (name, change, on) in enumerate(changes, 1):
            for damaged in (saved[:-3], b"[]"):
                with self.subTest(change=name, damaged=damaged):
                    package(root / ID)
                    (root / "state.json").write_bytes(damaged)
                    store = self.store()
                    # Neither a refused setting nor a staged import that is cancelled changes anything on disk.
                    with self.assertRaisesRegex(PluginError, "invalid_setting"):
                        store.set(ID, settings={"target": "fr"})
                    store.cancel(store.stage(package(self.tmp / "v2", changed(version="1.1.0")))["token"])
                    self.assertEqual((root / "state.json").read_bytes(), damaged)
                    asides = sorted(root.glob("state.json.unreadable*"))
                    change(store)
                    kept = sorted(set(root.glob("state.json.unreadable*")) - set(asides))
                    self.assertEqual([p.read_bytes() for p in kept], [damaged])
                    self.assertEqual({key: record["on"] for key, record in
                                      json.loads((root / "state.json").read_text(encoding="utf-8")).items()}, on)
                    self.assertEqual([e["reason"] for e in self.store().entries()], [None] * len(on))
                    shutil.rmtree(root / "carol.new", ignore_errors=True)
        # A name already taken is never written over: the next one gets -2, -3, …
        self.assertEqual(sorted(p.name for p in root.glob("state.json.unreadable*")),
                         ["state.json.unreadable", *(f"state.json.unreadable-{n}" for n in range(2, 7))])

    def test_a_broken_plug_in_is_listed_and_the_others_load(self):
        root = self.tmp / "state" / "plugins"
        package(root / ID)
        (root / "bob.broken").mkdir(parents=True)
        (root / "bob.broken" / "plugin.json").write_text("{", encoding="utf-8")
        package(root / "carol.other", changed(id="carol.mismatch"))
        (root / ".staging" / "leftover").mkdir(parents=True)
        store = self.store()
        found = {e["id"]: e for e in store.entries()}
        self.assertEqual(found["bob.broken"]["state"], "broken")
        self.assertEqual(found["bob.broken"]["reason"], "invalid_manifest: plugin.json")
        self.assertEqual((found["carol.other"]["state"], found["carol.other"]["reason"]), ("broken", "invalid_manifest: id"))
        self.assertEqual(found[ID]["reason"], None)
        self.assertNotEqual(found[ID]["state"], "broken")
        self.assertFalse(store.on("bob.broken"))
        self.assertEqual(list((root / ".staging").iterdir()), [])

    def test_a_change_whose_state_write_fails_at_any_step_keeps_the_saved_state_and_runs_what_is_saved(self):
        """8 seeds x 10 switches, setting changes, removals and imports (one named like the state file); 3 in 4 fail
        as the disk fills, as the rename is refused, or as agentd is killed before the rename."""
        root, ids = self.tmp / "state" / "plugins", (ID, "bob.other", "state.json")
        view = lambda s: [(e["id"], e["version"], e["on"], e["reason"], s.values(e["id"])) for e in s.entries()]  # noqa: E731
        saved = lambda: (root / STATE).read_bytes() if (root / STATE).exists() else None  # noqa: E731
        faults = {"full": patch("fsutil.os.fsync", side_effect=OSError(errno.ENOSPC, "No space left on device")),
                  "refused": patch("fsutil._replace_retrying", side_effect=PermissionError(13, "in use")),
                  # the temporary file stays, as after a kill
                  "killed": patch.multiple("fsutil", _replace_retrying=mock.DEFAULT, os=mock.DEFAULT)}
        for seed in range(8):
            shutil.rmtree(root, ignore_errors=True)
            store, rng, log = self.store(), random.Random(seed), []
            for _ in range(10):
                kind, plugin_id = rng.choice(("set", "set", "set", "remove", "import")), rng.choice(ids)
                installed = [e["id"] for e in store.entries()]
                if kind == "set" and plugin_id not in installed:
                    kind = "import"
                fault = rng.choice((None, "full", "refused", "killed"))
                log.append((kind, plugin_id, fault))
                message = f"seed {seed}: {log}"
                if kind == "set":
                    args = dict(on=rng.choice((None, True, False)), settings=rng.choice((None, {"target": "en"},
                                                                                         {"target": "zh-Hans"})))
                    change = lambda: store.set(plugin_id, **args)  # noqa: E731
                elif kind == "remove":
                    change = lambda: store.remove(plugin_id)  # noqa: E731
                else:
                    version = rng.choice(("1.0.0", "1.1.0"))
                    source = self.tmp / "src" / plugin_id / version
                    if not source.exists():
                        package(source, changed(id=plugin_id, version=version))
                    change = lambda: store.confirm(store.stage(source)["token"])  # noqa: E731
                before = saved()
                with faults[fault] if fault else nullcontext() as patched:
                    if fault == "killed":
                        patched["_replace_retrying"].side_effect = SystemExit
                        patched["os"].configure_mock(fsync=os.fsync, fdopen=os.fdopen, path=os.path)
                    refused = None
                    try:
                        change()
                        failed = False
                    except PluginError as error:
                        failed, refused = True, str(error)
                    except (OSError, SystemExit):
                        failed = True
                if kind == "import" and plugin_id == STATE:
                    self.assertEqual(refused, "invalid_manifest: id", message)
                self.assertFalse((root / STATE).is_dir(), message)
                state = saved()
                if state is not None:
                    self.assertIsInstance(json.loads(state), dict, message)  # whole
                if failed:
                    self.assertEqual(state, before, message)
                reopened = self.store()  # what the next start reads
                self.assertTrue(all(reason is None for *_, reason, _ in view(reopened)), message)
                if fault == "killed":
                    store = reopened
                else:
                    self.assertEqual(view(store), view(reopened), message)

    def test_each_plug_in_keeps_the_last_switch_and_settings_given_it_through_any_run_of_saves_imports_and_restarts(self):
        """Fixed seeds × STEPS random steps: saves (each made twice), imports staged earlier and confirmed later, removals,
        a package that stops and starts loading, restarts and a restart while state.json cannot be opened."""
        tone = {"key": "tone", "kind": "select", "title": "Tone", "description": "How she says it",
                "options": [{"value": "calm", "label": "Calm"}, {"value": "brisk", "label": "Brisk"}], "default": "calm"}
        target = {**EXAMPLE["settings"][0],
                  "options": [*EXAMPLE["settings"][0]["options"], {"value": "ja", "label": "日本語"}]}
        ids, defaults = (ID, "bob.other", "carol.third"), {"target": "zh-Hans", "tone": "calm"}
        choices = (None, {}, {"target": "en"}, {"target": "ja"}, {"tone": "brisk"}, {"tone": "calm"},
                   {"target": "zh-Hans", "tone": "brisk"}, {"target": "fr"}, {"nope": "x"})
        sources = {plugin_id: package(self.tmp / "src" / plugin_id, changed(id=plugin_id, settings=[target, tone]))
                   for plugin_id in ids}
        for seed in range(8):
            rng, root, steps = random.Random(seed), self.tmp / f"seed-{seed}" / "plugins", []
            model, broken, staged, made = {}, set(), {}, [0]  # id -> {"on", "settings"}; id -> (token, store number)

            def restart():
                made[0] += 1
                store = UserPlugins(root, lambda: READY)
                store.scan()
                return store

            def fail(what):
                self.fail(f"seed {seed}: {what}\n  " + "\n  ".join(steps))
            store = restart()
            for plugin_id in ids:
                store.confirm(store.stage(sources[plugin_id])["token"])
                model[plugin_id] = {"on": True, "settings": dict(defaults)}
            for n in range(STEPS):
                kind = rng.choice(("set", "set", "set", "set", "stage", "stage", "confirm", "confirm", "remove", "break",
                                   "fix", "fix", "restart", "refused"))
                plugin_id = rng.choice(ids)
                if kind == "set" and plugin_id in model:
                    on, settings = rng.choice((None, True, False)), rng.choice(choices)
                    if on is None and settings is None:  # PUT refuses a body with neither
                        continue
                    steps.append(f"set {plugin_id} on={on} settings={settings}")
                    refused = settings and (plugin_id in broken or any(
                        key not in defaults or value == "fr" for key, value in settings.items()))
                    try:
                        first = store.set(plugin_id, on=on, settings=settings)
                    except PluginError as error:
                        if not refused or not str(error).startswith("invalid_setting"):
                            fail(f"set raised {error}")
                    else:
                        if refused:
                            fail("a setting that does not fit was saved")
                        model[plugin_id] = {"on": model[plugin_id]["on"] if on is None else on,
                                            "settings": {**model[plugin_id]["settings"], **(settings or {})}}
                        saved = (root / "state.json").read_bytes()
                        again = store.set(plugin_id, on=on, settings=settings)
                        if again != first or (root / "state.json").read_bytes() != saved:
                            fail("the same save made twice left another result than once")
                elif kind == "stage" and plugin_id not in staged:
                    steps.append(f"stage {plugin_id}")
                    staged[plugin_id] = (store.stage(sources[plugin_id])["token"], made[0])
                elif kind == "confirm" and plugin_id in staged:
                    token, number = staged.pop(plugin_id)
                    steps.append(f"confirm {plugin_id}" + (" staged before a restart" if number != made[0] else ""))
                    confirmed = store.confirm(token)
                    if number != made[0]:
                        if confirmed is not None:
                            fail("an import staged before a restart was confirmed")
                    else:
                        model[plugin_id] = {"on": True, "settings": model.get(plugin_id, {"settings": defaults})["settings"]}
                        broken.discard(plugin_id)
                elif kind == "remove" and plugin_id in model:
                    steps.append(f"remove {plugin_id}")
                    store.remove(plugin_id)
                    del model[plugin_id]
                    broken.discard(plugin_id)
                elif kind == "break" and plugin_id in model and plugin_id not in broken:
                    steps.append(f"break {plugin_id}, restart")
                    (root / plugin_id / "plugin.json").write_text("{", encoding="utf-8")
                    broken.add(plugin_id)
                    store = restart()
                elif kind == "fix" and plugin_id in broken:
                    steps.append(f"fix {plugin_id}, restart")
                    shutil.copytree(sources[plugin_id], root / plugin_id, dirs_exist_ok=True)
                    broken.discard(plugin_id)
                    store = restart()
                elif kind == "restart":
                    steps.append("restart")
                    store = restart()
                elif kind == "refused" and plugin_id in model:
                    on = rng.choice((True, False))
                    steps.append(f"restart while state.json cannot be opened, set {plugin_id} refused; "
                                 f"once it opens again set {plugin_id} on={on}")
                    saved = (root / "state.json").read_bytes()
                    with patch("plugins.store.read_json", side_effect=PermissionError(13, "in use")):
                        store = restart()
                        if any(e["on"] or e["state"] != "broken" and e["reason"] != "state_unreadable"
                               for e in store.entries()):
                            fail("a plug-in ran or said nothing while state.json could not be opened")
                        with self.assertRaisesRegex(PluginError, "state_unreadable"):
                            store.set(plugin_id, on=on)
                    if (root / "state.json").read_bytes() != saved:
                        fail("state.json was written while it could not be opened")
                    store.set(plugin_id, on=on)
                    model[plugin_id]["on"] = on
                else:
                    continue
                on_disk = {key: {"on": record["on"], "settings": record["settings"]} for key, record in
                           json.loads((root / "state.json").read_text(encoding="utf-8")).items()}
                if on_disk != model:
                    fail(f"state.json holds {on_disk}, the last saves gave {model}")
                held = {e["id"]: {"on": e["on"], "settings": store.values(e["id"])} for e in store.entries()}
                if held != model:
                    fail(f"agentd holds {held}, the last saves gave {model}")
    def test_on_needs_the_switch_and_every_prerequisite(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        with running("light_ai"):
            self.assertFalse(store.on(ID))
            entry = store.entry(ID)
            self.assertEqual((entry["state"], entry["requires_unmet"]), ("missing_prerequisite", ["screen_reading"]))
        with running("harness_bridge", "screen_reading"):
            self.assertTrue(store.on(ID))
            self.assertEqual(store.entry(ID)["state"], "usable")
            store.set(ID, on=False)
            self.assertFalse(store.on(ID))
            self.assertEqual(store.entry(ID)["state"], "off")


class RoutesTest(Scratch):
    def setUp(self):
        super().setUp()
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 48810
        self.server.usage = NS(today=lambda: dict(TODAY), limits=lambda: LIMITS)
        self.server.user_plugins = self.store()
        self.said = []
        self.server.say = lambda text, **options: self.said.append((text, options)) or (202, {"line_id": "l1"})

    def install(self, manifest=EXAMPLE):
        status, body = request(self.server, "POST", "/plugins/install", {"path": str(package(self.tmp / "src", manifest))})
        self.assertEqual(status, 200, body)
        status, body = request(self.server, "POST", f"/plugins/install/{body['token']}", {"confirm": True})
        self.assertEqual(status, 200, body)
        return body["plugin"]

    def test_put_changes_only_user_plug_ins(self):
        self.install()
        self.assertEqual(request(self.server, "PUT", "/plugins/light_ai", {"on": False}), (404, {"error": "unknown_plugin"}))
        status, body = request(self.server, "PUT", f"/plugins/{ID}", {"on": False, "settings": {"target": "en"}})
        self.assertEqual((status, body["on"], body["settings"][0]["value"]), (200, False, "en"))
        self.assertEqual(request(self.server, "PUT", f"/plugins/{ID}", {"settings": {"target": "fr"}}),
                         (400, {"error": "plugin_invalid_setting", "detail": "target"}))
        self.assertEqual(request(self.server, "PUT", f"/plugins/{ID}", {"on": "no"}),
                         (400, {"error": "invalid_payload", "path": "on"}))

    def test_each_refused_package_answers_its_own_code_of_the_error_table(self):
        def link(folder):
            package(folder)
            (self.tmp / "elsewhere").mkdir(exist_ok=True)
            if sys.platform == "win32":  # a symlink needs a privilege there; a junction does not
                import _winapi
                _winapi.CreateJunction(str(self.tmp / "elsewhere"), str(folder / "linked"))
            else:
                (folder / "linked").symlink_to(self.tmp / "elsewhere", target_is_directory=True)
            return folder

        def zipped(path, size):
            with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("plugin.json", json.dumps(EXAMPLE))
                archive.writestr("big.bin", bytes(size))
            return path
        packages = {  # code: (make the package at a path, its name, the detail)
            "plugin_not_archive": (lambda p: (p.write_bytes(b"not a zip"), p)[1], "bad.zip", None),
            "plugin_unsupported_kind": (lambda p: (p.write_bytes(b"x"), p)[1], "notes.txt", None),
            "plugin_too_large": (lambda p: zipped(p, MAX_BYTES + 1), "big.acplugin", None),
            "plugin_too_many_files": (lambda p: package(p, files={f"f{n}": b"" for n in range(MAX_FILES)}), "many", None),
            "plugin_has_link": (link, "linked", None),
            "plugin_manifest_missing": (lambda p: (package(p) / "plugin.json").unlink() or p, "bare", None),
            "plugin_invalid_id": (lambda p: package(p, changed(id="Not An Id")), "id", None),
            "plugin_invalid_manifest": (lambda p: package(p, changed(actions=[])), "actions", "actions"),
        }
        table = {e["code"] for e in json.loads(
            (Path(__file__).resolve().parents[3] / "protocol" / "errors" / "errors.json").read_text(encoding="utf-8"))["errors"]}
        for code, (make, name, detail) in packages.items():
            with self.subTest(code=code):
                status, body = request(self.server, "POST", "/plugins/install", {"path": str(make(self.tmp / name))})
                self.assertEqual((status, body), (400, {"error": code, **({"detail": detail} if detail else {})}))
                self.assertRegex(code, r"^[a-z0-9_]+$")
                self.assertIn(code, table)
        self.assertIn("plugin_invalid_setting", table)  # test_put_changes_only_user_plug_ins checks the route
        self.assertEqual(self.install()["id"], ID)  # a whole package still installs

    def test_confirm_and_delete_while_the_state_file_cannot_be_opened_answer_why(self):
        self.install()
        root = self.tmp / "state" / "plugins"
        (root / "state.json").write_bytes(b"{")
        self.server.user_plugins = self.store()
        status, body = request(self.server, "POST", "/plugins/install",
                               {"path": str(package(self.tmp / "other", changed(id="bob.other")))})
        self.assertEqual(status, 200, body)
        with patch("plugins.store.read_json", side_effect=PermissionError(13, "in use")):
            for method, path, payload in (("POST", f"/plugins/install/{body['token']}", {"confirm": True}),
                                          ("DELETE", f"/plugins/{ID}", None)):
                with self.subTest(method=method):
                    self.assertEqual(request(self.server, method, path, payload), (400, {"error": "state_unreadable"}))
        self.assertEqual((root / "state.json").read_bytes(), b"{")
        self.assertEqual(sorted(p.name for p in root.iterdir()), [".staging", ID, "state.json"])
        # The import waits for the file: confirmed once it can be opened, the damaged one is kept aside.
        status, confirmed = request(self.server, "POST", f"/plugins/install/{body['token']}", {"confirm": True})
        self.assertEqual((status, confirmed["plugin"]["on"]), (200, True))
        self.assertEqual((root / "state.json.unreadable").read_bytes(), b"{")

    def test_an_action_of_a_plug_in_that_is_off(self):
        self.install()
        with running("light_ai"), patch.object(self.server.errors, "record") as record:
            self.assertEqual(request(self.server, "POST", f"/plugins/{ID}/actions/translate", {}),
                             (409, {"error": "plugin_off", "plugin": ID}))
        self.assertEqual(self.said, [])
        record.assert_not_called()  # a switch the user turned off, not an agentd error

    def test_a_setting_value_is_not_expanded_again(self):
        action = {"id": "ask", "title": "Ask", "inputs": [], "prompt": "{target} {other} {unknown}"}
        settings = [{**EXAMPLE["settings"][0], "options": [{"value": "{other}", "label": "x"}], "default": "{other}"},
                    {**EXAMPLE["settings"][0], "key": "other", "options": [{"value": "B", "label": "B"}], "default": "B"}]
        self.install(changed(actions=[action], settings=settings))
        with running("light_ai"):
            request(self.server, "POST", f"/plugins/{ID}/actions/ask", {})
        self.assertEqual(self.said[0][0], "{other} B {unknown}")

    def test_an_action_runs_as_one_turn_without_memory(self):
        self.install()
        request(self.server, "PUT", f"/plugins/{ID}", {"settings": {"target": "en"}})
        window = {"window_id": 5, "pid": 7, "app": "TextEdit", "bundle_id": "com.apple.TextEdit", "title": "notes.txt"}
        with running("light_ai", "screen_reading"):
            self.assertEqual(request(self.server, "POST", f"/plugins/{ID}/actions/translate", {}),
                             (400, {"error": "input_missing", "input": "screenshot"}))
            self.assertEqual(self.said, [])
            self.assertEqual(request(self.server, "POST", f"/plugins/{ID}/actions/translate", {"look_window": window}),
                             (202, {"line_id": "l1"}))
        self.assertEqual(self.said, [("把截图里的字翻成en，用一两句话告诉我。", {
            "source": "text", "remember": False, "look": True, "look_window": window, "quote": None,
            "surface": f"plugin:{ID}.translate", "plugin": f"{ID}.translate"})])


class ModeTest(unittest.TestCase):
    def test_a_plug_in_turn_is_offered_no_tool(self):
        trace = {"plugin": f"{ID}.translate", "remember": False}
        self.assertEqual(turn_mode(trace, "text", True, False), "plugin")
        self.assertEqual(REGISTRY.offer("plugin", [{"name": name} for name in BUILTIN]).definitions, [])


if __name__ == "__main__":
    unittest.main()
