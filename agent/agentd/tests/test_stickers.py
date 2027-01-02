"""User-uploaded per-character stickers, shared stickers, routes and library retention."""
import base64
import json
from pathlib import Path
import tempfile
import unittest

import support
from brain.characters import Repository
from character.stickers import Stickers
from character_library import Library, write_json
from infra.schema import load, problems
import test_server as helpers
from test_character_library import fixture

# Minimal valid WebP header (RIFF <size> WEBP VP8X...)
WEBP = b"RIFF\x1a\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"


def faults(schema, body):
    return list(problems(load(Path(__file__).resolve().parents[3] / "protocol/C6-agentd-api/schemas" / schema), body))


class StickersTest(helpers.FeedServerCase):
    request = helpers.SayTest.request

    def setUp(self):
        super().setUp()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.library = Library(root / "library")
        source = root / "aster"
        fixture(source, "aster")
        overlay_src = root / "aster-pkg"
        self.library.install(support.pack(source))
        overlay = self.library.overlay_dir("aster", "1.0.0")
        (overlay / "ui").mkdir(parents=True)
        (overlay / "ui/head.png").write_bytes(b"pkg-img")
        doc = json.loads((source / "character.json").read_text(encoding="utf-8"))
        doc["components"]["ui"]["stickers"] = {"file": "ui/stickers.json"}
        write_json(overlay / "character.json", doc)
        write_json(overlay / "ui/stickers.json", {"stickers": [
            {"name": "wave", "file": "ui/head.png", "means": "hello"},
            {"name": "shy", "file": "ui/head.png", "means": "blushing", "fan": True},
        ]})
        self.shared_dir = root / "shared"
        self.shared_dir.mkdir()
        (self.shared_dir / "tea.webp").write_bytes(WEBP)
        (self.shared_dir / "wave.webp").write_bytes(WEBP)
        write_json(self.shared_dir / "stickers.json", {"stickers": [
            {"name": "tea", "file": "tea.webp", "means": "shared tea break"},
            {"name": "wave", "file": "wave.webp", "means": "shared wave shadowed by package"},
            {"name": "escape", "file": "../outside.webp", "means": "must be ignored"},
        ]})
        self.server.characters = Repository(self.library.root / "current.json")
        self.server.bindings.repository = self.server.characters
        self.server.stickers = Stickers(lambda: self.server.characters, shared_dir=self.shared_dir)
        del overlay_src

    def test_upload_rename_list_and_delete_user_stickers_with_shared_and_priority(self):
        start_seq = self.server.feed.seq

        status, body = self.request("GET", "/characters/aster/stickers")
        self.assertEqual((status, faults("character-stickers.json", body)), (200, []))
        self.assertEqual([(s["name"], s["source"], s["fan"]) for s in body["stickers"]], [
            ("wave", "package", False),
            ("shy", "package", True),
            ("tea", "shared", False),
        ])

        b64 = base64.b64encode(WEBP).decode("ascii")
        status, created = self.request("POST", "/characters/aster/stickers", {"means": "happy dance", "image_base64": b64})
        self.assertEqual((status, faults("character-sticker-saved.json", created)), (201, []))
        sid = created["sticker"]["name"]
        self.assertEqual(created["sticker"], {"name": sid, "means": "happy dance", "source": "user", "fan": False})

        # Invalid payloads refused cleanly
        self.assertEqual(self.request("POST", "/characters/aster/stickers", {"means": "bad", "image_base64": base64.b64encode(b"notwebp").decode()})[0], 400)
        self.assertEqual(self.request("POST", "/characters/aster/stickers", {"means": "   ", "image_base64": b64})[0], 400)
        self.assertEqual(self.request("POST", "/characters/nobody/stickers", {"means": "hi", "image_base64": b64})[0], 404)

        # Prompt list keeps user & shared even when fan_stickers is False
        prompt_no_fan = self.server.stickers.prompt_list("aster", fan=False)
        self.assertEqual([s["name"] for s in prompt_no_fan], ["wave", sid, "tea"])

        # GET /characters exposes standalone spans for user and shared stickers
        status, chars = self.request("GET", "/characters")
        self.assertEqual((status, faults("characters.json", chars)), (200, []))
        aster = chars["characters"][0]
        for key in ("wave", "shy", sid, "tea"):
            self.assertIn(key, aster["stickers"])
        self.assertEqual(aster["fan_stickers"], ["shy"])
        user_span = aster["stickers"][sid]
        self.assertEqual(Path(user_span["file"]).read_bytes(), WEBP)

        # Rename
        status, renamed = self.request("PATCH", f"/characters/aster/stickers/{sid}", {"means": "excited jump"})
        self.assertEqual((status, faults("character-sticker-saved.json", renamed)), (200, []))
        self.assertEqual(renamed["sticker"]["means"], "excited jump")
        self.assertEqual(self.request("PATCH", "/characters/aster/stickers/u_deadbeef", {"means": "nope"})[0], 404)

        # Delete
        status, deleted = self.request("DELETE", f"/characters/aster/stickers/{sid}")
        self.assertEqual((status, faults("character-sticker-deleted.json", deleted)), (200, []))
        self.assertEqual(deleted, {"deleted": True})
        self.assertEqual(self.request("DELETE", f"/characters/aster/stickers/{sid}")[0], 404)
        self.assertNotIn(sid, [s["name"] for s in self.server.stickers.user_list("aster")])

        events = self.server.feed.since(start_seq)
        self.assertEqual(sum(1 for e in events if e["event"] == "character_stickers"), 2)

    def test_forget_removes_user_stickers_and_keep_preserves_them(self):
        added = self.server.stickers.add("aster", "keep me", WEBP)
        folder = self.library.imports_dir("aster") / "stickers"
        self.assertTrue((folder / f"{added['name']}.webp").is_file())
        self.library.remove("aster", forget=False)
        self.assertTrue((folder / f"{added['name']}.webp").is_file())
        self.library.install(support.pack(Path(self.tmp.name) / "aster"))
        self.library.remove("aster", forget=True)
        self.assertFalse(folder.exists())


if __name__ == "__main__":
    unittest.main()
