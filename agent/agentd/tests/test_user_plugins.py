"""User plug-ins: plugin.json checks, the store under <state>/plugins, the /plugins routes and a plug-in turn's tool mode."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from character_agent.integration import turn_mode
from daemon.agentd_server import AgentdServer
from infra.plugins_generated import PLUGINS
from plugins.manifest import PluginError, load
from plugins.store import UserPlugins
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

    def test_the_example_loads_with_what_agentd_derives(self):
        found = load(package(self.tmp / "p"))
        self.assertEqual((found.id, found.version, found.author, found.icon), (ID, "1.0.0", "alice", "icon.svg"))
        self.assertEqual(found.requires, ["light_ai|harness_bridge", "screen_reading"])
        self.assertEqual((found.outbound, found.cost, found.permissions), (["kernel", "shot"], "model", ["screenRecording"]))

    def test_a_selection_action_reads_window_text_without_screen_recording(self):
        action = {"id": "explain", "title": "Explain", "inputs": ["selection", "typed"], "prompt": "Explain this."}
        found = load(package(self.tmp / "p", changed(actions=[action], requires=["voice"], icon=None)))
        self.assertEqual(found.requires, ["voice", "light_ai|harness_bridge", "screen_reading"])
        self.assertEqual((found.outbound, found.permissions, found.icon), (["kernel", "wintext"], [], None))

    def test_a_typed_only_action_needs_only_the_chat_kernel(self):
        action = {"id": "ask", "title": "Ask", "inputs": ["typed"], "prompt": "Answer:"}
        found = load(package(self.tmp / "p", changed(actions=[action])))
        self.assertEqual((found.requires, found.outbound, found.permissions), (["light_ai|harness_bridge"], ["kernel"], []))

    def test_unknown_fields_are_ignored(self):
        self.assertEqual(load(package(self.tmp / "p", changed(homepage="https://example.com"))).id, ID)

    def test_a_bad_id(self):
        self.refused("invalid_manifest: id", changed(id="Alice.Translate"))

    def test_a_built_in_looking_id_without_a_dot(self):
        self.refused("invalid_manifest: id", changed(id="screen_reading"))

    def test_an_unknown_input(self):
        action = {**EXAMPLE["actions"][0], "inputs": ["camera"]}
        self.refused("invalid_manifest: actions.inputs", changed(actions=[action]))

    def test_a_bad_setting_default(self):
        row = {**EXAMPLE["settings"][0], "default": "fr"}
        self.refused("invalid_manifest: settings.default", changed(settings=[row]))
        slider = {"key": "speed", "kind": "slider", "title": "Speed", "min": 0, "max": 1, "step": 0.1, "default": 2}
        self.refused("invalid_manifest: settings.default", changed(settings=[slider]))

    def test_an_unknown_requirement(self):
        self.refused("invalid_manifest: requires", changed(requires=["light_ai|nope"]))

    def test_a_long_prompt(self):
        action = {**EXAMPLE["actions"][0], "prompt": {"en": "x" * 4001}}
        self.refused("invalid_manifest: actions.prompt", changed(actions=[action]))

    def test_too_many_files(self):
        self.refused("invalid_package: files", files={f"f{n}.txt": b"x" for n in range(63)})

    def test_an_icon_too_big(self):
        self.refused("invalid_manifest: icon", files={"big.png": b"\0" * (256 * 1024 + 1)}, manifest=changed(icon="big.png"))

    def test_an_icon_outside_the_package(self):
        self.refused("invalid_manifest: icon", changed(icon="../icon.svg"))

    def test_no_plugin_json(self):
        folder = self.tmp / "empty"
        folder.mkdir()
        with self.assertRaises(PluginError) as caught:
            load(folder)
        self.assertEqual(str(caught.exception), "invalid_manifest: plugin.json")


class StoreTest(Scratch):
    def test_staging_a_folder_previews_its_table_entry(self):
        store = self.store()
        staged = store.stage(package(self.tmp / "src"))
        preview = staged["preview"]
        self.assertIsInstance(staged["token"], str)
        self.assertEqual((preview["id"], preview["kind"], preview["section"], preview["source"], preview["replaces"]),
                         (ID, "user", "custom", "file", None))
        self.assertEqual(preview["requires"], ["light_ai|harness_bridge", "screen_reading"])
        self.assertTrue(preview["icon"].startswith("data:image/svg+xml;base64,"))
        self.assertEqual(preview["settings"][0]["value"], "zh-Hans")
        self.assertEqual(preview["actions"], [{"id": "translate", "title": {"zh-Hans": "翻译截图"}, "inputs": ["screenshot"]}])
        self.assertEqual(store.entries(), [])

    def test_staging_a_zip_previews_the_same(self):
        store = self.store()
        folder = package(self.tmp / "src")
        expected = store.stage(folder)["preview"]
        for name, prefix in (("flat.acplugin", ""), ("nested.zip", "translate/")):
            with self.subTest(name=name):
                with zipfile.ZipFile(self.tmp / name, "w") as archive:
                    for path in folder.iterdir():
                        archive.write(path, prefix + path.name)
                    archive.writestr("__MACOSX/._plugin.json", b"junk")
                self.assertEqual(store.stage(self.tmp / name)["preview"], expected)

    def test_a_zip_with_too_many_files(self):
        with zipfile.ZipFile(self.tmp / "big.acplugin", "w") as archive:
            for n in range(65):
                archive.writestr(f"f{n}.txt", b"x")
        with self.assertRaises(PluginError) as caught:
            self.store().stage(self.tmp / "big.acplugin")
        self.assertEqual(str(caught.exception), "invalid_package: files")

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

    def test_garbage_state_reads_as_defaults(self):
        root = self.tmp / "state" / "plugins"
        package(root / ID)
        for garbage in ({ID: {"on": "yes", "settings": {"target": 5, "bogus": 1}, "installed_at": 3}}, {ID: []}, [1],
                        "not json"):
            with self.subTest(garbage=garbage):
                text = garbage if isinstance(garbage, str) else json.dumps(garbage)
                (root / "state.json").write_text(text, encoding="utf-8")
                entry = self.store().entry(ID)
                self.assertEqual((entry["on"], entry["settings"][0]["value"]), (True, "zh-Hans"))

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

    def test_set_checks_values_against_the_row_kind(self):
        store = self.store()
        store.confirm(store.stage(package(self.tmp / "src"))["token"])
        for settings, code in (({"target": "fr"}, "invalid_setting: target"), ({"other": 1}, "invalid_setting: other")):
            with self.subTest(settings=settings):
                with self.assertRaises(PluginError) as caught:
                    store.set(ID, settings=settings)
                self.assertEqual(str(caught.exception), code)
        with self.assertRaises(KeyError):
            store.set("bob.missing", on=True)
        self.assertEqual(store.set(ID, settings={"target": "en"})["settings"][0]["value"], "en")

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

    def test_the_table_lists_built_ins_then_user_plug_ins(self):
        self.install()
        with running("light_ai", "screen_reading"):
            status, body = request(self.server, "GET", "/plugins")
        self.assertEqual(status, 200, body)
        rows = body["plugins"]
        self.assertEqual([row["id"] for row in rows], [entry["id"] for entry in PLUGINS] + [ID])
        light = rows[0]
        self.assertEqual((light["kind"], light["icon"], light["section"], light["on"], light["state"]),
                         ("builtin", "g-chat", "chat", True, "missing_account"))
        user = rows[-1]
        self.assertEqual((user["kind"], user["section"], user["state"], user["on"]), ("user", "custom", "usable", True))
        self.assertTrue(user["icon"].startswith("data:image/svg+xml;base64,"))
        self.assertEqual(set(body), {"plugins", "usage", "at"})

    def test_the_install_preview_matches_its_fixture(self):
        from test_c6_fixtures import FIXTURES, mismatches
        status, body = request(self.server, "POST", "/plugins/install", {"path": str(package(self.tmp / "src"))})
        self.assertEqual(status, 200, body)
        loose = json.loads((FIXTURES / "loose-fields.json").read_text(encoding="utf-8"))
        name = "plugins-install.json"
        self.assertEqual(mismatches(json.loads((FIXTURES / name).read_text(encoding="utf-8")), body,
                                    loose["nullable"][name], loose["free_keys"][name]), [])

    def test_install_errors(self):
        self.assertEqual(request(self.server, "POST", "/plugins/install", {"path": str(self.tmp / "nowhere")}),
                         (404, {"error": "not_found"}))
        self.assertEqual(request(self.server, "POST", "/plugins/install",
                                 {"path": str(package(self.tmp / "bad", changed(id="bad")))}),
                         (400, {"error": "invalid_manifest: id"}))
        self.assertEqual(request(self.server, "POST", "/plugins/install", {"path": "relative/dir"}),
                         (400, {"error": "invalid_payload"}))
        self.assertEqual(request(self.server, "POST", "/plugins/install/" + "0" * 32, {"confirm": True}),
                         (404, {"error": "unknown_token"}))

    def test_cancel_an_install(self):
        status, body = request(self.server, "POST", "/plugins/install", {"path": str(package(self.tmp / "src"))})
        self.assertEqual(request(self.server, "POST", f"/plugins/install/{body['token']}", {"confirm": False}),
                         (200, {"cancelled": True}))
        self.assertEqual(self.server.user_plugins.entries(), [])

    def test_put_changes_only_user_plug_ins(self):
        self.install()
        self.assertEqual(request(self.server, "PUT", "/plugins/light_ai", {"on": False}), (404, {"error": "unknown_plugin"}))
        status, body = request(self.server, "PUT", f"/plugins/{ID}", {"on": False, "settings": {"target": "en"}})
        self.assertEqual((status, body["on"], body["settings"][0]["value"]), (200, False, "en"))
        self.assertEqual(request(self.server, "PUT", f"/plugins/{ID}", {"settings": {"target": "fr"}}),
                         (400, {"error": "invalid_setting: target"}))
        self.assertEqual(request(self.server, "PUT", f"/plugins/{ID}", {"on": "no"}), (400, {"error": "invalid_payload"}))

    def test_delete(self):
        self.install()
        self.assertEqual(request(self.server, "DELETE", f"/plugins/{ID}"), (200, {"removed": ID}))
        self.assertEqual(request(self.server, "DELETE", f"/plugins/{ID}"), (404, {"error": "unknown_plugin"}))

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

    def test_an_action_missing_its_input(self):
        action = {"id": "explain", "title": "Explain", "inputs": ["selection", "typed"], "prompt": "Explain."}
        self.install(changed(actions=[action]))
        with running("light_ai", "screen_reading"):
            self.assertEqual(request(self.server, "POST", f"/plugins/{ID}/actions/explain", {"quote": {"text": "hi", "app": None}}),
                             (400, {"error": "input_missing", "input": "typed"}))
            self.assertEqual(request(self.server, "POST", f"/plugins/{ID}/actions/explain", {"typed": "why"}),
                             (400, {"error": "input_missing", "input": "selection"}))
            self.assertEqual(request(self.server, "POST", f"/plugins/{ID}/actions/nope", {}),
                             (404, {"error": "unknown_action"}))
        self.assertEqual(self.said, [])

    def test_an_action_runs_as_one_turn_without_memory(self):
        self.install()
        request(self.server, "PUT", f"/plugins/{ID}", {"settings": {"target": "en"}})
        with running("light_ai", "screen_reading"):
            self.assertEqual(request(self.server, "POST", f"/plugins/{ID}/actions/translate", {}), (202, {"line_id": "l1"}))
        self.assertEqual(self.said, [("把截图里的字翻成en，用一两句话告诉我。", {
            "source": "text", "remember": False, "look": True, "quote": None,
            "surface": f"plugin:{ID}.translate", "plugin": f"{ID}.translate"})])

    def test_typed_text_follows_the_prompt_in_the_reply_language(self):
        action = {"id": "ask", "title": "Ask", "inputs": ["typed"], "prompt": {"zh-Hans": "回答：", "en": "Answer:"}}
        self.install(changed(actions=[action]))
        with running("light_ai"), patch.object(AgentdServer, "reply_language_now", lambda server: "en"):
            request(self.server, "POST", f"/plugins/{ID}/actions/ask", {"typed": "why?"})
        self.assertEqual(self.said[0][0], "Answer:\n\nwhy?")
        self.assertEqual(self.said[0][1]["look"], False)


class ModeTest(unittest.TestCase):
    def test_a_plug_in_turn_is_offered_no_tool(self):
        trace = {"plugin": f"{ID}.translate", "remember": False}
        self.assertEqual(turn_mode(trace, "text", True, False), "plugin")
        self.assertEqual(REGISTRY.offer("plugin", [{"name": name} for name in BUILTIN]).definitions, [])

    def test_other_turns_keep_their_modes(self):
        self.assertEqual(turn_mode({}, "text", True, True), "actions")
        self.assertEqual(turn_mode({"remember": False}, "text", True, False), "read_only")
        self.assertEqual(turn_mode({}, "tap", True, False), "embodied_only")
        self.assertEqual(turn_mode({}, "tap", False, False), "read_only")


class BuiltInSectionTest(unittest.TestCase):
    def test_gen_plugins_names_an_unknown_section(self):
        spec = importlib.util.spec_from_file_location(
            "gen_plugins", Path(__file__).resolve().parents[3] / "protocol" / "tools" / "gen_plugins.py")
        gen = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gen)
        bad = copy.deepcopy(PLUGINS)
        bad[0]["section"] = "custom"
        self.assertEqual(gen.problems(PLUGINS), [])
        self.assertIn("light_ai: section: custom is not one of chat, tasks, create, external, screen", gen.problems(bad))


if __name__ == "__main__":
    unittest.main()
