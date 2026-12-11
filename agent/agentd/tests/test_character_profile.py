"""GET /characters/<id>/profile answers the profile items and records of a package's game-data/profile.json."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from brain.characters import Repository
from character_library import Library
import support
from test_character_binding import BindingCase
from test_character_library import fixture, text_fixture
import test_server as helpers

FIELDS = [{"key": "gender", "label": "性别", "value": "女", "source": "table/a"},
          {"key": "birthday", "label": "生日", "value": "■■", "source": "table/b"},
          {"key": "race", "label": "种族", "value": None, "source": "table/c"}]
RECORDS = [{"id": "r1", "source": "table/d", "text": "第一段。"}, {"id": "r2", "source": "table/e", "text": "第二段。"}]


class ProfileRouteTest(BindingCase):
    def install(self, build, cid):
        source, library = self.state_dir / ("source-" + cid), self.state_dir / "library"
        build(source, cid)
        Library(library).install(support.pack(source))
        self.server.characters = Repository(library / "current.json")

    def test_the_fields_and_records_of_the_package(self):
        def build(root, cid):
            fixture(root, cid)
            path = root / "game-data/profile.json"
            game = json.loads(path.read_text(encoding="utf-8"))
            path.write_text(json.dumps(dict(game, fields=FIELDS, records=RECORDS), ensure_ascii=False), encoding="utf-8")
        self.install(build, "fixture")
        self.assertEqual(self.request("GET", "/characters/fixture/profile"), (200, {
            "fields": [{"key": "gender", "label": "性别", "value": "女"}, {"key": "birthday", "label": "生日", "value": "■■"},
                       {"key": "race", "label": "种族", "value": None}],
            "records": ["第一段。", "第二段。"]}))

    def test_a_record_without_text_is_left_out(self):
        def build(root, cid):
            fixture(root, cid)
            path = root / "game-data/profile.json"
            game = json.loads(path.read_text(encoding="utf-8"))
            records = [RECORDS[0], {"id": "r2", "source": "table/e"}, "r3", {"id": "r4", "text": 4}]
            path.write_text(json.dumps(dict(game, records=records), ensure_ascii=False), encoding="utf-8")
        self.install(build, "fixture")
        status, body = self.request("GET", "/characters/fixture/profile")
        self.assertEqual((status, body["records"]), (200, ["第一段。"]))

    def test_a_package_without_game_data_is_empty(self):
        self.install(text_fixture, "aide")
        self.assertEqual(self.request("GET", "/characters/aide/profile"), (200, {"fields": [], "records": []}))

    def test_unknown_character(self):
        self.install(text_fixture, "aide")
        self.assertEqual(self.request("GET", "/characters/unknown/profile"), (404, {"error": "unknown_character"}))

    def test_only_the_ui_token_reads_it(self):
        self.install(text_fixture, "aide")
        for token in (None, helpers.HOOK, helpers.EVENTS):
            self.assertEqual(self.request("GET", "/characters/aide/profile", token=token), (401, {"error": "unauthorized"}))
        self.assertEqual(self.request("GET", "/characters/aide/profile", token=support.UI)[0], 200)


if __name__ == "__main__":
    unittest.main()
