"""Character package helpers other tests build fixtures with, and the package's path security boundary."""
import hashlib
import json
import shutil
import subprocess
from pathlib import Path, PureWindowsPath
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_library import Library, Package, PackageError, read_json, write_json, relative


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


def published(root, version="1.0.0", snapshot="fixture-v1"):
    """fixture's package at version, its character.json told apart by its source snapshot; returns root."""
    fixture(root)
    doc = json.loads((root / "character.json").read_text(encoding="utf-8"))
    doc["version"] = version; doc["source_identity"]["snapshot"] = snapshot
    write_json(root / "character.json", doc)
    return root


def with_imported(root, appearance):
    """Adds an imported appearance to the pack of fixture's package at root."""
    path = root / "runtime/pack.json"
    pack = json.loads(path.read_text(encoding="utf-8"))
    pack["appearances"].append({"id": appearance, "kind": "imported", "name": appearance})
    write_json(path, pack)


def local(source, output, change=lambda root: None):
    """A copy of the package at source, change(copy) applied, made a local change of it by package_copy.local_change."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "characters"))
    from agentic_complex_build.package_copy import local_change
    shutil.copytree(source, output); change(output)
    doc = json.loads((output / "character.json").read_text(encoding="utf-8"))
    local_change(doc, Package(source)); write_json(output / "character.json", doc)
    return Package(output)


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

    def test_upgrade_takes_a_local_change_at_the_installed_version_and_nothing_else_at_it(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        base = library.package("fixture")
        first = local(base.root, self.root / "first", lambda root: with_imported(root, "mod_a"))
        library.upgrade(first.root)
        now = library.package("fixture")
        self.assertEqual((now.version, now.base_sha256, now.sha256), ("1.0.0", base.sha256, first.sha256))
        second = local(now.root, self.root / "second", lambda root: with_imported(root, "mod_b"))
        self.assertEqual((second.version, second.base_sha256), ("1.0.0", base.sha256))
        self.assertNotEqual(second.sha256, first.sha256)
        library.upgrade(second.root)
        self.assertEqual(library.package("fixture").sha256, second.sha256)
        other = published(self.root / "other", snapshot="fixture-v2")
        foreign = local(other, self.root / "foreign")
        for refused in (other, foreign.root):
            with self.subTest(package=refused.name), self.assertRaisesRegex(PackageError, "upgrade_requires_higher_version"):
                library.upgrade(refused)
        self.assertEqual(library.package("fixture").sha256, second.sha256)

    def test_a_local_change_of_a_package_no_longer_installed_is_refused(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        base = library.package("fixture")
        first = local(base.root, self.root / "first", lambda root: with_imported(root, "mod_a"))
        second = local(base.root, self.root / "second", lambda root: with_imported(root, "mod_b"))
        library.upgrade(first.root)
        with self.assertRaisesRegex(PackageError, "upgrade_base_changed"):
            library.upgrade(second.root)
        self.assertEqual(library.package("fixture").sha256, first.sha256)
        # A chain of local changes names the installed package it started from.
        third = local(second.root, self.root / "third", lambda root: with_imported(root, "mod_c"))
        library.upgrade(third.root, built_from=first.sha256)
        self.assertEqual(library.package("fixture").sha256, third.sha256)

    def test_check_takes_the_base_of_a_local_change_as_installed_and_counts_its_live_imports(self):
        library = Library(self.root / "library")
        base = published(self.root / "base"); library.install(base)
        empty = {"outfits": 0, "motions": 0}
        self.assertEqual(library.check(base)["installed_imports"], empty)
        def change(root):
            with_imported(root, "mod_a")
            write_json(root / "provenance/vmd-dance.json", {"action": "mmd_baked"})
        library.upgrade(local(base, self.root / "local", change).root)
        write_json(library.root / "outfit-imports/fixture/imports.json", {"imports": [
            {"appearance": "mod_a", "removed_at": None}, {"appearance": "mod_gone", "removed_at": "2026-12-01T00:00:00+00:00"}]})
        write_json(library.root / "motion-imports/fixture/imports.json", {"imports": [{"action": "bvh_walk", "removed_at": None}]})
        write_json(library.root / "mmd-library/index.json", {"entries": [
            {"id": "mmd_baked", "removed_at": None}, {"id": "mmd_pending", "removed_at": None}]})
        rows = {name: library.check(source) for name, source in [
            ("base", base), ("newer", published(self.root / "newer", "1.0.1", "fixture-v2")),
            ("older", published(self.root / "older", "0.9.0", "fixture-v0")), ("other", published(self.root / "other", "1.0.0", "fixture-v3"))]}
        self.assertEqual({name: row["relation"] for name, row in rows.items()},
                         {"base": "same", "newer": "newer", "older": "older", "other": "same_version_different_content"})
        self.assertEqual({row["installed_version"] for row in rows.values()}, {"1.0.0"})
        self.assertEqual(rows["newer"]["installed_imports"], {"outfits": 1, "motions": 2})

    def installed_with_an_outfit(self):
        """The library with fixture 1.0.0 installed and upgraded to a local change of it holding the imported outfit mod_a (雨衣);
        returns the library and the local change's directory."""
        library = Library(self.root / "library")
        base = published(self.root / "base"); library.install(base)
        library.upgrade(local(base, self.root / "local", lambda root: with_imported(root, "mod_a")).root)
        write_json(library.root / "outfit-imports/fixture/imports.json", {"schema": "endfield-outfit-imports/v1", "imports": [dict(
            appearance="mod_a", name="雨衣", fingerprint="0" * 64, created_at="2026-12-01T00:00:00+00:00", removed_at=None)]})
        return library, library.package("fixture").root

    def test_install_over_a_local_change_grafts_its_outfits_onto_the_new_package(self):
        import outfit_tool
        def graft(package_root, donor_root, output, appearances):
            # The pack and character.json as outfit_tool.graft leaves them.
            return local(package_root, output, lambda root: [with_imported(root, appearance) for appearance in appearances])
        library, previous = self.installed_with_an_outfit()
        newer = published(self.root / "newer", "1.0.1", "fixture-v2")
        with mock.patch.object(outfit_tool, "graft", graft):
            snapshot, lost = library.install(newer, replace=True)
        package = library.package("fixture")
        self.assertEqual((lost, snapshot), ([], library.snapshot()))
        self.assertEqual((package.version, package.base_sha256), ("1.0.1", Package(newer).sha256))
        pack = read_json(package.root / "runtime/pack.json")
        self.assertIn("mod_a", [a["id"] for a in pack["appearances"]])
        self.assertFalse(previous.exists())
        [entry] = read_json(library.root / "outfit-imports/fixture/imports.json")["imports"]
        self.assertIsNone(entry["removed_at"])

    def test_an_outfit_that_cannot_be_grafted_onto_the_new_package_is_named_and_marked(self):
        import outfit_tool
        library, previous = self.installed_with_an_outfit()
        newer = published(self.root / "newer", "1.0.1", "fixture-v2")
        with mock.patch.object(outfit_tool, "graft", side_effect=ValueError("template_changed:body")):
            _, lost = library.install(newer, replace=True)
        self.assertEqual(lost, ["雨衣"])
        self.assertEqual(library.package("fixture").sha256, Package(newer).sha256)
        self.assertFalse(previous.exists())
        [entry] = read_json(library.root / "outfit-imports/fixture/imports.json")["imports"]
        self.assertIsNotNone(entry["removed_at"])
        self.assertEqual(entry["migration_failure"], "ValueError: template_changed:body")

    def test_a_replace_whose_imports_cannot_be_rebuilt_keeps_the_package_that_holds_them(self):
        import outfit_tool
        library, previous = self.installed_with_an_outfit()
        newer = published(self.root / "newer", "1.0.1", "fixture-v2")
        with mock.patch.object(outfit_tool, "graft", side_effect=OSError(28, "No space left on device")), \
                self.assertRaises(OSError):
            library.install(newer, replace=True)
        self.assertEqual(library.package("fixture").root, previous)
        self.assertIn("mod_a", [a["id"] for a in read_json(previous / "runtime/pack.json")["appearances"]])
        [entry] = read_json(library.root / "outfit-imports/fixture/imports.json")["imports"]
        self.assertIsNone(entry["removed_at"])

    def test_a_malformed_import_record_is_named_and_marked_not_raised(self):
        import outfit_tool
        library, _ = self.installed_with_an_outfit()
        newer = published(self.root / "newer", "1.0.1", "fixture-v2")
        with mock.patch.object(outfit_tool, "graft", side_effect=KeyError("draws")):
            _, lost = library.install(newer, replace=True)
        self.assertEqual(lost, ["雨衣"])
        self.assertEqual(library.package("fixture").sha256, Package(newer).sha256)

    def test_a_replace_never_deletes_through_a_linked_package_directory(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        generation = library.root / "packages/fixture/1.0.0"
        outside = self.root / "outside"; generation.rename(outside); generation.symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(PackageError, "runtime_symlink"):
            library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True)
        self.assertTrue((outside / "character.json").is_file())

    def test_a_reinstall_with_replace_writes_the_files_again(self):
        library = Library(self.root / "library")
        source = published(self.root / "base"); library.install(source)
        (source / "ui/head.png").write_bytes(b"new head")
        self.assertEqual(library.check(source)["relation"], "same")
        library.install(source)
        self.assertNotEqual((library.package("fixture").root / "ui/head.png").read_bytes(), b"new head")
        library.install(source, replace=True)
        self.assertEqual((library.package("fixture").root / "ui/head.png").read_bytes(), b"new head")
        self.assertEqual(len(list((library.root / "packages/fixture").iterdir())), 1)

    def test_a_voice_model_file_outside_the_package_is_refused(self):
        for name in ("../../victim.gguf", "/abs/victim.gguf"):
            with self.subTest(name=name):
                root = self.root / str(abs(hash(name))); fixture(root, voice=True)
                doc = read_json(root / "character.json")
                doc["components"]["voice"]["model"] = dict(engine="gsv-gguf", variant="v5turbo", languages=dict(
                    zh=dict(ar=dict(file=name), reference=dict(file="voice/ref.wav", text="你好"))))
                write_json(root / "character.json", doc)
                with self.assertRaisesRegex(PackageError, "escaping_path"):
                    Package(root)

    def test_a_voice_model_of_an_unknown_variant_leaves_the_character_usable_without_a_local_voice(self):
        root = self.root / "v9"; fixture(root, voice=True)
        doc = read_json(root / "character.json")
        doc["components"]["voice"]["model"] = dict(engine="gsv-gguf", variant="v9", languages=dict(
            zh=dict(ar=dict(file="voice/ar.gguf"), reference=dict(file="voice/ref.wav", text="你好"))))
        write_json(root / "character.json", doc)
        (root / "voice").mkdir(); (root / "voice/ar.gguf").write_bytes(b"ar"); (root / "voice/ref.wav").write_bytes(b"ref")
        library = Library(self.root / "library"); library.install(root)
        package = library.package("fixture")
        self.assertEqual((package.voice_enabled, package.voice_model_usable), (True, False))
        self.assertEqual(package.voice_files, {"voice/ar.gguf", "voice/ref.wav"}, "export still leaves the model out")

    def test_a_render_entry_missing_a_field_the_renderer_reads_is_refused(self):
        library = Library(self.root / "library")
        for field in ("lighting", "default_clip"):
            with self.subTest(field=field):
                root = self.root / field; fixture(root)
                bundle = read_json(root / "runtime/bundle.json"); del bundle["characters"][0][field]
                write_json(root / "runtime/bundle.json", bundle)
                with self.assertRaisesRegex(PackageError, "invalid_native_entry: " + field):
                    library.install(root)

    def test_a_package_whose_shared_scene_differs_is_refused(self):
        library = Library(self.root / "library")
        library.install(self.scene_fixture("one", {"objects": ["lamp"]}))
        library.install(self.scene_fixture("two", {"objects": ["lamp"]}))
        with self.assertRaisesRegex(PackageError, "shared_scene_identity_mismatch"):
            library.install(self.scene_fixture("three", {"objects": ["chair"]}))
        self.assertEqual([e["id"] for e in library.snapshot()["characters"]], ["one", "two"])

    def scene_fixture(self, cid, scene):
        fixture(self.root / cid, cid, scene=scene); return self.root / cid

    def test_a_catalog_naming_a_render_bundle_outside_the_library_has_none(self):
        from brain import characters
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        catalog = read_json(library.root / "current.json")
        outside = self.root / "outside.json"
        shutil.copyfile(library.root / catalog["native_bundle"]["file"], outside)
        for name in ("../outside.json", str(outside)):
            with self.subTest(name=name):
                write_json(library.root / "current.json", dict(catalog, native_bundle=dict(file=name)))
                self.assertNotIn("native_bundle", library.snapshot())
                repository = characters.Repository(library.root / "current.json", isolate_damage=True)
                self.assertEqual(repository.ids(), ["fixture"])
                self.assertNotIn(outside, [path.resolve() for path in repository._verified[0]])

    def exported(self):
        from character_library import export_package
        source = published(self.root / "base"); output = self.root / "fixture.endfield-character"
        export_package(source, output)
        return output

    def test_an_archive_with_two_files_of_one_name_is_refused(self):
        import zipfile
        archive = self.exported()
        with zipfile.ZipFile(archive, "a") as zipped: zipped.writestr("UI/Head.png", b"other head")
        library = Library(self.root / "library")
        with self.assertRaisesRegex(PackageError, "duplicate_archive_member: UI/Head.png"):
            library.import_path(archive)
        self.assertEqual(library.snapshot()["characters"], [])

    def test_an_archive_larger_than_the_free_disk_space_writes_nothing(self):
        import errno
        archive = self.exported()
        library = Library(self.root / "library")
        with mock.patch("character_library.shutil.disk_usage", return_value=shutil._ntuple_diskusage(10**9, 10**9 - 100, 100)), \
                mock.patch("character_library.zipfile.ZipFile.extract", side_effect=AssertionError("extracted")):
            with self.assertRaises(OSError) as caught: library.import_path(archive)
        self.assertEqual(caught.exception.errno, errno.ENOSPC)

    def test_a_seed_without_a_voice_keeps_the_voice_the_user_installed(self):
        from distribution_seed import merge_seed
        from resource_store import digest
        source = self.root / "voiced"; fixture(source, voice=True)
        doc = read_json(source / "character.json")
        doc["components"]["voice"]["model"] = dict(engine="gsv-gguf", variant="v5turbo", languages=dict(
            zh=dict(ar=dict(file="voice/ar.gguf"), reference=dict(file="voice/ref.wav", text="你好"))))
        write_json(source / "character.json", doc)
        (source / "voice").mkdir(); (source / "voice/ar.gguf").write_bytes(b"ar"); (source / "voice/ref.wav").write_bytes(b"ref")
        existing = Library(self.root / "existing"); existing.install(source)
        seed = Library(self.root / "seed"); seed.install(published(self.root / "newer", "1.0.1", "fixture-v2"))
        catalog = existing.root / "current.json"
        merge_seed(seed.root / "current.json", "2", catalog, digest(catalog), self.root / "merged")
        package = Library(self.root / "merged").package("fixture")
        self.assertEqual(package.version, "1.0.1")
        self.assertEqual(package.components["voice"], doc["components"]["voice"])
        self.assertEqual({name: (package.root / name).read_bytes() for name in package.voice_files},
                         {"voice/ar.gguf": b"ar", "voice/ref.wav": b"ref"})

    def test_prune_keeps_the_replaced_package_until_its_imports_are_rebuilt(self):
        import distribution_seed
        library = Library(self.root / "character-libraries" / "main")
        base = published(self.root / "base"); library.install(base)
        library.upgrade(local(base, self.root / "local", lambda root: with_imported(root, "mod_a")).root)
        write_json(library.root / "outfit-imports/fixture/imports.json", {"imports": [{"appearance": "mod_a", "name": "雨衣", "removed_at": None}]})
        previous = library.package("fixture").root
        seen = []
        def reapply(target, base, donor, work):
            Library.prune(library.root / "current.json", seen.append)
            seen.append(previous.exists()); return []
        with mock.patch.object(distribution_seed, "reapply", reapply):
            library.install(published(self.root / "newer", "1.0.1", "fixture-v2"), replace=True)
        self.assertEqual(seen, [True])
        self.assertFalse(previous.exists())
        self.assertEqual(Library.prune(library.root / "current.json", seen.append), "pruned")
        self.assertEqual([p.name for p in (library.root / "packages/fixture").iterdir()], ["1.0.1"])

if __name__ == "__main__": unittest.main()
