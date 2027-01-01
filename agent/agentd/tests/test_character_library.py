"""Character package helpers other tests build fixtures with, and the library of package files with their overlays."""
import contextlib
import io
import json
import os
import subprocess
from pathlib import Path, PureWindowsPath
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_library import (SUFFIX, Library, Package, PackageError, container, export_package,
                               package_failure, read_json, relative, write_json)
from brain.characters import Repository
import package_format
from support import pack

PROTOCOL = Path(__file__).resolve().parents[3] / "protocol/character-library/fixtures"


def fixture(root, cid="fixture", voice=False, weapon=False):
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
    native = blob("bundle.json", dict(format=package_format.VERSION, default_clip="idle", presentation=pack, actor_archive=archive,
        source=source, library=library, graph=graph, lighting=lighting))
    doc = dict(schema="endfield-character-definition", schema_version=1, game="arknights_endfield",
        id=cid, version="1.0.0", source_identity=dict(character_id="chr_9999_" + cid, snapshot="fixture-v1"),
        display=dict(name={"zh-Hans": cid}), aliases=[], components=dict(
            render=dict(native_bundle=native), persona=dict(card=card, lore=lore), game_data=game, ui=dict(head=head)),
        capabilities=["render.default", "motion.idle", "motion.preview", "persona.dialogue", "game_data.basic", "ui.assets"])
    if voice: doc["components"]["voice"] = dict(character=cid, language="zh")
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


