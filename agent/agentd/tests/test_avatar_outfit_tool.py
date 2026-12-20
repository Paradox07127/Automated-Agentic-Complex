"""avatar_outfits_list and avatar_outfit: she changes her own worn appearance, layers or mod switches through Companion,
which answers each `/feed` `looks` event with POST /avatar/looks/receipts."""
import json
from pathlib import Path
import sys
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from brain.characters import Repository  # noqa: E402
from character_library import Library  # noqa: E402
from route_registry import REGISTRY, UI  # noqa: E402
import support  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402
from mod_settings_fixture import TABLE, modded  # noqa: E402

ROUTE_CLASSES = Path(__file__).resolve().parents[3] / "protocol" / "ui-bridge" / "routes.json"
LAYERS = [{"id": "cape", "name": "披风", "meshes": ["body"], "appearances": ["default", "mod_a"]}]


def with_layers(root, layers):
    """modded()'s source with a top-level layers[] in its presentation.json."""
    path = root / "presentation.json"
    pack = json.loads(path.read_text(encoding="utf-8"))
    path.write_bytes((json.dumps({**pack, "layers": layers}, ensure_ascii=False, sort_keys=True) + "\n").encode())


class AvatarOutfitToolTest(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        source, library = self.root / "source", self.root / "library"
        modded(source, TABLE)
        with_layers(source, LAYERS)
        Library(library).install(support.pack(source))
        self.addCleanup(setattr, self.server, "characters", self.server.characters)
        self.addCleanup(setattr, self.server, "character", self.server.character)
        self.server.characters, self.server.character = Repository(library / "current.json"), "fixture"

    def native(self, name, args):
        return self.controller._native(name, args, run_id="turn-outfit", is_current=lambda: True)

    def looks(self):
        return [item["data"] for item in self.server.feed.since(0) if item["event"] == "looks"]

    def change(self, args):
        """Runs avatar_outfit on a thread; returns (the looks event it published, a function that joins it)."""
        result = {}
        thread = threading.Thread(target=lambda: result.update(value=self.native("avatar_outfit", args)), daemon=True)
        thread.start()
        deadline = time.monotonic() + 5
        while not self.looks():
            if time.monotonic() > deadline: self.fail("no looks event")
            time.sleep(.01)
        def joined():
            thread.join(5)
            self.assertFalse(thread.is_alive())
            return result["value"]
        return self.looks()[-1], joined

    def test_a_valid_call_publishes_one_looks_event_and_returns_its_receipt(self):
        event, joined = self.change({"appearance": "mod_a", "layers": {"hide": ["cape"]},
                                     "mods": {"appearance": "mod_a", "values": {"coat": 1}}, "reason": "下雨了"})
        self.assertRegex(event["request_id"], r"^[0-9a-f]{16}$")
        self.assertEqual(event, {"seq": event["seq"], "request_id": event["request_id"], "character": "fixture",
                                 "appearance": "mod_a", "layers": {"hide": ["cape"], "show": []},
                                 "mod_settings": {"appearance": "mod_a", "values": {"coat": 1}}})
        receipt = {"request_id": event["request_id"], "ok": True, "appearance": "mod_a", "values": {"coat": 1, "color": 0}}
        self.assertEqual(self.request("POST", "/avatar/looks/receipts", receipt), (200, {"applied": True}))
        self.assertEqual(joined(), {"ok": True, "appearance": "mod_a", "values": {"coat": 1, "color": 0}})
        self.assertEqual(len(self.looks()), 1)
        self.assertEqual(self.native("avatar_outfits_list", {})["current"], {"appearance": "mod_a", "values": {"coat": 1, "color": 0}})
        self.assertEqual(self.request("POST", "/avatar/looks/receipts", receipt), (200, {"applied": False}))

    def test_a_receipt_after_a_character_switch_is_not_her_current_look(self):
        event, joined = self.change({"appearance": "armed", "reason": "要出门"})
        self.assertEqual(self.request("POST", "/avatar/looks/receipts", {"request_id": event["request_id"], "ok": False,
            "reason": "character_changed", "appearance": "mod_a", "values": {"coat": 1}}), (200, {"applied": True}))
        self.assertEqual(joined()["reason"], "character_changed")
        self.assertIsNone(self.native("avatar_outfits_list", {})["current"])

    def test_the_receipt_route_is_host_only(self):
        [route] = [r for r in REGISTRY if r.path == "/avatar/looks/receipts"]
        self.assertEqual((route.method, route.tokens, route.ui_class, route.surfaces), ("POST", UI, "host_only", ()))
        listed = [e for e in json.loads(ROUTE_CLASSES.read_text(encoding="utf-8")) if e["path"] == "/avatar/looks/receipts"]
        self.assertEqual(listed, [{"method": "POST", "path": "/avatar/looks/receipts", "class": "host_only", "surfaces": []}])
        self.assertEqual(self.request("POST", "/avatar/looks/receipts", {}, token="wrong")[0], 401)


if __name__ == "__main__":
    unittest.main()
