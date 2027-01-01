"""avatar_outfits_list and avatar_outfit: she changes her own worn appearance or mod switches through Companion,
which answers each `/feed` `looks` event with POST /shell/receipts."""
import threading
from unittest.mock import patch

import support
from brain.characters import Repository
from character_library import Library
import test_character_agent_integration as integration
from mod_settings_fixture import TABLE, modded


class AvatarOutfitToolTest(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        source, library = self.root / "source", self.root / "library"
        modded(source, TABLE)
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
        support.until(self, self.looks)
        def joined():
            thread.join(5)
            self.assertFalse(thread.is_alive())
            return result["value"]
        return self.looks()[-1], joined

    def test_a_valid_call_publishes_one_looks_event_and_returns_its_receipt(self):
        event, joined = self.change({"appearance": "mod_a",
                                     "mods": {"appearance": "mod_a", "values": {"coat": 1}}})
        self.assertRegex(event["request_id"], r"^[0-9a-f]{16}$")
        self.assertEqual(event, {"seq": event["seq"], "request_id": event["request_id"], "character": "fixture",
                                 "appearance": "mod_a",
                                 "mod_settings": {"appearance": "mod_a", "values": {"coat": 1}, "switches": {"coat": [0, 1], "color": [0, 1, 2]}}})
        receipt = {"request_id": event["request_id"], "ok": True, "result": {"appearance": "mod_a", "values": {"coat": 1, "color": 0}}}
        self.assertEqual(self.request("POST", "/shell/receipts", receipt), (200, {"applied": True}))
        self.assertEqual(joined(), {"ok": True, "appearance": "mod_a", "values": {"coat": 1, "color": 0}})
        self.assertEqual(self.looks(), [])
        self.assertEqual(self.request("POST", "/shell/receipts", receipt), (200, {"applied": False}))

    def test_the_list_says_what_the_shell_shows_her_in_now(self):
        result = {}
        thread = threading.Thread(target=lambda: result.update(self.native("avatar_outfits_list", {})), daemon=True)
        thread.start()
        support.until(self, self.looks)
        [event] = self.looks()
        self.assertEqual(event, {"seq": event["seq"], "request_id": event["request_id"], "character": "fixture"})
        # The shell still holds a switch and a value this package no longer has.
        held = {"appearance": "mod_a", "values": {"coat": 1, "color": 7, "hood": 1}}
        self.request("POST", "/shell/receipts", {"request_id": event["request_id"], "ok": True, "result": held})
        thread.join(5)
        self.assertEqual(result["current"], {"appearance": "mod_a", "values": {"coat": 1}})
        with patch("character.looks.WAIT_S", 0.1):
            self.assertIsNone(self.native("avatar_outfits_list", {})["current"])

    def test_a_call_that_changes_nothing_is_refused_and_not_sent(self):
        self.assertEqual(self.native("avatar_outfit", {}), {"error": {"code": "invalid_arguments"}})
        self.assertEqual(self.looks(), [])