def published(root, version="1.0.0", snapshot="fixture-v1", voice=False):
    """The package file of fixture at version, its character.json told apart by its source snapshot; voice adds a
    voice component with a reference clip, beside the AR that packages made before this format carry."""
    fixture(root, voice=voice)
    doc = read_json(root / "character.json")
    doc["version"] = version; doc["source_identity"]["snapshot"] = snapshot
    if voice:
        doc["components"]["voice"]["model"] = dict(languages=dict(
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


def tool_call(module, *args):
    """tool_command without a process of its own, for a test of what the tool does."""
    with mock.patch.object(sys, "argv", [module.__name__ + ".py", *map(str, args)]), \
            contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as errors:
        code = module.main()
    return subprocess.CompletedProcess(sys.argv, code, out.getvalue(), errors.getvalue())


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

    def moves_refused(self, refused):
        """Every move of a file or folder raises Windows' refusal while refused(source, target)."""
        def moving(real):
            def move(source, target):
                if refused(Path(source), Path(target)): raise PermissionError(13, "Access is denied", str(source), 5, str(target))
                return real(source, target)
            return move
        stack = contextlib.ExitStack()
        for name in ("rename", "replace"): stack.enter_context(mock.patch.object(os, name, moving(getattr(os, name))))
        stack.enter_context(mock.patch("fsutil.time.sleep"))
        return stack

    def test_a_scanner_that_holds_each_new_file_for_a_moment_does_not_stop_an_install(self):
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base", voice=True))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        tried = {}
        def held(source, target):
            tried[target] = tried.get(target, 0) + 1
            return tried[target] < 3
        with self.moves_refused(held): library.install(published(self.root / "next", "1.0.1", voice=True), replace=True)
        self.assertEqual(library.package("fixture").version, "1.0.1")
        self.assertIn("1.0.1.acchar", {target.name for target in tried})

    def test_a_held_file_and_a_denied_one_are_told_apart_with_the_system_s_code_and_the_file(self):
        folder = self.root / "角色"; folder.mkdir(); file = folder / "a.acchar"; file.write_bytes(b"x")
        def refusal(act):
            with self.assertRaises(PermissionError) as raised: act()
            code, detail = package_failure(raised.exception)
            self.assertIn(f"'{folder if act is moved else file}'", detail)
            self.assertRegex(detail, r"^\[(WinError|Errno) \d+\] ")
            return code
        def moved(): os.replace(folder, self.root / "moved")
        if sys.platform == "win32":
            import _winapi
            with file.open("rb"): self.assertEqual(refusal(moved), "file_in_use")
            for shared, act in ((0, file.read_bytes), (1, lambda: file.write_bytes(b""))):  # 1: others may read
                other = _winapi.CreateFile(str(file), _winapi.GENERIC_READ, shared, 0, _winapi.OPEN_EXISTING, 0, 0)
                try: self.assertEqual(refusal(act), "file_in_use")
                finally: _winapi.CloseHandle(other)
            subprocess.run(["icacls", str(file), "/deny", "*S-1-1-0:(RD)"], check=True, capture_output=True)
            try: self.assertEqual(refusal(file.read_bytes), "file_access_denied")
            finally: subprocess.run(["icacls", str(file), "/remove:d", "*S-1-1-0"], check=True, capture_output=True)
        else:
            file.chmod(0)
            self.assertEqual(refusal(file.read_bytes), "file_access_denied")
        denied = mock.Mock(spec=Path, read_bytes=mock.Mock(side_effect=PermissionError(13, "denied", str(file))))
        with self.assertRaises(PackageError) as raised: read_json(denied)
        self.assertEqual(package_failure(raised.exception)[0], "file_access_denied")

    def test_an_overlay_that_cannot_be_renamed_into_place_leaves_the_one_before(self):
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base"))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        late = imported_overlay(library.package("fixture"), self.root / "late", "mod_b")
        with self.moves_refused(lambda source, target: source.name == "copied"), self.assertRaises(PermissionError):
            library.publish_overlay("fixture", late)
        appearances = lambda: [a["id"] for a in read_json(library.package("fixture").root / "presentation.json")["appearances"]]
        self.assertIn("mod_a", appearances())
        self.assertEqual(Library.prune(library.root / "current.json", self.fail), "pruned")
        self.assertIn("mod_a", appearances())

    def test_a_change_to_one_character_keeps_a_damaged_neighbour_as_it_is(self):
        library = Library(self.root / "character-libraries" / "main")
        for cid in ("aide", "second"):
            text_fixture(self.root / cid, cid)
            library.install(pack(self.root / cid))
        library.install(published(self.root / "base"))
        catalog = read_json(library.root / "current.json")
        row = next(entry for entry in catalog["characters"] if entry["id"] == "aide")
        row["note"] = "from another build"
        write_json(library.root / "current.json", catalog)
        (library.root / row["package"]).write_bytes(b"damaged")
        rows = lambda: {entry["id"]: entry for entry in read_json(library.root / "current.json")["characters"]}  # noqa: E731
        opened, load = [], Library.load_entry
        with mock.patch.object(Library, "load_entry", lambda self, entry: (opened.append(entry["id"]), load(self, entry))[1]):
            library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        self.assertEqual(set(opened), {"fixture"})
        self.assertEqual(rows()["aide"], row)
        library.remove("second")
        self.assertEqual((sorted(rows()), rows()["aide"]), (["aide", "fixture"], row))
        library.install(published(self.root / "next", "1.0.1"), replace=True)
        self.assertEqual((rows()["fixture"]["version"], rows()["aide"]), ("1.0.1", row))

    def test_prune_deletes_what_the_catalog_does_not_name(self):
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "voiced", voice=True))
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        root = library.root
        left = ["packages/fixture/0.9.0.acchar", "packages/fixture/0.9.0.unpacked/voice/zh/ar.gguf",
                "packages/fixture/.import-k2j4x8qa.tmp", "packages/fixture/.import-p0q1r2s3.tmp/voice/zh/ar.gguf",
                "packages/gone/1.0.0.acchar", "user/fixture/0.9.0/presentation.json",
                "user/fixture/.import-a1b2c3d4.tmp/presentation.json", "user/gone/1.0.0/presentation.json",
                "user/gone/imports/outfit/imports.json", "user/fixture/imports/motion/imports.json"]
        for name in left:
            (root / name).parent.mkdir(parents=True, exist_ok=True); (root / name).write_bytes(b'{"imports": []}')
        self.assertEqual(Library.prune(root / "current.json", self.fail), "pruned")
        self.assertEqual([p for p in tree(root) if p.startswith(("packages/", "user/")) and (root / p).is_file()],
                         ["packages/fixture/1.0.0.acchar", "packages/fixture/1.0.0.unpacked/voice/zh/ar.gguf",
                          "packages/fixture/1.0.0.unpacked/voice/zh/reference-1.wav", "user/fixture/1.0.0/presentation.json",
                          "user/fixture/imports/motion/imports.json", "user/gone/imports/outfit/imports.json"])
        self.assertEqual(sorted(p.name for p in (root / "packages").iterdir()), ["fixture"])
        self.assertEqual(sorted(p.name for p in (root / "user/gone").iterdir()), ["imports"])

    def test_an_install_whose_catalog_directory_does_not_sync_is_done_and_keeps_the_file_before_it(self):
        library = Library(self.root / "library"); library.install(published(self.root / "one"))
        before = library.package("fixture").path
        def sync(path):
            if path == library.root: raise OSError(5, "Input/output error")
        with mock.patch("character_library.sync_directory", sync), contextlib.redirect_stderr(io.StringIO()) as said:
            snapshot = library.install(published(self.root / "two", version="1.1.0"), replace=True)[0]
        self.assertEqual((snapshot, library.package("fixture").version), ({key: value for key, value in library.snapshot().items() if key != "unread"}, "1.1.0"))
        self.assertIn("Input/output error", said.getvalue())
        self.assertTrue(before.exists(), "a crash can bring back the catalog that names it")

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

    def test_a_replaced_overlay_that_cannot_be_deleted_never_comes_back(self):
        import os
        library = Library(self.root / "character-libraries" / "main")
        library.install(published(self.root / "base"))
        user, unlink = library.root / "user/fixture", os.unlink
        appearances = lambda: [a["id"] for a in read_json(library.package("fixture").root / "presentation.json")["appearances"]]
        cleared = self.root / "cleared"; cleared.mkdir()
        def publish(name):
            library.publish_overlay("fixture", imported_overlay(Package(library.package("fixture").path), self.root / name, name))
            return {path.stat().st_ino for path in user.rglob("*") if path.is_file()}
        for change in (lambda: publish("mod_b"), lambda: library.install(self.root / "base.acchar", replace=True)):
            mapped = publish("mod_a")
            def refused(path, *args, dir_fd=None, **options):
                # Windows deletes no file a renderer maps.
                if os.stat(path, dir_fd=dir_fd, follow_symlinks=False).st_ino in mapped: raise PermissionError(13, "Access is denied")
                return unlink(path, *args, dir_fd=dir_fd, **options)
            with self.subTest(change=change), mock.patch("os.unlink", refused):
                change()
                Library.prune(library.root / "current.json", lambda line: None)
                self.assertNotIn("mod_a", appearances())
                library.publish_overlay("fixture", cleared)
                Library.prune(library.root / "current.json", lambda line: None)
                self.assertEqual(appearances(), ["default"])
            Library.prune(library.root / "current.json", self.fail)
            self.assertEqual([*user.glob(".import-*")], [])

    def test_export_copies_the_file_or_writes_the_merged_entries_with_her_voice(self):
        library = Library(self.root / "library")
        source = published(self.root / "base"); library.install(source)
        plain = self.root / "plain" / ("fixture" + SUFFIX)
        export_package(library.package("fixture"), plain, {})
        self.assertEqual(plain.read_bytes(), source.read_bytes())
        voiced = published(self.root / "voiced", "1.0.1", voice=True); library.install(voiced, replace=True)
        library.publish_overlay("fixture", imported_overlay(library.package("fixture"), self.root / "stage", "mod_a"))
        merged = self.root / "merged" / ("fixture" + SUFFIX)
        export_package(library.package("fixture"), merged, {})
        exported = Package(merged)
        self.assertEqual((exported.version, exported.voice_references), ("1.0.1", Package(voiced).voice_references))
        self.assertIn("mod_a", [a["id"] for a in read_json(exported.root / "presentation.json")["appearances"]])
        self.assertEqual([exported.root.joinpath(r["file"]).read_bytes() for r in exported.voice_references["zh"]], [b"ref"])

    def test_an_overlay_takes_in_no_file_from_behind_a_linked_directory(self):
        library = Library(self.root / "library"); library.install(published(self.root / "base"))
        (self.root / "elsewhere").mkdir(); (self.root / "elsewhere/letter.txt").write_bytes(b"letter")
        stage = imported_overlay(library.package("fixture"), self.root / "stage", "mod_a")
        try: (stage / "linked").symlink_to(self.root / "elsewhere", target_is_directory=True)
        except OSError as error: self.skipTest(str(error))  # Windows lets only some accounts make links
        with self.assertRaisesRegex(PackageError, "invalid_overlay_entry: linked"): library.publish_overlay("fixture", stage)
        self.assertFalse(library.package("fixture").has_overlay())

    def test_an_outfit_built_before_another_publish_is_refused_and_the_other_overlay_stays(self):
        import outfit_tool
        library = Library(self.root / "library"); library.install(published(self.root / "base"))
        def build(staged):
            imported_overlay(staged, staged.overlay, "mod_a")
            # A motion import publishes while the outfit is built.
            stage = self.root / "motion"; (stage / "provenance").mkdir(parents=True)
            write_json(stage / "provenance/vmd-dance.json", {"action": "mmd_dance"})
            library.publish_overlay("fixture", stage, built_from=library.package("fixture").stamp)
        with self.assertRaisesRegex(PackageError, "upgrade_base_changed"), library.staging() as stages, \
                outfit_tool.publishing(library, library.package("fixture"), stages) as (staged, _): build(staged)
        self.assertTrue((library.package("fixture").root / "provenance/vmd-dance.json").is_file())

    def test_an_install_replaces_only_the_package_its_check_showed(self):
        library = Library(self.root / "library"); library.install(published(self.root / "base"))
        newer = published(self.root / "newer", "1.0.2"); shown = library.check(newer)["installed_package"]
        library.install(published(self.root / "meanwhile", "1.0.1"), replace=True)
        with self.assertRaisesRegex(PackageError, "upgrade_base_changed"): library.install(newer, replace=True, expect_installed=shown)
        self.assertEqual(library.package("fixture").version, "1.0.1")
        library.install(newer, replace=True, expect_installed=library.check(newer)["installed_package"])
        self.assertEqual(library.package("fixture").version, "1.0.2")
        # The name of a removed package's file is free again.
        shown = library.check(newer)["installed_package"]; library.remove("fixture")
        library.install(published(self.root / "namesake", "1.0.2", snapshot="another"))
        self.assertEqual(library.package("fixture").path.name, "1.0.2.acchar")
        with self.assertRaisesRegex(PackageError, "upgrade_base_changed"): library.install(newer, replace=True, expect_installed=shown)

    def test_a_denied_package_stat_leaves_other_names_available_and_retries(self):
        library = Library(self.root / "library")
        for cid in ("aide", "second"):
            text_fixture(self.root / cid, cid)
            library.install(pack(self.root / cid))
        characters = Repository(library.root / "current.json")
        package = characters.package("second")
        stat = Path.stat

        def denied(path, **options):
            if path == held:
                raise PermissionError(13, "Access is denied")
            return stat(path, **options)

        for held in (package.path, package.overlay):
            with self.subTest(held=held), mock.patch.object(Path, "stat", denied):
                self.assertEqual(characters.names(), ["aide"])
                self.assertEqual(characters.refusal("second")["code"], "file_access_denied")
                self.assertEqual(characters.damaged(), [])
            self.assertEqual(characters.names(), ["aide", "second"])

    def test_lore_without_a_primary_key_leaves_the_other_topics_usable(self):
        from brain.provider import Mouth
        root = self.root / "aide"
        text_fixture(root)
        entry = dict(id="home", tier="official", keys=["home"], text="Here")
        write_json(root / "persona/lore.json", dict(budget_tokens=500, entries=[
            dict(entry, id="missing", keys=[], aliases=["elsewhere"]), entry]))
        package = Package(pack(root))
        mouth = Mouth(package.resolve(package.lore_ref))
        self.assertEqual([e["keys"][0] for e in mouth.lore.entries], ["home"])
        self.assertEqual([e["id"] for e in mouth.pick_lore("home or elsewhere")], ["home"])

    def test_her_taste_comes_with_her_game_data_and_a_character_without_it_has_none(self):
        fixture(self.root / "hers"); fixture(self.root / "without"); text_fixture(self.root / "own")
        profile, taste = self.root / "hers/game-data/profile.json", {"picks": ["harbour"], "topics": ["life"]}
        write_json(profile, {**read_json(profile), "taste": taste})
        self.assertEqual([Package(pack(self.root / name)).taste() for name in ("hers", "without", "own")], [taste, None, None])

    def test_reinstalling_between_two_turns_gives_the_second_turn_the_new_character(self):
        library = Library(self.root / "library")
        characters = Repository(library.root / "current.json")
        for style in ("brief", "talkative"):
            root = self.root / style
            text_fixture(root, personality=style)
            library.install(pack(root))
            self.assertEqual(characters.load_card("aide")["personality"], style)
            library.remove("aide")

    def test_a_line_that_does_not_read_is_left_out_and_she_stays(self):
        good = {"zh-Hans": "早。"}
        for name, lines, kept in (("entry", {"morning": [good, {"zh-Hans": ""}, "早", {"xx": "早"}], "night": good}, {"morning": [good]}),
                                  ("whole", [good], {})):
            with self.subTest(name):
                root = self.root / name
                text_fixture(root)
                write_json(root / "persona/card.json", read_json(root / "persona/card.json") | {"lines": lines})
                library = Library(self.root / f"library-{name}"); library.install(pack(root))
                with self.assertLogs("brain.characters", "WARNING"):
                    self.assertEqual(Repository(library.root / "current.json").load_card("aide")["lines"], kept)

    def test_a_package_whose_card_makes_no_prompt_does_not_open(self):
        for change in ({"tone_rules": None}, {"user_title": ""}, {"knowledge": {}}, {"i18n": {"en": {"name": 1}}},
                       {"temper": {"energy": .31}}):
            with self.subTest(change):
                root = self.root / next(iter(change))
                text_fixture(root)
                card = read_json(root / "persona/card.json") | change
                write_json(root / "persona/card.json", {k: v for k, v in card.items() if v is not None})
                with self.assertRaisesRegex(PackageError, "invalid_persona_or_lore"):
                    Package(pack(root))

    def test_a_package_rejects_non_string_catchphrases_in_the_card_and_translations(self):
        root = self.root / "aide"
        text_fixture(root)
        path = root / "persona/card.json"
        card = read_json(path)
        for phrase, when in ((None, "greeting"), ("Hello", 1)):
            entry = {"catchphrases": [{"phrase": phrase, "when": when}]}
            for change in (entry, {"i18n": {"en": entry}}):
                with self.subTest(change):
                    write_json(path, card | change)
                    with self.assertRaisesRegex(PackageError, "catchphrases"):
                        Package(pack(root))

    def test_the_protocol_package_and_installed_library_open_the_same_persona(self):
        packed = Package(pack(PROTOCOL / "package", self.root / ("fixture" + SUFFIX)))
        installed = Library(PROTOCOL / "library").package(packed.id)
        self.assertEqual(installed.card(), packed.card())
        self.assertIsNone(Library(PROTOCOL / "empty-library").package(packed.id))
