"""Character package helpers other tests build fixtures with, and the library of package files with their overlays."""
import contextlib
import io
import json
import shutil
import subprocess
from pathlib import Path, PureWindowsPath
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_library import (EXECUTABLES, NATIVE_FIELDS, SUFFIX, Library, Package, PackageError, container, export_package,
                               package_failure, read_json, relative, write_json)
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
        "tone_rules": [], "catchphrases": [], "do_dont": [], "canon": "fixture", "markers": "",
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

    def test_the_contract_constants_equal_the_readers(self):
        # The renderer's Swift tests compare their own lists to the same file.
        contract = read_json(PROTOCOL.parent / "constants.json")
        self.assertEqual(contract["executable_suffixes"], sorted(s[1:] for s in EXECUTABLES))
        self.assertEqual(contract["native_fields"]["required"] + contract["native_fields"]["optional"], list(NATIVE_FIELDS))

    def test_an_import_copies_the_one_file_and_names_it_in_the_catalog(self):
        source = published(self.root / "base")
        library = Library(self.root / "library")
        snapshot, lost = library.install(source)
        self.assertEqual(lost, [])
        self.assertEqual((snapshot["schema"], snapshot["default_character"], snapshot["characters"]),
                         ("endfield-character-library/v2", "fixture",
                          [{"id": "fixture", "version": "1.0.0", "package": "packages/fixture/1.0.0.acchar"}]))
        self.assertEqual(read_json(library.root / "current.json"), snapshot)
        self.assertEqual(tree(library.root), [".lock", "current.json", "packages", "packages/fixture",
                                              "packages/fixture/1.0.0.acchar"])
        self.assertEqual((library.root / snapshot["characters"][0]["package"]).read_bytes(), source.read_bytes())
        package = library.package("fixture")
        self.assertEqual(read_json(package.resolve(package.card_ref))["name"], "fixture")
        self.assertEqual([p.name for p in (package.root / "persona").iterdir()], ["card.json", "lore.json"])

    def test_voice_entries_are_unpacked_beside_the_package_as_files(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "voiced", voice_model=True))
        package = library.package("fixture")
        unpacked = library.root / "packages/fixture/1.0.0.unpacked"
        self.assertEqual(tree(unpacked), ["voice", "voice/zh", "voice/zh/ar.gguf", "voice/zh/reference-1.wav"])
        model = package.components["voice"]["model"]["languages"]["zh"]
        self.assertEqual(package.unpacked_path(model["ar"]), unpacked / "voice/zh/ar.gguf")
        self.assertEqual(package.unpacked_path(model["references"][0]).read_bytes(), b"ref")
        self.assertEqual(package.voice_files, {"voice/zh/ar.gguf", "voice/zh/reference-1.wav"})

    def test_an_overlay_entry_takes_the_place_of_the_package_entry(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        base = library.package("fixture")
        before, built_from = library.snapshot()["revision"], base.key_text
        self.assertEqual(built_from, "fixture@1.0.0#0")
        stage = imported_overlay(base, self.root / "stage", "mod_a")
        (stage / "ui").mkdir(); (stage / "ui/head.png").write_bytes(b"new head")
        (stage / "provenance").mkdir(); write_json(stage / "provenance/vmd-dance.json", {"action": "mmd_dance"})
        package = library.publish_overlay("fixture", stage, built_from=built_from)
        self.assertEqual((package.root / "ui/head.png").read_bytes(), b"new head")
        self.assertIn("mod_a", [a["id"] for a in read_json(package.root / "presentation.json")["appearances"]])
        self.assertEqual(read_json(package.resolve(package.card_ref))["name"], "fixture", "an entry the overlay lacks")
        self.assertEqual([p.name for p in package.root.glob("provenance/vmd-*.json")], ["vmd-dance.json"])
        self.assertIn("provenance/vmd-dance.json", package.files())
        self.assertTrue((library.root / "user/fixture/1.0.0/ui/head.png").is_file())
        self.assertNotEqual(package.key_text, built_from)
        self.assertNotEqual(library.snapshot()["revision"], before)
        # A change built from the package before this one is refused.
        with self.assertRaisesRegex(PackageError, "upgrade_base_changed"):
            library.publish_overlay("fixture", imported_overlay(base, self.root / "late", "mod_b"), built_from=built_from)
        self.assertEqual((library.package("fixture").root / "ui/head.png").read_bytes(), b"new head")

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

    def test_each_publication_counts_the_revision_up_overlay_changes_too(self):
        library = Library(self.root / "library")
        self.assertEqual(library.snapshot()["revision"], 0)
        library.install(published(self.root / "base"))
        self.assertEqual(library.snapshot()["revision"], 1)
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        revision = library.snapshot()["revision"]
        self.assertIsInstance(revision, int)
        self.assertEqual(revision, 2)
        self.assertEqual(read_json(library.root / "current.json")["revision"], 2)

    def test_a_revision_that_is_not_an_integer_reads_as_zero(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        current = library.root / "current.json"
        current.write_text(json.dumps(dict(read_json(current), revision="7")), encoding="utf-8")
        self.assertEqual(library.snapshot()["revision"], 0)
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        self.assertEqual(read_json(current)["revision"], 1)

    def test_a_reimport_of_the_installed_version_with_other_bytes_gets_the_next_number(self):
        library = Library(self.root / "library")
        first = published(self.root / "first")
        library.install(first)
        self.assertEqual(library.install(first), (library.snapshot(), []), "the same bytes again change nothing")
        other = published(self.root / "other", snapshot="fixture-v2")
        self.assertEqual(library.check(other)["relation"], "same_version_different_content")
        with self.assertRaisesRegex(PackageError, "same_version_different_content"):
            library.install(other)
        snapshot, _ = library.install(other, replace=True)
        self.assertEqual(snapshot["characters"][0]["package"], "packages/fixture/1.0.0-2.acchar")
        self.assertEqual(library.package("fixture").path.read_bytes(), other.read_bytes())
        self.assertEqual(tree(library.root / "packages"), ["fixture", "fixture/1.0.0-2.acchar"])
        library.install(first, replace=True)
        self.assertEqual(library.snapshot()["characters"][0]["package"], "packages/fixture/1.0.0.acchar")

    def test_a_library_kept_without_unpacked_entries_holds_package_files_only_until_turned_back(self):
        library = self.root / "library"
        self.assertEqual(tool_command("character_tool.py", "install", "--library", library, published(self.root / "a", voice_model=True)).returncode, 0)
        off = tool_command("character_tool.py", "unpacked", "--library", library, "off")
        self.assertEqual(off.returncode, 0, off.stderr)
        self.assertIs(read_json(library / "current.json")["unpacked"], False)
        snapshot, _ = Library(library).install(published(self.root / "b", version="1.0.1", voice_model=True), replace=True)
        self.assertIs(snapshot["unpacked"], False)
        self.assertEqual([p for p in tree(library / "packages") if (library / "packages" / p).is_file()], ["fixture/1.0.1.acchar"])
        on = tool_command("character_tool.py", "unpacked", "--library", library, "on")
        self.assertEqual(on.returncode, 0, on.stderr)
        self.assertNotIn("unpacked", read_json(library / "current.json"))
        package = Library(library).package("fixture")
        model = package.components["voice"]["model"]["languages"]["zh"]
        self.assertEqual(package.unpacked_path(model["references"][0]).read_bytes(), b"ref")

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

    def test_an_overlay_published_empty_stays_gone_after_prune(self):
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base"))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        (self.root / "empty").mkdir(); library.publish_overlay("fixture", self.root / "empty")
        self.assertEqual(Library.prune(library.root / "current.json", self.fail), "pruned")
        self.assertFalse(library.package("fixture").has_overlay())

    def test_a_republished_overlay_changing_a_nested_file_gets_a_new_key(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        stage = imported_overlay(library.package("fixture"), self.root / "stage", "mod_a")
        (stage / "sub").mkdir(); (stage / "sub/x.json").write_text('{"a": 1}\n', encoding="utf-8")
        first = library.publish_overlay("fixture", stage).key_text
        # A stage copied from the overlay, changed only below its top directory.
        again = self.root / "again"; shutil.copytree(library.package("fixture").overlay, again)
        (again / "sub/x.json").write_text('{"a": 2}\n', encoding="utf-8")
        self.assertNotEqual(library.publish_overlay("fixture", again, built_from=first).key_text, first)
        with self.assertRaisesRegex(PackageError, "upgrade_base_changed"):
            library.publish_overlay("fixture", again, built_from=first)

    def test_a_library_kept_without_unpacked_entries_has_no_unpacked_path(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "voiced", voice_model=True))
        library.keep_unpacked(False)
        model = library.package("fixture").components["voice"]["model"]["languages"]["zh"]
        with self.assertRaisesRegex(PackageError, "not_unpacked"):
            library.package("fixture").unpacked_path(model["references"][0])

    def test_check_tells_the_relation_when_an_import_record_lacks_a_field(self):
        library = Library(self.root / "library")
        base = published(self.root / "base"); library.install(base)
        write_json(library.imports_dir("fixture") / "outfit/imports.json", {"imports": [{"appearance": "mod_a"}, "bad"]})
        write_json(library.root / "mmd-library/index.json", {"entries": [{"removed_at": None}]})
        self.assertEqual(library.check(base)["relation"], "same")

    def test_prune_waits_for_an_import_that_holds_the_library(self):
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base"))
        seen = []
        with library._locked():
            seen.append(Library.prune(library.root / "current.json", seen.append))
        self.assertEqual(seen, ["library prune deferred: library writer or import active", "busy"])

    def test_a_corrupt_package_file_is_refused_at_import(self):
        good = published(self.root / "base")
        data = good.read_bytes()
        truncated = self.root / "truncated" / good.name; truncated.parent.mkdir(); truncated.write_bytes(data[:len(data) // 2])
        compressed = self.root / "compressed" / good.name; compressed.parent.mkdir()
        with zipfile.ZipFile(good) as source, zipfile.ZipFile(compressed, "w", zipfile.ZIP_DEFLATED) as out:
            for name in source.namelist(): out.writestr(name, source.read(name))
        badly_named = self.root / "badly-named" / good.name; shutil.copytree(self.root / "base", self.root / "badly-named-tree")
        (self.root / "badly-named-tree/persona/a b.json").write_bytes(b"{}"); badly_named.parent.mkdir()
        with zipfile.ZipFile(badly_named, "w") as out:
            for path in (self.root / "badly-named-tree").rglob("*"):
                if path.is_file(): out.write(path, path.relative_to(self.root / "badly-named-tree").as_posix())
        library = Library(self.root / "library")
        for source in (truncated, compressed, badly_named):
            with self.subTest(source=source.parent.name):
                with self.assertRaises(PackageError) as caught: library.install(source)
                self.assertEqual(package_failure(caught.exception)[0], "invalid_package")
        self.assertEqual(library.snapshot()["characters"], [])
        self.assertFalse((library.root / "packages").exists())

    def test_a_failure_shows_a_windows_library_path_without_its_long_path_prefix(self):
        from infra.platform import windows_plain_text
        missing = FileNotFoundError(2, "No such file or directory", "\\\\?\\D:\\library\\packages\\aster\\card.json")
        with mock.patch("character_library.plain_text", windows_plain_text):  # as on Windows, where the root has \\?\
            code, detail = package_failure(missing)
        self.assertEqual(code, "invalid_package")
        self.assertNotIn("?", detail)
        self.assertIn("D:\\\\library\\\\packages", detail)

    def test_a_package_larger_than_the_free_disk_space_writes_nothing(self):
        import errno
        library = Library(self.root / "library")
        with mock.patch("character_library.shutil.disk_usage", return_value=shutil._ntuple_diskusage(10**9, 10**9 - 100, 100)):
            with self.assertRaises(OSError) as caught: library.install(published(self.root / "base"))
        self.assertEqual(caught.exception.errno, errno.ENOSPC)
        self.assertEqual(tree(library.root / "packages"), ["fixture"])

    def test_check_tells_the_relation_to_the_installed_package_and_counts_its_live_imports(self):
        library = Library(self.root / "library")
        base = published(self.root / "base"); library.install(base)
        self.assertEqual(library.check(base)["installed_imports"], {"outfits": 0, "motions": 0})
        stage = imported_overlay(library.package("fixture"), self.root / "stage", "mod_a")
        write_json(stage / "provenance/vmd-dance.json", {"action": "mmd_baked"})
        library.publish_overlay("fixture", stage)
        write_json(library.imports_dir("fixture") / "outfit/imports.json", {"imports": [
            {"appearance": "mod_a", "removed_at": None}, {"appearance": "mod_gone", "removed_at": "2026-12-01T00:00:00+00:00"}]})
        write_json(library.imports_dir("fixture") / "motion/imports.json", {"imports": [{"action": "bvh_walk", "removed_at": None}]})
        write_json(library.root / "mmd-library/index.json", {"entries": [
            {"id": "mmd_baked", "removed_at": None}, {"id": "mmd_pending", "removed_at": None}]})
        rows = {name: library.check(source) for name, source in [
            ("base", base), ("newer", published(self.root / "newer", "1.0.1", "fixture-v2")),
            ("older", published(self.root / "older", "0.9.0", "fixture-v0")), ("other", published(self.root / "other", "1.0.0", "fixture-v3"))]}
        self.assertEqual({name: row["relation"] for name, row in rows.items()},
                         {"base": "same", "newer": "newer", "older": "older", "other": "same_version_different_content"})
        self.assertEqual({row["installed_version"] for row in rows.values()}, {"1.0.0"})
        self.assertEqual(rows["newer"]["installed_imports"], {"outfits": 1, "motions": 2})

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
        write_json(library.imports_dir("fixture") / "outfit/imports.json", {"schema": "endfield-outfit-imports/v1", "imports": [dict(
            appearance="mod_a", name="雨衣", fingerprint="0" * 64, created_at="2026-12-01T00:00:00+00:00", removed_at=None)]})
        return library

    def test_a_new_version_gets_an_overlay_rebuilt_from_the_import_records(self):
        import outfit_tool
        def graft(package, donor, overlay, appearances):
            # What outfit_tool.graft writes into the overlay.
            for appearance in appearances: imported_overlay(package, overlay, appearance)
        library = self.installed_with_an_outfit()
        with mock.patch.object(outfit_tool, "graft", graft):
            snapshot, lost = library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True)
        package = library.package("fixture")
        self.assertEqual((lost, snapshot, package.version), ([], library.snapshot(), "1.0.1"))
        self.assertIn("mod_a", [a["id"] for a in read_json(package.root / "presentation.json")["appearances"]])
        self.assertEqual(tree(library.root / "user/fixture"), ["1.0.1", "1.0.1/presentation.json", "imports", "imports/outfit",
                                                               "imports/outfit/imports.json"])
        self.assertEqual(tree(library.root / "packages"), ["fixture", "fixture/1.0.1.acchar"])
        [entry] = read_json(library.imports_dir("fixture") / "outfit/imports.json")["imports"]
        self.assertIsNone(entry["removed_at"])

    def test_an_outfit_that_cannot_be_rebuilt_on_the_new_version_is_named_and_marked(self):
        import outfit_tool
        library = self.installed_with_an_outfit()
        with mock.patch.object(outfit_tool, "graft", side_effect=ValueError("template_changed:body")):
            _, lost = library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True)
        self.assertEqual(lost, ["雨衣"])
        self.assertFalse(library.package("fixture").has_overlay())
        [entry] = read_json(library.imports_dir("fixture") / "outfit/imports.json")["imports"]
        self.assertEqual(entry["migration_failure"], "ValueError: template_changed:body")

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

    def test_a_repair_of_a_damaged_package_names_the_imports_it_cannot_carry_over(self):
        library = self.installed_with_an_outfit()
        (library.root / library.snapshot()["characters"][0]["package"]).write_bytes(b"damaged")
        self.assertEqual(library.damaged_entries(), [{"id": "fixture", "package": "packages/fixture/1.0.0.acchar"}])
        _, lost = library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True, repair=True)
        self.assertEqual(lost, ["雨衣"])
        self.assertEqual(library.package("fixture").version, "1.0.1")
        self.assertFalse(library.package("fixture").has_overlay())
        [entry] = read_json(library.imports_dir("fixture") / "outfit/imports.json")["imports"]
        self.assertTrue(entry["migration_failure"].startswith("damaged_package"))
        self.assertIsNotNone(entry["removed_at"])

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

    def test_a_voice_model_language_needs_references_each_with_its_text(self):
        for references, reason in (([], "invalid_voice_model: zh"), ([dict(file="voice/zh/r.wav", text=" ")], "missing_voice_reference_text: zh"),
                                   ([dict(file="voice/zh/r.wav", text="你好"), dict(text="你好")], "invalid_voice_model: zh")):
            with self.subTest(references=references):
                root = self.root / str(abs(hash(reason + str(len(references))))); fixture(root, voice=True)
                doc = read_json(root / "character.json")
                doc["components"]["voice"]["model"] = dict(engine="gsv-gguf", variant="v5turbo", languages=dict(
                    zh=dict(ar=dict(file="voice/zh/ar.gguf"), references=references)))
                write_json(root / "character.json", doc)
                with self.assertRaisesRegex(PackageError, reason):
                    Package(pack(root))

    def test_a_reference_s_emotions_are_a_list_of_names(self):
        for emotions, reason in ((["happy", "shy"], None), ("happy", "invalid_voice_model: zh"),
                                 ([1], "invalid_voice_model: zh")):
            with self.subTest(emotions=emotions):
                root = self.root / str(abs(hash(str(emotions)))); fixture(root, voice=True)
                doc = read_json(root / "character.json")
                doc["components"]["voice"]["model"] = dict(engine="gsv-gguf", variant="v5turbo", languages=dict(
                    zh=dict(ar=dict(file="voice/zh/ar.gguf"),
                            references=[dict(file="voice/zh/r.wav", text="你好", emotions=emotions)])))
                write_json(root / "character.json", doc)
                if reason is None:
                    package = Package(pack(root))
                    self.assertEqual(package.components["voice"]["model"]["languages"]["zh"]["references"][0]["emotions"],
                                     emotions)
                else:
                    with self.assertRaisesRegex(PackageError, reason):
                        Package(pack(root))

    def test_a_render_entry_missing_a_field_the_renderer_reads_is_refused(self):
        library = Library(self.root / "library")
        for field in ("lighting", "default_clip"):
            with self.subTest(field=field):
                root = self.root / field; fixture(root)
                bundle = read_json(root / "bundle.json"); del bundle["characters"][0][field]
                write_json(root / "bundle.json", bundle)
                with self.assertRaisesRegex(PackageError, "invalid_native_entry: " + field):
                    library.install(pack(root))

    def test_a_package_whose_shared_scene_differs_is_refused(self):
        library = Library(self.root / "library")
        for cid, scene in (("one", ["lamp"]), ("two", ["lamp"])):
            fixture(self.root / cid, cid, scene={"objects": scene}); library.install(pack(self.root / cid))
        fixture(self.root / "three", "three", scene={"objects": ["chair"]})
        with self.assertRaisesRegex(PackageError, "shared_scene_identity_mismatch"):
            library.install(pack(self.root / "three"))
        self.assertEqual([e["id"] for e in library.snapshot()["characters"]], ["one", "two"])

    def test_the_tool_installs_a_package_file(self):
        library = self.root / "library"
        installed = tool_command("character_tool.py", "install", "--library", library, published(self.root / "voiced", voice_model=True))
        self.assertEqual(installed.returncode, 0, installed.stderr)
        self.assertEqual([p for p in tree(library) if not p.startswith("packages/fixture/1.0.0.unpacked/")],
                         [".lock", "current.json", "packages", "packages/fixture", "packages/fixture/1.0.0.acchar",
                          "packages/fixture/1.0.0.unpacked"])

    def test_the_tool_names_the_character_whose_published_catalog_was_not_synced(self):
        import character_library, character_tool
        from infra.platform import plain_path
        library = self.root / "library"
        newer = published(self.root / "newer", "1.0.1", "fixture-v2")
        self.assertEqual(tool_command("character_tool.py", "install", "--library", library, published(self.root / "a")).returncode, 0)
        sync = character_library.sync_directory
        def unsynced(path):
            # Windows hands sync_directory the long-path form.
            if Path(plain_path(path)).resolve() == library.resolve(): raise OSError(5, "EIO")
            sync(path)
        for argv, version in ((["install", str(newer), "--library", str(library), "--replace"], "1.0.1"),
                              (["remove", "fixture", "--library", str(library)], None)):
            with self.subTest(argv[0]):
                stderr = io.StringIO()
                with mock.patch.object(sys, "argv", ["character_tool.py", *argv]), \
                     mock.patch.object(character_library, "sync_directory", unsynced), \
                     contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(stderr):
                    status = character_tool.main()
                self.assertEqual((status, stderr.getvalue().splitlines()[-1]), (2, "catalog_sync_unconfirmed: fixture"))
                self.assertEqual([package.version for package in Library(library).packages()], [version] if version else [])

    def test_the_protocol_library_holds_what_container_writes_of_the_protocol_package(self):
        library = Library(PROTOCOL / "library")
        package = library.package("fixture")
        self.assertEqual(package.path.read_bytes(), pack(PROTOCOL / "package", self.root / ("fixture" + SUFFIX)).read_bytes())
        self.assertEqual(read_json(PROTOCOL / "empty-library/current.json")["schema"], "endfield-character-library/v2")


if __name__ == "__main__": unittest.main()
