"""Character package helpers other tests build fixtures with, and the library of package files with their overlays."""
import json
import shutil
import subprocess
from pathlib import Path, PureWindowsPath
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_library import (SUFFIX, Library, Package, PackageError, container, export_package,
                               read_json, relative, write_json)
from support import pack

PROTOCOL = Path(__file__).resolve().parents[3] / "protocol/character-library/fixtures"


def fixture(root, cid="fixture", voice=False, weapon=False, portrait=False, scene=None):
    """The source tree of a package; pack makes it a package file."""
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
    source = blob("source/manifest.json", {"schema": "endfield-native-character-manifest-v1", "draws": []})
    graph = blob("graph/frame-graph.json", {"schema": "metal-frame-graph-v1"})
    appearances = [{"id": "default"}] + ([{"id": "armed"}] if weapon else [])
    animation = {}
    if weapon:
        blob("animation/palette.json", {"meshes": [{"mesh": "body"}, {"mesh": "weapon", "appearances": ["armed"]}]})
        animation = {"palette_contract": {"file": "animation/palette.json"}}
    pack = blob("presentation.json", {"schema": "endfield-character-pack/v1", "id": cid,
                                      "render": {"manifest": {"file": source["file"]}}, "appearances": appearances, "animation": animation})
    archive = blob("actor/manifest.json", {"schema": "metal-actor-source-export-v1", "clips": [{"name": "idle"}]})
    library = blob("programs/manifest.json", {"schema": "metal-program-library-v1", "programs": []})
    lighting = blob("lighting/lighting.json", {"schema": "metal-product-lighting/v1"})
    shared_scene = {} if scene is None else {"scene": {"objects": blob("scene/objects.json", scene)}}
    native = blob("bundle.json", {"schema": "metal-native-character-bundle/v1", "characters": [dict(
        id=cid, default_clip="idle", default_appearance="default", presentation=pack, actor_archive=archive,
        source=source, library=library, graph=graph, lighting=lighting)], **shared_scene})
    doc = dict(schema="endfield-character-definition", schema_version=1, game="arknights_endfield",
        id=cid, version="1.0.0", source_identity=dict(character_id="chr_9999_" + cid, snapshot="fixture-v1"),
        display=dict(name={"zh-Hans": cid}), aliases=[], components=dict(
            render=dict(native_bundle=native), persona=dict(card=card, lore=lore), game_data=game, ui=dict(head=head)),
        capabilities=["render.default", "motion.idle", "motion.preview", "persona.dialogue", "game_data.basic", "ui.assets"])
    if voice: doc["components"]["voice"] = dict(character=cid, language="zh")
    if portrait:
        doc['components']['ui']['portrait'] = art
        doc['capabilities'].append('ui.portrait')
    if weapon:
        doc['components']['render']['weapon_visibility'] = dict(shown_appearance='armed', hidden_appearance='default', meshes=['weapon'])
        doc['capabilities'].append('render.weapon_toggle')
    write_json(root / "character.json", doc)
    return doc


