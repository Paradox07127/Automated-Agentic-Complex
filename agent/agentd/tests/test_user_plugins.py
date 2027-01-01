"""User plug-ins: plugin.json checks, the store under <state>/plugins, the /plugins routes and a plug-in turn's tool mode."""
import copy
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from character_agent.integration import turn_mode
from daemon.agentd_server import AgentdServer
from daemon.line import Message
from plugins.manifest import MAX_BYTES, PluginError, load, text
from plugins.store import UserPlugins
from support import fetch
from test_plugin_state import running
from tool_gateway.registry import BUILTIN, Offer

ID = "alice.screenshot-translate"
EXAMPLE = {
    "id": ID,
    "name": {"zh-Hans": "截图翻译", "en": "Screenshot translate"},
    "description": {"zh-Hans": "把你按下时那一屏里的字翻成你选的语言", "en": "Translates the text on screen"},
    "author": "alice",
    "version": "1.0.0",
    "icon": "icon.svg",
    "requires": ["harness_bridge", "light_ai|harness_bridge"],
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

    def test_an_icon_outside_the_package(self):
        with self.assertRaisesRegex(PluginError, "^invalid_manifest: icon$"):
            load(package(self.tmp / "p", changed(icon="../icon.svg")))

    @unittest.skipIf(sys.platform == "win32", "no folder can have a drive's name there")
    def test_an_icon_on_another_drive(self):
        folder = package(self.tmp / "p", changed(icon="C:/icon.svg"))
        (folder / "C:").mkdir()
        (folder / "C:" / "icon.svg").write_bytes(ICON)
        with self.assertRaisesRegex(PluginError, "^invalid_manifest: icon$"):
            load(folder)

    def test_a_slider_without_an_end_is_left_out(self):
        slider = {"key": "size", "kind": "slider", "title": "Size", "min": 0, "max": float("inf"), "step": 1, "default": 1}
        self.assertEqual(load(package(self.tmp / "p", changed(settings=[*EXAMPLE["settings"], slider]))).skipped,
                         [{"name": "Size", "reason": "settings.range"}])

    def test_a_text_without_the_language_asked_for_is_the_one_the_page_shows(self):
        self.assertEqual(text({"ja": "翻訳", "en": "Translate"}, "ko"), "Translate")

    def test_what_only_a_newer_app_can_use_is_left_out_and_the_rest_of_the_plug_in_works(self):
        settings = [*EXAMPLE["settings"], {"key": "tone", "kind": "dial", "title": "Tone", "default": 1}]
        newer = {"id": "listen", "title": "Listen", "inputs": ["microphone", "screenshot"], "prompt": "Listen."}
        leaning = {"id": "sing", "title": {"en": "Sing"}, "prompt": "Sing it in {tone}."}
        again = {"id": "translate", "title": "Again", "inputs": ["selection"], "prompt": "Again."}
        for actions in ([*EXAMPLE["actions"], newer, leaning, again], [newer, *EXAMPLE["actions"], leaning, again]):
            made = load(package(self.tmp / "p", changed(settings=settings, actions=actions)))
            self.assertEqual(([a["title"] for a in made.actions], [s["key"] for s in made.settings]),
                             ([{"zh-Hans": "翻译截图"}], ["target"]))
            self.assertEqual([row["name"] for row in made.skipped], ["Tone", "Listen", {"en": "Sing"}])
            self.assertEqual(made.outbound, ["kernel", "shot"])
        with self.assertRaisesRegex(PluginError, "^invalid_manifest: actions.inputs$"):
            load(package(self.tmp / "p", changed(actions=[newer])))


class StoreTest(Scratch):

    def test_an_import_may_not_take_the_id_of_one_made_in_the_app(self):
        with self.assertRaisesRegex(PluginError, "^invalid_manifest: id$"):
            self.store().stage(package(self.tmp / "v1", changed(id="mine.0123abcd")))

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

    def test_no_import_restart_or_change_of_another_setting_undoes_what_the_user_set(self):
        rows = [{**EXAMPLE["settings"][0], "key": key} for key in ("target", "second")]
        store, source = self.store(), package(self.tmp / "src", changed(settings=rows))
        store.confirm(store.stage(source)["token"])
        staged = store.stage(source)["token"]
        store.set(ID, settings={"target": "en"})  # while the import waits for the user's yes
        store.confirm(staged)
        store.set(ID, settings={"second": "en"})
        manifest = self.tmp / "state" / "plugins" / ID / "plugin.json"
        whole = manifest.read_bytes()
        manifest.write_text("{", encoding="utf-8")
        self.store().set(ID, on=False)  # a start at which it does not load
        manifest.write_bytes(whole)
        store = self.store()
        self.assertEqual((store.values(ID), store.entry(ID)["on"]), ({"target": "en", "second": "en"}, False))

    def test_remove_deletes_files_and_state(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        self.assertTrue(store.remove(ID))
        root = self.tmp / "state" / "plugins"
        self.assertFalse((root / ID).exists())
        self.assertEqual(json.loads((root / "state.json").read_text(encoding="utf-8")), {})

    def test_a_linked_package_folder_is_removed_as_a_link(self):
        root = self.tmp / "state" / "plugins"
        root.mkdir(parents=True)
        elsewhere = package(self.tmp / "elsewhere" / ID)
        support.link_dir(root / ID, elsewhere)
        store = self.store()
        self.assertTrue(store.remove(ID))
        self.assertFalse(os.path.lexists(root / ID))
        self.assertTrue((elsewhere / "plugin.json").is_file())  # only the link goes
        self.assertEqual((store.installed(ID), store.entries(), json.loads((root / "state.json").read_text(encoding="utf-8"))),
                         (None, [], {}))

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

    def test_an_import_that_cannot_be_saved_leaves_what_was_installed(self):
        root, full = self.tmp / "state" / "plugins", patch("plugins.store.atomic_write_json", side_effect=OSError(28, "full"))
        store = self.store()
        token = store.stage(package(self.tmp / "v1"))["token"]
        with full, self.assertRaises(OSError):
            store.confirm(token)
        self.assertEqual((store.entries(), self.store().entries()), ([], []))
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "v1"))["token"])
        store.set(ID, on=False, settings={"target": "en"})
        token = store.stage(package(self.tmp / "v2", changed(version="1.1.0")))["token"]
        with full, self.assertRaises(OSError):
            store.confirm(token)
        for each in (store, self.store()):
            entry = each.entry(ID)
            self.assertEqual((entry["version"], entry["on"], entry["settings"][0]["value"]), ("1.0.0", False, "en"))
        self.assertEqual(sorted(p.name for p in root.iterdir()), [".staging", ID, "state.json"])

    def test_a_removed_plug_in_does_not_come_back_as_its_old_version(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "v1"))["token"])
        package(self.tmp / "state" / "plugins" / f".{ID}-replaced")  # an old version that was in use when it was replaced
        store.remove(ID)
        self.assertEqual(self.store().entries(), [])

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
        package(root / ID)
        package(root / "bob.other", changed(id="bob.other"))
        (root / "state.json").write_bytes(b'{"alice')
        self.store().set("bob.other", on=True)
        self.assertEqual((root / "state.json.unreadable").read_bytes(), b'{"alice')
        self.assertEqual([(e["id"], e["on"], e["reason"]) for e in self.store().entries()],
                         [(ID, False, None), ("bob.other", True, None)])

    def test_a_broken_plug_in_is_listed_and_the_others_load(self):
        root = self.tmp / "state" / "plugins"
        package(root / ID)
        (root / "bob.broken").mkdir(parents=True)
        (root / "bob.broken" / "plugin.json").write_text("{", encoding="utf-8")
        package(root / "carol.other", changed(id="carol.mismatch"))
        package(root / "dave.locked", changed(id="dave.locked"))
        (root / ".staging" / "leftover").mkdir(parents=True)
        read = Path.read_bytes

        def locked(path):
            if path.parent.name == "dave.locked":
                raise PermissionError(13, "in use")
            return read(path)
        with patch.object(Path, "read_bytes", locked):
            store = self.store()
        found = {e["id"]: e for e in store.entries()}
        self.assertEqual(found["dave.locked"]["state"], "broken")
        self.assertEqual(found["bob.broken"]["state"], "broken")
        self.assertEqual(found["bob.broken"]["reason"], "invalid_manifest: plugin.json")
        self.assertEqual((found["carol.other"]["state"], found["carol.other"]["reason"]), ("broken", "invalid_manifest: id"))
        self.assertEqual(found[ID]["reason"], None)
        self.assertNotEqual(found[ID]["state"], "broken")
        self.assertFalse(store.on("bob.broken"))
        self.assertEqual(list((root / ".staging").iterdir()), [])

    def test_on_needs_the_switch_and_every_prerequisite(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        with running("light_ai"):
            self.assertFalse(store.on(ID))
        with running("light_ai", "screen_reading"):
            self.assertTrue(store.on(ID))
            store.set(ID, on=False)
            self.assertFalse(store.on(ID))


class RoutesTest(Scratch):
    def setUp(self):
        super().setUp()
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 48810
        self.server.user_plugins = self.store()
        self.said = []
        self.server.say = lambda said: self.said.append(said) or (202, {"line_id": "l1"})

    def install(self, manifest=EXAMPLE):
        status, body = fetch(self.server, "POST", "/plugins/install", {"path": str(package(self.tmp / "src", manifest))})
        self.assertEqual(status, 200, body)
        status, body = fetch(self.server, "POST", f"/plugins/install/{body['token']}", {"confirm": True})
        self.assertEqual(status, 200, body)
        return body["plugin"]

    def test_a_package_that_is_no_archive_too_large_or_links_outside_is_refused(self):
        (self.tmp / "bad.zip").write_bytes(b"not a zip")
        with zipfile.ZipFile(self.tmp / "big.acplugin", "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("plugin.json", json.dumps(EXAMPLE))
            archive.writestr("big.bin", bytes(MAX_BYTES + 1))
        with zipfile.ZipFile(self.tmp / "empty.zip", "w") as archive:
            archive.writestr("__MACOSX/plugin.json", b"{}")
        (self.tmp / "elsewhere").mkdir()
        support.link_dir(package(self.tmp / "linked") / "outside", self.tmp / "elsewhere")
        for name, code in (("bad.zip", "plugin_not_archive"), ("empty.zip", "plugin_manifest_missing"), ("big.acplugin", "plugin_too_large"), ("linked", "plugin_has_link")):
            with self.subTest(code=code):
                self.assertEqual(fetch(self.server, "POST", "/plugins/install", {"path": str(self.tmp / name)}), (400, {"error": code}))

    def test_an_action_of_a_plug_in_that_is_off(self):
        self.install()
        with running("light_ai"):
            self.assertEqual(fetch(self.server, "POST", f"/plugins/{ID}/actions/translate", {}),
                             (409, {"error": "plugin_off", "plugin": ID}))
        self.assertEqual(self.said, [])

    def test_an_action_runs_as_one_turn_without_memory(self):
        self.install()
        fetch(self.server, "PUT", f"/plugins/{ID}", {"settings": {"target": "en"}})
        window = {"window_id": 5, "pid": 7, "app": "TextEdit", "bundle_id": "com.apple.TextEdit", "title": "notes.txt"}
        with running("light_ai", "screen_reading"):
            self.assertEqual(fetch(self.server, "POST", f"/plugins/{ID}/actions/translate", {}),
                             (400, {"error": "input_missing", "input": "screenshot"}))
            self.assertEqual(self.said, [])
            self.assertEqual(fetch(self.server, "POST", f"/plugins/{ID}/actions/translate", {"look_window": window}),
                             (202, {"line_id": "l1"}))
        self.assertEqual(self.said, [Message("把截图里的字翻成en，用一两句话告诉我。", remember=False, look=True, look_window=window,
                                            surface=f"plugin:{ID}.translate", plugin=f"{ID}.translate")])

    def test_a_plug_in_made_in_the_app_runs_with_what_it_reads_and_stays_after_a_restart(self):
        window = {"window_id": 5, "pid": 7, "app": "TextEdit", "bundle_id": "com.apple.TextEdit", "title": "notes.txt"}
        quote = {"text": "这个需求今天必须给我。", "app": "备忘录"}
        for reads, sent in (("none", {}), ("selection", {"quote": quote}), ("screenshot", {"look_window": window})):
            with self.subTest(reads=reads), running("light_ai", "screen_reading"):
                status, made = fetch(self.server, "POST", "/plugins", {"name": "问一句", "prompt": "用{一}句话说", "reads": reads})
                self.assertEqual((status, made["name"], made["prompt"], made["on"]), (200, "问一句", "用{一}句话说", True), made)
                self.server.user_plugins = self.store()
                self.assertEqual(self.server.user_plugins.entry(made["id"]), made)
                path = f"/plugins/{made['id']}/actions/{made['actions'][0]['id']}"
                if sent:
                    self.assertEqual(fetch(self.server, "POST", path, {}), (400, {"error": "input_missing", "input": reads}))
                self.said.clear()
                self.assertEqual(fetch(self.server, "POST", path, sent)[0], 202)
                said, = self.said
                self.assertEqual((said.text, said.remember, said.look, said.look_window, said.quote),
                                 ("用{一}句话说", False, reads == "screenshot", sent.get("look_window"), sent.get("quote")))

    def test_editing_one_made_in_the_app_keeps_it_off_and_touches_no_imported_one(self):
        self.install()
        body = {"name": "改写", "prompt": "改得客气些", "reads": "selection"}
        made = fetch(self.server, "POST", "/plugins", body)[1]
        fetch(self.server, "PUT", f"/plugins/{made['id']}", {"on": False})
        status, edited = fetch(self.server, "POST", "/plugins", {"plugin_id": made["id"], "name": "解释", "prompt": "解释一下", "reads": "none"})
        self.assertEqual((status, edited["id"], edited["name"], edited["prompt"], edited["actions"][0]["inputs"], edited["on"]),
                         (200, made["id"], "解释", "解释一下", [], False))
        self.assertEqual(self.store().entry(made["id"]), edited)
        for plugin_id in (ID, "mine.00000000"):
            self.assertEqual(fetch(self.server, "POST", "/plugins", {**body, "plugin_id": plugin_id}), (404, {"error": "unknown_plugin"}))
        self.assertEqual(self.server.user_plugins.entry(ID)["name"], EXAMPLE["name"])
        self.assertEqual(fetch(self.server, "DELETE", f"/plugins/{made['id']}")[0], 200)
        self.assertEqual([entry["id"] for entry in self.store().entries()], [ID])


class ModeTest(unittest.TestCase):
    def test_a_plug_in_turn_is_offered_no_tool(self):
        trace = {"plugin": f"{ID}.translate", "remember": False}
        self.assertEqual(turn_mode(trace, "text", True, False), "plugin")
        every = SimpleNamespace(tool_definitions=lambda: [{"name": name} for name in BUILTIN])
        self.assertEqual(Offer("plugin", [every]).definitions, [])
