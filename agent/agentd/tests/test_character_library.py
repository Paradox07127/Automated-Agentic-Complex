"""Character package helpers other tests build fixtures with, and the package's path security boundary."""
import hashlib
import json
import subprocess
from pathlib import Path, PureWindowsPath
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_library import Library, Package, PackageError, write_json, export_package, relative


def fixture(root, cid="fixture", voice=False, weapon=False, portrait=False, vulkan=False, pool=(), metallib=False,
            scene=None):
    """pool: the bytes of each file of the source manifest's Files/ pool; metallib: the program library names a Metal artifact."""
    root.mkdir(parents=True)
    def blob(path, value):
        data = value if isinstance(value, bytes) else (json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n").encode()
        p = root / path; p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(data)
        return dict(file=path)
    card = blob("persona/card.json", {"name": cid, "identity": "a real fixture", "personality": "calm",
        "relationship": "colleague", "knowledge": {"knows": "the supplied facts", "does_not_know": "unsupplied facts"},
        "tone_rules": [], "catchphrases": [], "do_dont": [], "canon": "fixture", "markers": "",
        "examples": [], "post_history_instructions": "stay grounded"})
    lore = blob("persona/lore.json", {"budget_tokens": 500, "entries": []})
    game = blob("game-data/profile.json", {"id": cid, "source_character_id": "chr_9999_" + cid,
        "name": cid, "fields": [{"key": "faction", "label": "阵营", "value": None,
                                   "source": "fixture-table/row"}]})
    head = blob("ui/head.png", {"fixture": "image bytes are opaque to the library"})
    art = blob("ui/portrait.png", {"fixture": "portrait bytes are opaque to the library"}) if portrait else None
    def component(path, value):
        blob("runtime/" + path, value); return dict(file=path)
    source = component("source.json", {"schema": "endfield-native-character-manifest-v1", "draws": []})
    graph = component("graph.json", {"schema": "metal-frame-graph-v1",
                                     "manifest_sha256": hashlib.sha256((root / "runtime/source.json").read_bytes()).hexdigest()})
    appearances=[{"id":"default"}]+([{"id":"armed"}] if weapon else [])
    animation={}
    if weapon:
        component("animation/palette.json",{"meshes":[{"mesh":"body"},{"mesh":"weapon","appearances":["armed"]}]})
        animation={"palette_contract":{"file":"palette.json"}}
    pack = component("pack.json", {"schema": "endfield-character-pack/v1", "id": cid,
                                  "render": {"manifest": {"file": source["file"]}}, "appearances": appearances,"animation":animation})
    archive = component("actor.json", {"schema": "metal-actor-source-export-v1", "clips": [{"name": "idle"}]})
    programs = [{"library": dict(component("artifacts/program.metallib", b"metal program bytes"), file="artifacts/program.metallib")}] if metallib else []
    library = component("programs.json", {"schema": "metal-program-library-v1", "programs": programs})
    lighting = component("lighting.json", {"schema": "metal-product-lighting/v1"})
    frame = {"vulkan_frame": component("vulkan/frame.bin", {"schema": "vulkan_frame"})} if vulkan else {}
    for data in pool: component("Files/" + hashlib.sha256(data).hexdigest() + ".bytes", data)
    shared_scene = {} if scene is None else {"scene": {"objects": component("scene/objects.json", scene)}}
    native = blob("runtime/bundle.json", {"schema": "metal-native-character-bundle/v1", "characters": [dict(
        id=cid, default_clip="idle", default_appearance="default", presentation=pack, actor_archive=archive,
        source=source, library=library, graph=graph, lighting=lighting, **frame)], **shared_scene})
    doc = dict(schema="endfield-character-definition", schema_version=1, game="arknights_endfield",
        id=cid, version="1.0.0", source_identity=dict(character_id="chr_9999_" + cid, snapshot="fixture-v1"),
        display=dict(name={"zh-Hans": cid}), aliases=[], components=dict(
            render=dict(native_bundle=native), persona=dict(card=card, lore=lore), game_data=game, ui=dict(head=head)),
        capabilities=["render.default", "motion.idle", "motion.preview", "persona.dialogue", "game_data.basic", "ui.assets"])
    if voice: doc["components"]["voice"] = dict(character=cid, language="zh")
    if portrait:
        doc['components']['ui']['portrait']=art
        doc['capabilities'].append('ui.portrait')
    if weapon:
        doc['components']['render']['weapon_visibility']=dict(shown_appearance='armed',hidden_appearance='default',meshes=['weapon'])
        doc['capabilities'].append('render.weapon_toggle')
    write_json(root / "character.json", doc)
    return doc


def text_fixture(root, cid="aide", *, personality="brief"):
    """A package with only a persona: no render, game_data or ui components."""
    root.mkdir(parents=True)
    def blob(path, value):
        data = (json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n").encode()
        p = root / path; p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(data)
        return dict(file=path)
    card = blob("persona/card.json", {"name": cid, "identity": "a desktop helper", "personality": personality,
        "relationship": "assistant", "knowledge": {"knows": "the supplied facts", "does_not_know": "unsupplied facts"},
        "tone_rules": [], "catchphrases": [], "do_dont": [], "canon": "fixture", "markers": "",
        "examples": [], "post_history_instructions": "stay brief"})
    lore = blob("persona/lore.json", {"budget_tokens": 500, "entries": []})
    doc = dict(schema="endfield-character-definition", schema_version=1, id=cid, version="1.0.0",
        source_identity=dict(character_id=cid, snapshot="handwritten-1"), display=dict(name={"zh-Hans": cid}),
        aliases=[], components=dict(persona=dict(card=card, lore=lore)), capabilities=["persona.dialogue"])
    write_json(root / "character.json", doc)
    return doc


def check_progress(test, lines, order=None):
    """A tool's progress lines: fractions from 0 to 1, never decreasing; stages in order when order is given."""
    test.assertTrue(lines and all(line["event"] == "progress" for line in lines), lines)
    fractions = [line["fraction"] for line in lines]
    test.assertEqual((fractions[0], fractions[-1]), (0, 1)); test.assertEqual(fractions, sorted(fractions))
    if order: positions = [order.index(line["stage"]) for line in lines]; test.assertEqual(positions, sorted(positions))


def tool_command(script, *args, timeout=None):
    # The app's argv and cwd for an agentd tool; the release agentic-complex-python adds -I -B.
    agentd = Path(__file__).resolve().parents[1]
    argv = [sys.executable, "-I", "-B", str(agentd / script), *args]
    return subprocess.run(argv, cwd=agentd, capture_output=True, text=True, encoding="utf-8", timeout=timeout)


class CharacterLibraryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_archive_members_stay_under_windows_staging(self):
        stage = PureWindowsPath("C:/staging")
        self.assertEqual((stage / relative("poses/idle.json")).relative_to(stage).as_posix(), "poses/idle.json")
        for name in ("D:/poses/idle.json", "C:idle.json", "//host/share/idle.json",
                     "/poses/idle.json", r"poses\..\idle.json"):
            with self.subTest(name=name), self.assertRaises(PackageError):
                stage / relative(name)

    def test_archive_roundtrip_and_bad_archive_leave_catalog_unchanged(self):
        src = self.root / "source"; fixture(src)
        archive = self.root / "fixture.endfield-character"; export_package(src, archive)
        library = Library(self.root / "library"); snapshot = library.import_path(archive)
        self.assertEqual(library.entries()[0]["id"], "fixture")
        for filename in ("../escape.json", "/absolute.json", "plugin.py", "character.json"):
            bad = self.root / "bad.endfield-character"
            with zipfile.ZipFile(bad, "w") as zip:
                zip.writestr("character.json", "{}")
                zip.writestr(filename, "{}")
            with self.assertRaises((PackageError, ValueError)): library.import_path(bad)
            self.assertEqual(library.snapshot(), snapshot)

    def test_names_include_i18n_and_parser_prefix_names_tracks_catalog_reload(self):
        from brain import characters, parser
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one")
        card_path = src / "persona/card.json"
        card_doc = json.loads(card_path.read_text(encoding="utf-8"))
        card_doc["i18n"] = {"en": {"name": "OneEN"}, "ja": {"name": "OneJA"}}
        card_path.write_bytes((json.dumps(card_doc, ensure_ascii=False, sort_keys=True) + "\n").encode())
        library.install(src)
        repository = characters.Repository(library.root / "current.json")
        self.assertEqual(repository.names(), ["one", "OneEN", "OneJA"])
        with mock.patch.object(characters, "_DEV", repository):
            self.assertEqual(parser.parse_command("OneEN, stop"), {"action": "stop"})
            src2 = self.root / "two"; fixture(src2, "two"); library.install(src2)
            self.assertEqual(repository.names(), ["one", "OneEN", "OneJA", "two"])
            self.assertEqual(parser.parse_command("two，停下"), {"action": "stop"})

    def test_escaping_or_executable_references_are_rejected(self):
        for mode, file, reason in [("traversal", "../outside", "escaping_path"), ("executable", "payload.py", "executable_payload")]:
            with self.subTest(mode=mode):
                src = self.root / mode; doc = fixture(src)
                doc["components"]["persona"]["card"]["file"] = file
                write_json(src / "character.json", doc)
                with self.assertRaisesRegex(PackageError, reason): Package(src)

    def test_runtime_marks_only_a_role_with_an_escaping_or_unreadable_file_unavailable(self):
        from brain.characters import Repository

        library = Library(self.root / "library")
        for cid in ("one", "two"):
            src = self.root / cid; fixture(src, cid); library.install(src)
        definition = library.package("two").root / "character.json"
        good = definition.read_bytes()
        escaping = json.loads(good); escaping["components"]["persona"]["card"]["file"] = "../../outside.json"
        cases = [("escaping_path", lambda: write_json(definition, escaping))]
        if sys.platform != "win32": cases.append(("invalid_json", lambda: definition.chmod(0)))
        for code, damage in cases:
            with self.subTest(code):
                damage(); self.addCleanup(definition.chmod, 0o644)
                repository = Repository(library.root / "current.json", isolate_damage=True)
                self.assertEqual(repository.ids(), ["one", "two"])
                self.assertEqual((repository.available("one"), repository.available("two")), (True, False))
                self.assertEqual(repository.startup("one"), "one")
                self.assertIsNone(repository.startup("two"))
                with self.assertRaisesRegex(PackageError, code): repository.package("two")
                definition.chmod(0o644); definition.write_bytes(good)

    def test_installing_a_character_carries_forward_another_that_fails_to_load(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        definition = library.package("one").root / "character.json"
        escaping = json.loads(definition.read_bytes()); escaping["components"]["persona"]["card"]["file"] = "../../outside.json"
        write_json(definition, escaping)
        src2 = self.root / "two"; fixture(src2, "two")
        self.assertEqual(sorted(e["id"] for e in library.install(src2)["characters"]), ["one", "two"])

    def test_snapshot_skips_bad_and_repeated_entries_and_an_unknown_default(self):
        library = Library(self.root / "library")
        one = dict(id="one", definition=dict(file="packages/one/1.0.0/character.json"))
        write_json(library.root / "current.json", dict(schema="other", revision="r", default_character="gone", characters=[
            one, "text", dict(id="Bad-Id"), dict(definition={}), dict(one, definition=dict(file="second"))]))
        self.assertEqual(library.snapshot(), dict(schema="other", revision="r", characters=[one]))
        for doc in (b"not json", b"[]", b'{"characters": {}}'):
            with self.subTest(doc), self.assertRaises(PackageError):
                (library.root / "current.json").write_bytes(doc); library.snapshot()

    def test_runtime_with_an_unreadable_catalog_has_no_character_until_it_is_repaired(self):
        from brain.characters import Repository
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        catalog = library.root / "current.json"; good = catalog.read_bytes()
        catalog.write_bytes(b"not json")
        repository = Repository(catalog, isolate_damage=True)
        with self.assertLogs("brain.characters", "WARNING"):
            self.assertEqual((repository.startup(), repository.ids()), (None, []))
        catalog.write_bytes(good)
        self.assertEqual((repository.startup(), repository.ids()), ("one", ["one"]))

    def test_repair_import_replaces_a_damaged_package(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        archive = self.root / "one.endfield-character"; export_package(src, archive)
        (library.package("one").root / "character.json").write_bytes(b"{")
        self.assertEqual(library.check(archive)["relation"], "damaged")
        with self.assertRaisesRegex(PackageError, "character_installed_requires_replace"): library.import_path(archive)
        library.import_path(archive, replace=True, repair=True)
        self.assertEqual(library.check(archive)["relation"], "same")
        with self.assertRaisesRegex(PackageError, "no longer damaged"): library.import_path(archive, replace=True, repair=True)


if __name__ == "__main__": unittest.main()