def text_fixture(root, cid="aide", *, personality="brief"):
    """A package tree with only a persona: no render, game_data or ui components."""
    root.mkdir(parents=True)
    def blob(path, value):
        data = (json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n").encode()
        p = root / path; p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(data)
        return dict(file=path)
    card = blob("persona/card.json", {"name": cid, "identity": "a desktop helper", "personality": personality,
        "relationship": "assistant", "knowledge": {"knows": "the supplied facts", "does_not_know": "unsupplied facts"},
        "tone_rules": [], "catchphrases": [], "do_dont": [], "markers": "",
        "examples": [], "post_history_instructions": "stay brief"})
    lore = blob("persona/lore.json", {"budget_tokens": 500, "entries": []})
    doc = dict(schema="endfield-character-definition", schema_version=1, id=cid, version="1.0.0",
        source_identity=dict(character_id=cid, snapshot="handwritten-1"), display=dict(name={"zh-Hans": cid}),
        aliases=[], components=dict(persona=dict(card=card, lore=lore)), capabilities=["persona.dialogue"])
    write_json(root / "character.json", doc)
    return doc


def published(root, version="1.0.0", snapshot="fixture-v1", voice_model=False):
    """The package file of fixture at version, its character.json told apart by its source snapshot; voice_model adds a
    voice component with a model of two files under voice/."""
    fixture(root, voice=voice_model)
    doc = read_json(root / "character.json")
    doc["version"] = version; doc["source_identity"]["snapshot"] = snapshot
    if voice_model:
        doc["components"]["voice"]["model"] = dict(engine="gsv-gguf", variant="v5turbo", languages=dict(
            zh=dict(ar=dict(file="voice/zh/ar.gguf"), references=[dict(file="voice/zh/reference-1.wav", text="你好")])))
        (root / "voice/zh").mkdir(parents=True)
        (root / "voice/zh/ar.gguf").write_bytes(b"ar"); (root / "voice/zh/reference-1.wav").write_bytes(b"ref")
    write_json(root / "character.json", doc)
    return pack(root)


def imported_overlay(package, stage, appearance):
    """An overlay stage giving package's pack an imported appearance."""
    presentation = read_json(package.root / "presentation.json")
    presentation["appearances"].append({"id": appearance, "kind": "imported", "name": appearance})
    write_json(Path(stage) / "presentation.json", presentation)
    return Path(stage)


def tool_command(script, *args, timeout=None):
    # The app's argv and cwd for an agentd tool; the release agentic-complex-python adds -I -B.
    agentd = Path(__file__).resolve().parents[1]
    argv = [sys.executable, "-I", "-B", str(agentd / script), *map(str, args)]
    return subprocess.run(argv, cwd=agentd, capture_output=True, text=True, encoding="utf-8", timeout=timeout)


def tree(root):
    """Every file and directory under root, by its path relative to it."""
    return sorted(path.relative_to(root).as_posix() for path in Path(root).rglob("*"))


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

    def test_an_overlay_that_cannot_be_renamed_into_place_leaves_the_one_before(self):
        import os
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base"))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        late = imported_overlay(library.package("fixture"), self.root / "late", "mod_b")
        rename, calls = os.rename, []
        def refused(source, target):
            # The second rename moves the new overlay into place; Windows refuses it while a scanner holds a new file.
            calls.append(source)
            if len(calls) == 2: raise PermissionError(13, "Access is denied")
            return rename(source, target)
        with mock.patch("character_library.os.rename", refused), self.assertRaises(PermissionError):
            library.publish_overlay("fixture", late)
        appearances = lambda: [a["id"] for a in read_json(library.package("fixture").root / "presentation.json")["appearances"]]
        self.assertIn("mod_a", appearances())
        self.assertEqual(Library.prune(library.root / "current.json", self.fail), "pruned")
        self.assertIn("mod_a", appearances())

    def test_prune_deletes_what_the_catalog_does_not_name(self):
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "voiced", voice_model=True))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        root = library.root
        left = ["packages/fixture/0.9.0.acchar", "packages/fixture/0.9.0.unpacked/voice/zh/ar.gguf",
                "packages/fixture/.import-k2j4x8qa.tmp", "packages/fixture/.import-p0q1r2s3.tmp/voice/zh/ar.gguf",
                "packages/gone/1.0.0.acchar", "user/fixture/0.9.0/presentation.json",
                "user/fixture/.import-a1b2c3d4.tmp/presentation.json", "user/gone/1.0.0/presentation.json",
                "user/gone/imports/outfit/imports.json", "user/fixture/imports/motion/imports.json"]
        for name in left:
            (root / name).parent.mkdir(parents=True, exist_ok=True); (root / name).write_bytes(b"left")
        self.assertEqual(Library.prune(root / "current.json", self.fail), "pruned")
        self.assertEqual([p for p in tree(root) if p.startswith(("packages/", "user/")) and (root / p).is_file()],
                         ["packages/fixture/1.0.0.acchar", "packages/fixture/1.0.0.unpacked/voice/zh/ar.gguf",
                          "packages/fixture/1.0.0.unpacked/voice/zh/reference-1.wav", "user/fixture/1.0.0/presentation.json",
                          "user/fixture/imports/motion/imports.json", "user/gone/imports/outfit/imports.json"])
        self.assertEqual(sorted(p.name for p in (root / "packages").iterdir()), ["fixture"])
        self.assertEqual(sorted(p.name for p in (root / "user/gone").iterdir()), ["imports"])

    def test_prune_deletes_nothing_while_the_catalog_holds_a_row_it_cannot_read(self):
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base"))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        catalog = read_json(library.root / "current.json"); catalog["characters"][0]["version"] = "1.0"
        write_json(library.root / "current.json", catalog)
        seen = []
        self.assertEqual(Library.prune(library.root / "current.json", seen.append), "skipped")
        self.assertEqual(len(seen), 1)
        self.assertTrue((library.root / "packages/fixture/1.0.0.acchar").is_file())
        self.assertTrue((library.root / "user/fixture/1.0.0/presentation.json").is_file())

    def test_a_row_it_cannot_read_and_its_files_outlive_another_install(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        catalog = read_json(library.root / "current.json"); catalog["characters"][0]["version"] = "1.0"
        write_json(library.root / "current.json", catalog)
        fixture(self.root / "other", "other"); library.install(pack(self.root / "other"))
        self.assertIn({"id": "fixture", "version": "1.0", "package": "packages/fixture/1.0.0.acchar"},
                      read_json(library.root / "current.json")["characters"])
        self.assertTrue((library.root / "packages/fixture/1.0.0.acchar").is_file())
        self.assertTrue((library.root / "user/fixture/1.0.0/presentation.json").is_file())

    def test_prune_puts_back_an_overlay_a_publication_left_aside(self):
        import os
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base"))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        # A publish_overlay stopped between its two renames.
        aside = library.root / "user/fixture/.import-a1b2c3d4.tmp"; aside.mkdir()
        os.rename(library.root / "user/fixture/1.0.0", aside / "overlay")
        self.assertEqual(Library.prune(library.root / "current.json", self.fail), "pruned")
        self.assertIn("mod_a", [a["id"] for a in read_json(library.package("fixture").root / "presentation.json")["appearances"]])
        self.assertEqual(tree(library.root / "user/fixture"), ["1.0.0", "1.0.0/presentation.json"])

    def test_prune_waits_for_an_import_that_holds_the_library(self):
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base"))
        seen = []
        with library._locked():
            seen.append(Library.prune(library.root / "current.json", seen.append))
        self.assertEqual(seen, ["library prune deferred: library writer or import active", "busy"])

    def test_a_package_larger_than_the_free_disk_space_writes_nothing(self):
        import errno
        library = Library(self.root / "library")
        with mock.patch("character_library.shutil.disk_usage", return_value=shutil._ntuple_diskusage(10**9, 10**9 - 100, 100)):
            with self.assertRaises(OSError) as caught: library.install(published(self.root / "base"))
        self.assertEqual(caught.exception.errno, errno.ENOSPC)
        self.assertEqual(tree(library.root / "packages"), ["fixture"])

    def test_export_copies_the_file_or_writes_the_merged_entries_without_the_voice_model(self):
        library = Library(self.root / "library")
        source = published(self.root / "base"); library.install(source)
        plain = self.root / "plain" / ("fixture" + SUFFIX)
        export_package(library.package("fixture"), plain)
        self.assertEqual(plain.read_bytes(), source.read_bytes())
        library.install(published(self.root / "voiced", "1.0.1", voice_model=True), replace=True)
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        merged = self.root / "merged" / ("fixture" + SUFFIX)
        export_package(library.package("fixture"), merged)
        exported = Package(merged)
        self.assertEqual((exported.version, exported.voice_enabled), ("1.0.1", False))
        self.assertIn("mod_a", [a["id"] for a in read_json(exported.root / "presentation.json")["appearances"]])
        self.assertFalse(any(name.startswith("voice/") for name in container.Package(merged).names()))

    def test_export_refuses_an_entry_whose_local_header_puts_its_data_elsewhere(self):
        library = Library(self.root / "library")
        source = published(self.root / "base")
        data = bytearray(source.read_bytes())
        # 4 bytes of the entry's central extra become its comment: its local extra is 4 bytes longer than its central one.
        at = data.rindex(b"graph/frame-graph.json") - container.CENTRAL_HEADER.size
        self.assertEqual(data[at:at + 4], b"PK\x01\x02")
        extra, comment = container.struct.unpack_from("<2H", data, at + 30)
        container.struct.pack_into("<2H", data, at + 30, extra - 4, comment + 4)
        source.write_bytes(bytes(data))
        library.install(source)
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        merged = self.root / "merged" / ("fixture" + SUFFIX)
        with self.assertRaisesRegex(container.BadPackage, "broken local header: graph/frame-graph.json"):
            export_package(library.package("fixture"), merged)
        self.assertFalse(merged.exists())

    def installed_with_an_outfit(self):
        """The library with fixture 1.0.0 installed, its overlay holding the imported outfit mod_a (雨衣) and its record."""
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        write_json(library.imports_dir("fixture") / "outfit/imports.json", {"imports": [dict(
            appearance="mod_a", name="雨衣", fingerprint="0" * 64, created_at="2026-12-01T00:00:00+00:00", removed_at=None)]})
        return library

    def test_a_new_version_gets_an_overlay_rebuilt_from_the_import_records(self):
        import outfit_tool
        def graft(package, donor, overlay, appearances):
            # What outfit_tool.graft writes into the overlay.
            for appearance in appearances: imported_overlay(package, overlay, appearance)
        library = self.installed_with_an_outfit()
        with mock.patch.object(outfit_tool, "graft", graft):
            snapshot, lost, chains_left = library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True)
        package = library.package("fixture")
        self.assertEqual((lost, chains_left, snapshot, package.version), ([], 0, library.snapshot(), "1.0.1"))
        self.assertIn("mod_a", [a["id"] for a in read_json(package.root / "presentation.json")["appearances"]])
        self.assertEqual(tree(library.root / "user/fixture"), ["1.0.1", "1.0.1/presentation.json", "imports", "imports/outfit",
                                                               "imports/outfit/imports.json"])
        self.assertEqual(tree(library.root / "packages"), ["fixture", "fixture/1.0.1.acchar"])
        [entry] = read_json(library.imports_dir("fixture") / "outfit/imports.json")["imports"]
        self.assertIsNone(entry["removed_at"])

    def test_a_replace_whose_imports_cannot_be_rebuilt_keeps_the_package_that_holds_them(self):
        import outfit_tool
        library = self.installed_with_an_outfit()
        with mock.patch.object(outfit_tool, "graft", side_effect=OSError(28, "No space left on device")), \
                self.assertRaises(OSError):
            library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True)
        package = library.package("fixture")
        self.assertEqual(package.version, "1.0.0")
        self.assertIn("mod_a", [a["id"] for a in read_json(package.root / "presentation.json")["appearances"]])

    def test_a_replace_whose_import_records_cannot_be_written_keeps_the_package_that_holds_them(self):
        import character_library
        import outfit_tool
        def graft(package, donor, overlay, appearances):
            for appearance in appearances: imported_overlay(package, overlay, appearance)
        def full_disk(path, value):
            if path.name == "imports.json": raise OSError(28, "No space left on device")
            write_json(path, value)
        library = self.installed_with_an_outfit()
        with mock.patch.object(outfit_tool, "graft", graft), \
                mock.patch.object(character_library, "write_json", full_disk), \
                self.assertRaises(OSError):
            library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True)
        package = library.package("fixture")
        self.assertEqual(package.version, "1.0.0")
        self.assertIn("mod_a", [a["id"] for a in read_json(package.root / "presentation.json")["appearances"]])

    def test_a_replace_whose_import_records_cannot_be_read_keeps_the_package_and_its_overlay_through_a_prune(self):
        library = self.installed_with_an_outfit()
        library.import_index("fixture", "outfit").write_bytes(b"{")
        with self.assertRaisesRegex(PackageError, "invalid_json"):
            library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True)
        with library._locked(): library._prune_locked(lambda line: None)
        package = library.package("fixture")
        self.assertEqual(package.version, "1.0.0")
        self.assertIn("mod_a", [a["id"] for a in read_json(package.root / "presentation.json")["appearances"]])

    def test_a_model_install_through_a_linked_user_directory_leaves_the_link_target_alone(self):
        for linked in ("user", "user/fixture"):
            with self.subTest(linked=linked):
                root = self.root / linked.replace("/", "-")
                library = Library(root / "library")
                library.install(published(root / "base"))
                elsewhere = root / "elsewhere"
                held = elsewhere / ("fixture/imports/model" if linked == "user" else "imports/model")
                write_json(held / "imports.json", {"package": "someone else's"}); (held / "source.vrm").write_bytes(b"theirs")
                (library.root / linked).parent.mkdir(parents=True, exist_ok=True)
                (library.root / linked).symlink_to(elsewhere, target_is_directory=True)
                model = root / "model"
                write_json(model / "imports.json", dict(base=dict(id="fixture"), replaces="packages/fixture/1.0.0.acchar"))
                before = tree(elsewhere)
                with self.assertRaisesRegex(PackageError, "runtime_symlink"):
                    library.install(published(root / "newer", "1.0.1", "fixture-v2"), replace=True, model=model)
                self.assertEqual((tree(elsewhere), library.package("fixture").version), (before, "1.0.0"))

    def test_removing_the_last_imported_outfit_leaves_the_overlay_as_it_was_before_the_import(self):
        import outfit_tool
        from types import SimpleNamespace
        from test_motion_tool import motion_fixture
        source = self.root / "base"; motion_fixture(source)
        # The package's JSON in a layout of its own; the overlay's documents are in write_json's.
        (source / "graph/frame-graph.json").write_text(json.dumps({"schema": "metal-frame-graph-v1", "passes": [], "sampler_overrides": {},
            "frame_inputs": {"visible_draws": [], "state_overrides": [], "overrides": []}}, indent=2) + "\n", encoding="utf-8")
        bundle = read_json(source / "bundle.json"); bundle["characters"][0]["vulkan_frame"] = {"file": "vulkan/frame.bin"}
        write_json(source / "bundle.json", bundle)
        (source / "vulkan").mkdir(); (source / "vulkan/frame.bin").write_bytes(b"FRAME shipped")
        library = Library(self.root / "library"); library.install(pack(source))
        package = library.package("fixture")
        card = dict(package.card(), personality="warm")
        write_json(self.root / "persona/persona/card.json", card)
        library.publish_overlay("fixture", self.root / "persona")
        # What an outfit import publishes over the user's card: the appearance, its mesh, draw, geometry and report, and the
        # Windows frame table with a blob it added.
        stage = self.root / "stage"
        write_json(stage / "persona/card.json", card)
        document = lambda name: read_json(package.root / name)
        pres = document("presentation.json"); pres["appearances"].append({"id": "mod_a", "kind": "imported", "name": "雨衣"})
        manifest = document("source/manifest.json"); manifest["draws"].append({"mesh": "outfit:mod_a/body", "vertices": {"file": "outfits/mod_a/body.vb"}})
        graph = document("graph/frame-graph.json"); graph["frame_inputs"]["visible_draws"].append(0)
        palette = document("animation/palette.json"); palette["meshes"].append({"mesh": "outfit:mod_a/body"})
        for name, value in (("presentation.json", pres), ("source/manifest.json", manifest), ("graph/frame-graph.json", graph),
                            ("animation/palette.json", palette), ("provenance/outfit-mod_a.json", {"appearance": "mod_a"})):
            write_json(stage / name, value)
        (stage / "outfits/mod_a").mkdir(parents=True); (stage / "outfits/mod_a/body.vb").write_bytes(b"vertices")
        (stage / "vulkan").mkdir(); (stage / "vulkan/frame.bin").write_bytes(b"FRAME with mod_a"); (stage / "vulkan/mod_a.bin").write_bytes(b"blob")
        library.publish_overlay("fixture", stage)
        # vulkan_outfit takes the appearance out of the table, though not back to the shipped bytes.
        frames = SimpleNamespace(drop=lambda table, *args: table, extend=lambda table, *args: b"FRAME rebuilt",
                                 prune=lambda table, manifest: table, blob_names=lambda table: set())
        with mock.patch.dict(sys.modules, vulkan_outfit=frames):
            outfit_tool.run_remove(SimpleNamespace(library=library.root, character="fixture", appearance="mod_a"))
        self.assertEqual(tree(package.overlay), ["persona", "persona/card.json"])
        self.assertEqual(library.package("fixture").card(), card)

    def test_an_outfit_built_before_another_publish_is_refused_and_the_other_overlay_stays(self):
        import outfit_tool
        library = Library(self.root / "library"); library.install(published(self.root / "base"))
        def build(staged):
            imported_overlay(staged, staged.overlay, "mod_a")
            # A motion import publishes while the outfit is built.
            stage = self.root / "motion"; (stage / "provenance").mkdir(parents=True)
            write_json(stage / "provenance/vmd-dance.json", {"action": "mmd_dance"})
            library.publish_overlay("fixture", stage, built_from=library.package("fixture").key_text)
        with self.assertRaisesRegex(PackageError, "upgrade_base_changed"):
            outfit_tool.locked(library, library.package("fixture"), build)
        self.assertTrue((library.package("fixture").root / "provenance/vmd-dance.json").is_file())

    def test_a_voice_model_file_outside_the_package_is_refused(self):
        for name in ("../../victim.gguf", "/abs/victim.gguf"):
            with self.subTest(name=name):
                root = self.root / str(abs(hash(name))); fixture(root, voice=True)
                doc = read_json(root / "character.json")
                doc["components"]["voice"]["model"] = dict(engine="gsv-gguf", variant="v5turbo", languages=dict(
                    zh=dict(ar=dict(file=name), references=[dict(file="voice/ref.wav", text="你好")])))
                write_json(root / "character.json", doc)
                with self.assertRaisesRegex(PackageError, "escaping_path"):
                    Package(pack(root))

    def test_the_protocol_package_and_installed_library_open_the_same_persona(self):
        packed = Package(pack(PROTOCOL / "package", self.root / ("fixture" + SUFFIX)))
        installed = Library(PROTOCOL / "library").package(packed.id)
        self.assertEqual(installed.card(), packed.card())
        self.assertIsNone(Library(PROTOCOL / "empty-library").package(packed.id))


if __name__ == "__main__": unittest.main()
