"""What a package of an installed character does to the outfits, motions and switches the user added to the one before."""
import contextlib
import errno
import io
import itertools
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import outfit_tool
from brain.characters import Repository
from character_library import LAST, NEW, Library, export_package, package_failure, read_json, write_json
from motion_tool import content_module
from support import pack
from test_character_library import fixture, tool_command, tree

AGENTD = Path(__file__).resolve().parents[1]


def draw(mesh, file): return dict(mesh=mesh, pass_name="ForwardLit", queue=2000, resources=[dict(names=["_BaseMap"], file=file)])


def drawable(root, version, bones=2, looks=()):
    """The package file at version of a character with one mesh, body, of so many bones; looks: more rows of its appearances."""
    fixture(root, weapon=True)
    definition = read_json(root / "character.json")
    write_json(root / "character.json", dict(definition, version=version))
    write_json(root / "source/manifest.json", {"schema": "endfield-native-character-manifest-v1", "draws": [draw("body", "source/body.tex")]})
    write_json(root / "graph/frame-graph.json", {"schema": "metal-frame-graph-v1", "passes": [dict(id="ForwardLit", draws=[0])], "sampler_overrides": {},
                                                 "frame_inputs": dict(visible_draws=[0], state_overrides=[], overrides=[])})
    write_json(root / "animation/palette.json", {"meshes": [dict(mesh="body", bones=list(range(bones))), dict(mesh="weapon", appearances=["armed"])]})
    (root / "source/body.tex").write_bytes(b"body")
    shown = read_json(root / "presentation.json")
    write_json(root / "presentation.json", dict(shown, appearances=[*shown["appearances"], *looks]))
    return pack(root)


def wear(package, appearance="mod_a", name="雨衣", texture=b"cloth"):
    """What import_outfit writes into package's overlay."""
    d = outfit_tool.documents(package)
    clone, file, n = "outfit:%s/body" % appearance, "outfits/%s/cloth.tex" % appearance, len(d.source["draws"])
    d.source["draws"].append(draw(clone, file)); d.graph["passes"][0]["draws"].append(n); d.graph["frame_inputs"]["visible_draws"].append(n)
    d.palette["meshes"].append(dict(d.palette["meshes"][0], mesh=clone, appearances=[appearance]))
    d.pack["appearances"].append(dict(id=appearance, name=name, kind="imported", source=dict(format="efmi", folder="Rain", imported_at="2026-12-01")))
    (package.overlay / file).parent.mkdir(parents=True, exist_ok=True); (package.overlay / file).write_bytes(texture)
    write_json(package.overlay / ("provenance/outfit-%s.json" % appearance), dict(warnings=[]))
    outfit_tool.finish(d, package)


class CharacterUpdateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        # The importer makes any mod folder the outfit wear writes.
        importer = SimpleNamespace(is_eff=lambda source: False, efmi_mod=SimpleNamespace(load_mod=lambda source: SimpleNamespace(root=source, name=None)),
                                   import_outfit=self.imported)
        modules = mock.patch.object(outfit_tool, "content_module", lambda name: importer if name == "import_outfit" else content_module(name))
        modules.start(); self.addCleanup(modules.stop)
        # As the app's folder may be named.
        self.root = Path(temp.name) / "应用 数据"; self.root.mkdir()
        self.library = Library(self.root / "character-libraries" / "main")
        self.library.install(self.package("1.0.0"))
        self.index = self.library.import_index("fixture", "outfit")

    def package(self, version, **options):
        return drawable(self.root / ("source-%d" % len(list(self.root.iterdir()))), version, **options)

    def worn(self):
        """The imported appearances of the installed package, each read whole."""
        package = self.library.package("fixture")
        for file in outfit_tool.file_names(outfit_tool.documents(package).source): (package.root / file).read_bytes()
        return outfit_tool.imported(package)

    def records(self): return [(e["appearance"], e["name"], e["removed_at"]) for e in read_json(self.index)["imports"]]

    def dress(self, appearance="mod_a", folder="Rain"):
        with self.library.staging() as stages, \
                outfit_tool.publishing(self.library, self.library.package("fixture"), stages) as (staged, _): wear(staged, appearance)
        write_json(self.index, dict(imports=[dict(appearance=appearance, name="雨衣", folder=folder, created_at="2026-12-01", removed_at=None)]))

    def update(self, version, **options):
        _, left = self.library.install(self.package(version, **options), replace=True)
        return left

    def test_an_update_and_a_package_of_the_same_version_with_other_content_keep_the_outfit(self):
        self.dress()
        for version in ("1.0.1", "1.0.1", "1.0.0"):
            self.assertEqual((self.update(version), self.worn(), self.records()), ([], ["mod_a"], [("mod_a", "雨衣", None)]))
        self.assertEqual([p for p in tree(self.library.root / "user/fixture") if "/" not in p], ["1.0.0", "imports"])

    def test_an_update_keeps_an_outfit_her_package_came_with_or_says_that_it_cannot(self):
        self.dress(); shared = self.root / "shared.acchar"
        export_package(self.library.package("fixture"), shared, {})
        for bones, left in ((2, []), (3, ["雨衣"])):
            with self.subTest(bones=bones):
                self.library = Library(self.root / ("other-%d" % bones)); self.library.install(shared)
                update = self.package("1.0.1", bones=bones)
                told = self.library.check(update)
                self.assertEqual(([row["name"] for row in told["outfits_left"]], told["installed_imports"]["outfits"]), (left, 1))
                # The folder the user chooses for it, before or after the update.
                if left: self.assertEqual(self.run_tool("import", "--appearance", "mod_a", "--source", self.mod("a"))["appearance"], dict(id="mod_a", name="雨衣"))
                self.assertEqual((self.library.install(update, replace=True)[1], self.worn()), ([], ["mod_a"]))

    def test_an_outfit_her_package_came_with_outlives_an_update_whose_records_are_not_written(self):
        self.dress(); shared = self.root / "shared.acchar"
        export_package(self.library.package("fixture"), shared, {})
        for file in ("imports.json", "current.json"):
            with self.subTest(file=file):
                self.library = Library(self.root / ("full-" + file)); self.library.install(shared)
                self.index = self.library.import_index("fixture", "outfit")
                self.dress("mod_b", "Snow")
                before, move = self.content(), os.replace
                def full(source, target):
                    if Path(target).name == file: raise OSError(errno.ENOSPC, "No space left on device")
                    move(source, target)
                with mock.patch("os.replace", full), self.assertRaises(OSError): self.update("1.0.1", bones=3)
                self.library._prune_locked(self.fail)
                self.assertEqual(self.content(), before)
                self.update("1.0.2")
                self.assertCountEqual(self.worn(), ["mod_a", "mod_b"])

    def test_an_outfit_that_waits_outlives_a_package_that_comes_with_one_of_its_id(self):
        other = Library(self.root / "other"); other.install(self.package("1.0.2"))
        with other.staging() as stages, outfit_tool.publishing(other, other.package("fixture"), stages) as (staged, _): wear(staged, texture=b"theirs")
        shared = self.root / "shared.acchar"; export_package(other.package("fixture"), shared, {})
        self.dress(); self.assertEqual(self.update("1.0.1", bones=3), ["雨衣"])
        kept = outfit_tool.made_dir(self.library, "fixture", "mod_a"); before = tree(kept); self.assertIn("entry.json", before)
        self.library.install(shared, replace=True)
        self.assertEqual((self.worn(), tree(kept)), (["mod_a"], before))
        # The packages after it take the user's, or leave it waiting.
        refused = self.package("1.0.3", bones=3)
        self.assertEqual([row["name"] for row in self.library.check(refused)["outfits_left"]], ["雨衣"])
        self.assertEqual((self.library.install(refused, replace=True)[1], self.worn(), tree(kept)), (["雨衣"], [], before))
        self.library.install(shared, replace=True)
        self.assertEqual((self.update("1.0.4"), self.worn(), kept.exists()), ([], ["mod_a"], False))
        self.assertEqual((self.library.package("fixture").root / "outfits/mod_a/cloth.tex").read_bytes(), b"cloth")

    def test_an_outfit_s_swinging_bones_go_and_come_with_it(self):
        def boned(version, bones=2):
            root = self.package(version, bones=bones).with_suffix("")
            write_json(root / "actor/manifest.json", dict(read_json(root / "actor/manifest.json"), rig=dict(file="actor/rig.json")))
            write_json(root / "actor/rig.json", dict(nodes=[dict(index=0, parent=-1, path="Root", source_id="1", gltf_node_index=0)]))
            write_json(root / "interaction/actor-cloth.json", dict(teams=[], colliders=[]))
            return pack(root)
        def swinging():
            root = self.library.package("fixture").root
            return [n["source_id"] for n in read_json(root / "actor/rig.json")["nodes"][1:]], [t["name"] for t in read_json(root / "interaction/actor-cloth.json")["teams"]]
        skirt = (["outfit:mod_a/7"], ["mod_a_Skirt_0"])
        self.library.install(boned("1.0.1"), replace=True)
        with self.library.staging() as stages, outfit_tool.publishing(self.library, self.library.package("fixture"), stages) as (staged, _):
            wear(staged)
            write_json(staged.overlay / "actor/rig.json", dict(nodes=[*read_json(staged.root / "actor/rig.json")["nodes"],
                       dict(index=1, parent=0, path="Root/mod_a_7", source_id="outfit:mod_a/7", gltf_node_index=1)]))
            write_json(staged.overlay / "interaction/actor-cloth.json", dict(colliders=[dict(name="outfit:mod_a/leftUpperLeg_0")],
                       teams=[dict(name="mod_a_Skirt_0", rootBones=["mod_a_7"], collider=dict(colliders=[0]))]))
        write_json(self.index, dict(imports=[dict(appearance="mod_a", name="雨衣", folder="Rain", created_at="2026-12-01", removed_at=None)]))
        for version, bones, left in (("1.0.2", 2, []), ("1.0.3", 3, ["雨衣"]), ("1.0.4", 2, [])):
            with self.subTest(version):
                self.assertEqual((self.library.install(boned(version, bones), replace=True)[1], swinging()), (left, ([], []) if left else skirt))
        self.assertTrue(self.run_tool("remove", "--appearance", "mod_a")["ok"])
        self.assertEqual(swinging(), ([], []))

    def looks(self): return [row["id"] for row in read_json(self.library.package("fixture").root / "presentation.json")["appearances"]]

    def test_a_package_of_the_same_version_is_taken_in_whole_under_the_outfit(self):
        self.dress()
        self.assertEqual((self.update("1.0.0", looks=[dict(id="new")]), self.looks()), ([], ["default", "armed", "new", "mod_a"]))
        self.assertEqual(self.update("1.0.0", bones=3), ["雨衣"])
        self.assertEqual(len(read_json(self.library.package("fixture").root / "animation/palette.json")["meshes"][0]["bones"]), 3)

    def test_an_outfit_a_version_cannot_take_waits_and_the_next_that_can_has_it_again(self):
        self.dress()
        self.assertEqual((self.update("1.0.1", bones=3), self.worn(), self.records()), (["雨衣"], [], [("mod_a", "雨衣", None)]))
        self.assertEqual((self.update("1.0.2", bones=4), self.worn(), self.records()), ([], [], [("mod_a", "雨衣", None)]))
        self.assertEqual((self.update("1.0.3"), self.worn(), self.records()), ([], ["mod_a"], [("mod_a", "雨衣", None)]))
        self.assertEqual(tree(self.index.parent), ["imports.json"])

    def test_an_outfit_without_its_import_report_waits_too_and_one_without_a_file_is_not_said_to_be_kept(self):
        self.dress()
        overlay = self.library.package("fixture").overlay
        (overlay / "provenance/outfit-mod_a.json").unlink()
        self.assertEqual((self.update("1.0.1", bones=3), self.update("1.0.2"), self.worn()), (["雨衣"], [], ["mod_a"]))
        (self.library.package("fixture").overlay / "outfits/mod_a/cloth.tex").unlink()
        self.assertEqual((self.update("1.0.3", bones=3), self.records()), (["雨衣"], [("mod_a", "雨衣", None)]))
        self.assertEqual((outfit_tool.unkept(self.library, "fixture"), tree(self.index.parent)), (["雨衣"], ["imports.json"]))

    def test_a_text_only_package_lets_the_outfit_wait(self):
        self.dress()
        root = self.package("1.0.1").with_suffix("")
        definition = read_json(root / "character.json"); definition["components"].pop("render"); write_json(root / "character.json", definition)
        self.assertEqual(self.library.install(pack(root), replace=True)[1], ["雨衣"])
        self.assertEqual((self.update("1.0.2"), self.worn()), ([], ["mod_a"]))

    def test_a_package_in_place_of_a_damaged_one_keeps_the_outfit(self):
        self.dress()
        for version in ("1.0.0", "1.0.1"):
            with self.subTest(version):
                [entry] = self.library.snapshot()["characters"]
                (self.library.root / entry["package"]).write_bytes(b"cut off")
                self.library.install(self.package(version, looks=[dict(id="new")]), replace=True)
                self.assertEqual((self.looks(), self.worn(), self.records()), (["default", "armed", "new", "mod_a"], ["mod_a"], [("mod_a", "雨衣", None)]))

    def interrupted(self, n, start=None, source=""):
        """Stop an update or undo just before its nth rename. False when the change finished first."""
        if start is not None:
            shutil.rmtree(self.library.root)
            shutil.copytree(start, self.library.root)
        result = subprocess.run([sys.executable, "-I", "-c", STOPPED, str(AGENTD), str(self.library.root), str(source), str(n)],
                                capture_output=True, text=True, encoding="utf-8")
        self.assertIn(result.returncode, (0, 9), result.stderr)
        if n == 1:
            self.assertEqual(result.returncode, 9, "no interruption exercised")
        return result.returncode == 9

    def test_an_update_without_room_or_stopped_anywhere_leaves_the_version_before_whole(self):
        self.assertTrue(self.run_tool("import", "--source", self.mod("A", b"original"))["ok"])
        index = read_json(self.index)
        texture = outfit_tool.source_dir(self.library, "fixture", "mod_a") / "cloth.dds"
        kept = tree(self.library.root)
        for version, where, step in ((v, *at) for v in ("1.0.0", "1.0.1") for at in ((outfit_tool, "carry"), (Library, "publish"))):
            with self.subTest(version, step=step):
                with mock.patch.object(where, step, side_effect=OSError(errno.ENOSPC, "No space left on device")), self.assertRaises(OSError):
                    self.update(version, looks=[dict(id="new")])
                self.assertEqual((self.looks(), self.worn(), tree(self.library.root)), (["default", "armed", "mod_a"], ["mod_a"], kept))
        # Start each cut at the same version, even after a cut past publication.
        start = shutil.copytree(self.library.root, self.root / "start")
        for version in ("1.0.0", "1.0.1"):
            source = self.package(version)
            for prune in (True, False):
                for n in itertools.count(1):
                    interrupted = self.interrupted(n, start, source)
                    if prune:
                        self.assertEqual(Library.prune(self.library.root / "current.json", self.fail), "pruned")
                    else:
                        self.assertEqual(self.library.install(source, replace=True)[1], [])
                    self.assertEqual((self.worn(), read_json(self.index), texture.read_bytes()), (["mod_a"], index, b"original"))
                    if not interrupted: break

    def run_tool(self, command, *args):
        argv = ["outfit_tool.py", command, "--library", str(self.library.root), "--character", "fixture", *map(str, args)]
        with mock.patch.object(sys, "argv", argv), \
                contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as errors:
            code = outfit_tool.main()
        return json.loads((errors if code else out).getvalue().splitlines()[-1])

    @staticmethod
    def imported(package, source, name=None, progress=None):
        appearance = "mod_" + source.name
        wear(package, appearance, name, (source / "cloth.dds").read_bytes())
        return dict(appearance=dict(id=appearance, name=name), source=dict(folder=source.name), warnings=[])

    def mod(self, folder, texture=b"cloth"):
        path = self.root / "下载" / folder; path.mkdir(parents=True); (path / "cloth.dds").write_bytes(texture)
        return path

    def test_an_outfit_is_made_again_from_the_folder_kept_with_it_and_deleting_it_deletes_the_folder(self):
        for folder in ("雨衣", "Rain Coat"): self.assertTrue(self.run_tool("import", "--source", self.mod(folder, folder.encode()))["ok"])
        shutil.rmtree(self.root / "下载")
        self.assertEqual((self.update("1.0.1", bones=3), self.worn()), ([], ["mod_outfit", "mod_rain_coat"]))
        self.assertEqual([(a, n) for a, n, _ in self.records()], [("mod_outfit", "雨衣"), ("mod_rain_coat", "Rain Coat")])
        self.assertTrue(self.run_tool("remove", "--appearance", "mod_outfit")["ok"])
        self.assertEqual(tree(self.index.parent), ["imports.json", "rain_coat", "rain_coat/cloth.dds"])

    def test_an_outfit_is_rebuilt_in_its_place_from_the_folder_kept_with_it_or_stays_as_it_was(self):
        for folder in ("Rain", "Snow"): self.assertTrue(self.run_tool("import", "--source", self.mod(folder, folder.encode()))["ok"])
        shutil.rmtree(self.root / "下载"); records = self.records()
        def cloth(): return [(self.library.package("fixture").root / ("outfits/mod_%s/cloth.tex" % name)).read_bytes() for name in ("rain", "snow")]
        (outfit_tool.source_dir(self.library, "fixture", "mod_rain") / "cloth.dds").write_bytes(b"made by a later version")
        self.assertEqual((self.run_tool("rebuild", "--appearance", "mod_rain")["ok"], self.worn(), self.records()), (True, ["mod_rain", "mod_snow"], records))
        self.assertEqual(cloth(), [b"made by a later version", b"Snow"])
        (outfit_tool.source_dir(self.library, "fixture", "mod_rain") / "cloth.dds").unlink()
        self.assertFalse(self.run_tool("rebuild", "--appearance", "mod_rain")["ok"])
        shutil.rmtree(outfit_tool.source_dir(self.library, "fixture", "mod_snow"))
        self.assertEqual(self.run_tool("rebuild", "--appearance", "mod_snow")["reason"], "no_source")
        self.assertEqual((self.worn(), cloth()), (["mod_rain", "mod_snow"], [b"made by a later version", b"Snow"]))

    def killed_again(self):
        """Make killed/main the library as an import of the outfit mod_rain again from the folder new leaves it, killed before its catalog."""
        def killed(library, *args, **more):
            shutil.copytree(self.library.root, self.root / "killed/main")
            raise OSError(errno.ENOSPC, "full")
        with mock.patch.object(Library, "publish", killed):
            self.assertFalse(self.run_tool("import", "--appearance", "mod_rain", "--source", self.root / "下载/new")["ok"])

    def test_an_outfit_imported_again_has_a_folder_whenever_it_stops(self):
        self.assertTrue(self.run_tool("import", "--source", self.mod("rain", b"old"))["ok"])
        fixture(self.root / "other", "other"); self.library.install(pack(self.root / "other"), undo=NEW)
        kept, revision, moved = outfit_tool.source_dir(self.library, "fixture", "mod_rain"), self.library.snapshot()["revision"], os.replace
        again = lambda: self.run_tool("import", "--appearance", "mod_rain", "--source", self.root / "下载/new")  # noqa: E731
        self.mod("new", b"new")
        held = lambda: ((kept / "cloth.dds").read_bytes(), self.library.snapshot()["revision"])  # noqa: E731

        def refused(source, target):
            if Path(target) == kept and (Path(source) / "cloth.dds").read_bytes() == b"new": raise OSError(errno.EIO, "no move")
            moved(source, target)
        with mock.patch("fsutil.os.replace", refused): self.assertFalse(again()["ok"])
        self.assertEqual(held(), (b"old", revision))

        self.killed_again()
        self.assertEqual(held(), (b"old", revision))
        for name, change in dict(undo=lambda left: left.undo(), removal=lambda left: left.remove("other")).items():
            with self.subTest(name):
                shutil.copytree(self.root / "killed/main", self.root / name / "main")
                left = Library(self.root / name / "main"); change(left)
                self.assertEqual((outfit_tool.source_dir(left, "fixture", "mod_rain") / "cloth.dds").read_bytes(), b"old")
        left = Library(self.root / "killed/main")
        left._prune_locked(self.fail)
        self.assertEqual(left.read_imports("fixture", "outfit"), read_json(self.index))
        self.assertEqual((outfit_tool.source_dir(left, "fixture", "mod_rain") / "cloth.dds").read_bytes(), b"old")
        self.assertEqual([path.name for path in (left.root / "user/fixture").glob(".import-*")], [])
        self.assertTrue(again()["ok"])
        self.assertEqual(held(), (b"new", revision + 1))
        self.assertEqual(tree(self.index.parent), ["imports.json", "rain", "rain/cloth.dds"])

    def with_rain_and_another(self):
        self.assertTrue(self.run_tool("import", "--source", self.mod("rain", b"old"))["ok"])
        fixture(self.root / "other", "other"); self.library.install(pack(self.root / "other"))
        self.mod("new", b"new")

    def test_a_new_overlay_held_open_during_rollback_leaves_the_old_outfit_and_records_for_the_next_change(self):
        self.with_rain_and_another()
        overlay, move = self.library.package("fixture").overlay, os.replace
        before = self.content()
        def held(source, target):
            if Path(source) == overlay and (overlay / "outfits/mod_new").exists(): raise PermissionError(13, "held")
            move(source, target)
        with mock.patch("os.replace", held), mock.patch("fsutil.time.sleep"), \
                mock.patch.object(Library, "publish", side_effect=OSError(errno.ENOSPC, "full")):
            self.assertFalse(self.run_tool("import", "--source", self.root / "下载/new")["ok"])
        self.library = Library(self.library.root)
        self.library._prune_locked(self.fail)
        self.assertEqual(self.content(), before)

    def test_an_unreadable_part_of_a_mod_never_replaces_the_source_needed_to_rebuild_it(self):
        self.with_rain_and_another()
        source, scan = self.root / "下载/new", os.scandir
        (source / "textures").mkdir()
        (source / "textures/body.dds").write_bytes(b"body")
        def denied(path):
            if str(path).endswith(os.path.join("new", "textures")): raise PermissionError(13, "held")
            return scan(path)
        with mock.patch("os.scandir", denied):
            self.assertFalse(self.run_tool("import", "--appearance", "mod_rain", "--source", source)["ok"])
        self.assertEqual((self.index.parent / "rain/cloth.dds").read_bytes(), b"old")

    def test_what_a_stopped_change_moved_out_stays_until_it_is_back_whatever_changes_meanwhile(self):
        self.with_rain_and_another(); self.killed_again(); self.mod("Straw")
        user = self.library.root / "user/fixture"; shutil.copytree(self.library.root, self.root / "overlay/main")
        aside = self.root / "overlay/main/user/fixture/.import-a1b2c3d4.tmp"; aside.mkdir()
        os.rename(aside.parent / "1.0.0", aside / "overlay")
        wanted, rename = {path: (user / path).read_bytes() for path in ("imports/outfit/rain/cloth.dds", "1.0.0/outfits/mod_rain/cloth.tex")}, os.rename

        def held(source, target):
            if ".import-" in str(source) and "user" in Path(source).parts: raise PermissionError(13, "held", str(source), 32)
            rename(source, target)
        changes = dict(killed=lambda: self.library.remove("other"), overlay=lambda: self.run_tool("import", "--source", self.root / "下载/Straw"))
        for (name, change), path in zip(changes.items(), wanted):
            with self.subTest(name):
                self.library = Library(self.root / name / "main")
                with mock.patch("os.rename", held), mock.patch("fsutil.replace", side_effect=PermissionError(13, "held")):
                    self.library._prune_locked(lambda line: None)
                    with contextlib.suppress(PermissionError): change()
                self.library._prune_locked(self.fail)
                self.assertEqual((self.library.root / "user/fixture" / path).read_bytes(), wanted[path])

    def test_the_folder_of_an_outfit_that_cannot_go_back_after_a_failed_import_comes_back_at_the_next_change(self):
        self.with_rain_and_another(); moved = os.replace
        kept = outfit_tool.source_dir(self.library, "fixture", "mod_rain")

        def held(source, target):
            if Path(target) == kept and (Path(source) / "cloth.dds").read_bytes() == b"old": raise OSError(errno.EIO, "no move")
            moved(source, target)
        with mock.patch("fsutil.os.replace", held), mock.patch.object(Library, "publish", side_effect=OSError(errno.ENOSPC, "full")):
            self.assertFalse(self.run_tool("import", "--appearance", "mod_rain", "--source", self.root / "下载/new")["ok"])
        self.library.remove("other")
        self.assertEqual((kept / "cloth.dds").read_bytes(), b"old")
        self.assertEqual([path.name for path in (self.library.root / "user/fixture").glob(".import-*")], [])

    def test_undoing_the_first_change_after_a_stopped_import_keeps_the_folder_of_the_outfit(self):
        self.with_rain_and_another(); self.killed_again()
        self.library = Library(self.root / "killed/main")
        self.assertTrue(self.run_tool("import", "--source", self.mod("Straw"))["ok"])
        self.library.undo()
        self.assertEqual((outfit_tool.source_dir(self.library, "fixture", "mod_rain") / "cloth.dds").read_bytes(), b"old")

    def test_an_outfit_a_stopped_change_moved_out_is_not_made_twice_when_it_is_imported_again(self):
        self.with_rain_and_another()
        user = self.library.root / "user/fixture"; aside = user / ".import-a1b2c3d4.tmp"; aside.mkdir()
        os.rename(user / "1.0.0", aside / "overlay")
        self.assertFalse(self.run_tool("import", "--appearance", "mod_rain", "--source", self.root / "下载/new")["made"])
        self.assertEqual(self.worn(), ["mod_rain"])

    def test_an_outfit_without_its_folder_is_made_when_the_user_chooses_it_and_no_other_takes_its_place(self):
        self.dress("mod_outfit", folder="雨衣")
        self.assertEqual(self.library.check(self.package("1.0.1"))["outfits_left"], [])
        before = tree(self.library.root)
        self.assertEqual(self.library.check(self.package("1.0.1", bones=3))["outfits_left"], [dict(id="mod_outfit", name="雨衣")])
        self.assertEqual(tree(self.library.root), before)
        self.assertEqual((self.update("1.0.1", bones=3), self.worn()), (["雨衣"], []))
        self.assertTrue(self.run_tool("import", "--source", self.mod("新衣", b"new"))["ok"])
        self.assertEqual(self.worn(), ["mod_outfit-2"])
        self.assertEqual(self.run_tool("import", "--appearance", "mod_outfit", "--source", self.root / "下载/新衣")["reason"], "duplicate_appearance")
        self.assertTrue(self.run_tool("import", "--appearance", "mod_outfit", "--source", self.mod("雨衣"))["ok"])
        self.assertEqual((self.worn(), self.records()[0]), (["mod_outfit-2", "mod_outfit"], ("mod_outfit", "雨衣", None)))
        self.assertEqual(tree(self.index.parent), ["imports.json", "outfit", "outfit-2", "outfit-2/cloth.dds", "outfit/cloth.dds"])

    def test_another_mod_from_a_folder_of_the_same_name_leaves_the_outfit_that_waits_alone(self):
        self.dress("mod_rain")
        self.assertEqual(self.update("1.0.1", bones=3), ["雨衣"])
        self.assertTrue(self.run_tool("import", "--source", self.mod("Rain", b"other"))["ok"])
        self.assertEqual((self.update("1.0.2"), self.worn()), ([], ["mod_rain", "mod_rain-2"]))
        self.assertEqual((self.library.package("fixture").root / "outfits/mod_rain/cloth.tex").read_bytes(), b"cloth")

    def zipped(self, name, files):
        path = self.root / name
        with zipfile.ZipFile(path, "w") as archive:
            for file, data in files.items(): archive.writestr(file, data)
        return path

    def test_a_zip_is_imported_as_its_folder_is_named_after_its_one_folder_or_itself_and_leaves_nothing_else(self):
        self.assertTrue(self.run_tool("import", "--source", self.mod("Rain Coat"))["ok"])
        package = self.library.package("fixture"); written = {name: (package.overlay / name).read_bytes() for name in tree(package.overlay) if (package.overlay / name).is_file()}
        self.assertTrue(self.run_tool("remove", "--appearance", "mod_rain_coat")["ok"])
        inside, bare = {"Rain Coat/mod.ini": b"", "Rain Coat/cloth.dds": b"cloth", "__MACOSX/._a": b""}, {"mod.ini": b"", "cloth.dds": b"cloth"}
        for name, files in (("download.zip", inside), ("Rain Coat.zip", bare)):
            self.assertEqual(self.run_tool("import", "--source", self.zipped(name, files))["appearance"], dict(id="mod_rain_coat", name="Rain Coat"))
            package = self.library.package("fixture")
            self.assertEqual({name: (package.overlay / name).read_bytes() for name in tree(package.overlay) if (package.overlay / name).is_file()}, written)
            self.assertEqual(tree(self.index.parent), ["imports.json", "rain_coat", "rain_coat/cloth.dds", "rain_coat/mod.ini"])
            self.assertFalse((self.library.root / ".stage").exists())
            self.assertTrue(self.run_tool("remove", "--appearance", "mod_rain_coat")["ok"])

    def test_a_mod_is_the_same_by_its_content_and_any_other_of_its_folders_name_stands_beside_it(self):
        def imported(name, ini, cloth): return self.run_tool("import", "--source", self.zipped(name, {"Rain/mod.ini": ini, "Rain/cloth.dds": cloth}))
        cloth = lambda look: (self.library.package("fixture").root / f"outfits/{look}/cloth.tex").read_bytes()
        self.assertTrue(imported("Rain_v1.zip", b"Body 11", b"one")["ok"])
        bare = self.zipped("renamed.zip", {"mod.ini": b"Body 11", "cloth.dds": b"one"})
        self.assertEqual(self.run_tool("import", "--source", bare)["reason"], "duplicate_appearance")
        for n, before in ((2, "Rain"), (3, "Rain 2")):
            other = imported("Rain_v%d.zip" % n, b"Body 11", b"%d" % n)
            self.assertEqual((other["appearance"], other["warnings"]), (dict(id="mod_rain-%d" % n, name="Rain %d" % n), ["beside:" + before]))
        self.assertEqual([(look, cloth(look)) for look in self.worn()], [("mod_rain", b"one"), ("mod_rain-2", b"2"), ("mod_rain-3", b"3")])

    def test_a_zip_that_cannot_be_unpacked_says_why(self):
        files = {"M/mod.ini": b"", "M/cloth.dds": b"c" * 500}
        def flagged(data):
            for mark, at in ((b"PK\3\4", 6), (b"PK\1\2", 8)):
                for part in range(len(files)): start = data.index(mark, start + 1 if part else 0); data[start + at] |= 1
        def cut(data): del data[-200:]
        def damaged(data): data[data.index(b"c" * 500) + 9] ^= 255
        cases = [("encrypted", files, flagged), ("bad_zip", files, cut), ("bad_zip", files, damaged), ("bad_names", {**files, "M/a": b"", "M/a/b": b""}, None),
                 ("bad_names", {**files, "M/a/b": b"", "M/a": b""}, None), ("bad_names", {**files, "M/CLOTH.dds": b""}, None), ("bad_names", {**files, "M/" + "n" * 300: b""}, None)]
        if os.name == "nt": cases.append(("bad_names", {**files, "M/wh?t.dds": b""}, None))
        for reason, held, edit in cases:
            with self.subTest(reason, names=list(held)):
                source = self.zipped("mod.zip", held); data = bytearray(source.read_bytes())
                if edit: edit(data); source.write_bytes(data)
                self.assertEqual(self.run_tool("import", "--source", source)["reason"], reason)
                self.assertFalse((self.library.root / ".stage").exists())

    def test_a_second_change_is_refused_while_one_runs_and_one_killed_leaves_her_whole_and_nothing_after_the_next_start(self):
        self.dress(); catalog, before = self.library.root / "current.json", tree(self.library.root)
        remove = lambda: tool_command("outfit_tool.py", "remove", "--library", self.library.root, "--character", "fixture", "--appearance", "mod_a")
        running = subprocess.Popen([sys.executable, "-I", "-c", RUNNING, str(AGENTD), str(self.library.root)], stdout=subprocess.PIPE, text=True, encoding="utf-8")
        self.addCleanup(running.stdout.close); self.addCleanup(running.wait); self.addCleanup(running.kill)
        self.assertEqual(running.stdout.readline(), "half\n")
        self.assertEqual(json.loads(remove().stderr.splitlines()[-1])["reason"], "busy")
        half = tree(self.library.root); self.assertTrue(any(name.startswith(".stage/") and name.endswith("/overlay/half") for name in half))
        Library.prune(catalog, self.fail); self.assertEqual(tree(self.library.root), half)
        running.kill(); running.wait()
        Library.prune(catalog, self.fail); self.assertEqual((tree(self.library.root), self.worn()), (before, ["mod_a"]))
        self.assertEqual(remove().returncode, 0); self.assertEqual(self.worn(), [])

    def test_a_file_a_killed_import_left_open_stops_no_later_change(self):
        left = self.library.root / ".stage" / "overlay" / "held"; left.parent.mkdir(parents=True)
        with left.open("wb"), self.library.staging() as stages:
            self.assertEqual(list(stages.iterdir()), [])
            with outfit_tool.publishing(self.library, self.library.package("fixture"), stages): pass
        with self.library.staging(): self.assertFalse(left.exists())

    def test_a_zip_with_a_name_that_leads_out_of_it_is_refused_and_writes_nothing(self):
        before = tree(self.root)
        for name in ("../cloth.dds", "mod/../../cloth.dds", "/cloth.dds", "C:/cloth.dds", "mod/ /cloth.dds", "mod/a.ini:b"):
            with self.subTest(name):
                source = self.zipped("mod.zip", {"mod/mod.ini": b"", name: b"x"})
                self.assertEqual(self.run_tool("import", "--source", source)["reason"], "unsafe_path"); source.unlink()
                self.assertEqual([path for path in tree(self.root) if not path.endswith(".lock")], [path for path in before if not path.endswith(".lock")])

    def test_the_folder_chosen_before_an_update_carries_the_outfit_over(self):
        self.dress("mod_outfit", folder="雨衣")
        self.assertEqual(self.run_tool("import", "--appearance", "mod_outfit", "--source", self.mod("雨衣"))["made"], False)
        self.assertEqual(self.library.check(self.package("1.0.1", bones=3))["outfits_left"], [])
        self.assertEqual((self.update("1.0.1", bones=3), self.worn()), ([], ["mod_outfit"]))

    def test_a_folder_that_does_not_fit_on_the_disk_is_refused_with_what_is_missing(self):
        with mock.patch("character_library.shutil.disk_usage", return_value=SimpleNamespace(free=0)):
            result = self.run_tool("import", "--source", self.mod("雨衣"))
        self.assertEqual((result["reason"], result["detail"], self.worn()), ("disk_full", "disk_full: needs 1 MB, 0 MB free", []))

    def test_an_appearance_a_package_names_like_a_path_is_no_outfit_and_nothing_there_is_deleted(self):
        mine = self.root / "mine"; mine.mkdir(); (mine / "a.txt").write_text("a", encoding="utf-8")
        for id in ("mod_" + mine.as_posix().removeprefix(mine.drive), "mod_../../../mine", "mod_"):
            with self.subTest(id):
                self.update("1.0.1", looks=[dict(id=id, name="x", kind="imported")])
                self.assertEqual(self.worn(), [])
                with self.assertRaisesRegex(outfit_tool.Failure, "no imported appearance"):
                    outfit_tool.run_remove(SimpleNamespace(library=self.library.root, character="fixture", appearance=id))
                self.assertTrue((mine / "a.txt").exists())

    def test_an_outfit_her_package_lacks_can_be_deleted(self):
        self.dress(); self.update("1.0.1", bones=3)
        done = tool_command("outfit_tool.py", "remove", "--library", self.library.root, "--character", "fixture", "--appearance", "mod_a")
        self.assertTrue(json.loads(done.stdout)["ok"], done.stderr)
        self.assertEqual((self.records(), tree(self.index.parent)), ([], ["imports.json"]))
        self.library.undo()
        self.assertEqual(self.records(), [("mod_a", "雨衣", None)])

    def test_the_folders_of_a_deleted_outfit_come_back_with_an_undo_and_one_left_in_use_goes_at_the_next_start(self):
        self.dressed(); before, publish = self.content(), Library.publish_overlay

        def undone_at_once(library, *args, **more):
            result = publish(library, *args, **more); library.undo()
            return result
        with mock.patch.object(Library, "publish_overlay", undone_at_once):
            self.assertTrue(self.run_tool("remove", "--appearance", "mod_outfit")["ok"])
        self.assertEqual(self.content(), before)
        with mock.patch("outfit_tool.shutil.rmtree"): self.assertTrue(self.run_tool("remove", "--appearance", "mod_outfit")["ok"])
        self.assertIn("outfit/cloth.dds", tree(self.index.parent))
        Library.prune(self.library.root / "current.json", self.fail)
        self.assertEqual(tree(self.index.parent), ["imports.json"])

    def test_an_outfit_is_told_apart_from_one_her_package_came_with(self):
        self.dress(); self.index.unlink()
        name = outfit_tool.records(self.library.package("fixture"))[0]["name"]
        result = self.run_tool("import", "--source", self.mod(name))
        self.assertEqual((result["appearance"]["name"], result["warnings"]), (name + " 2", ["beside:" + name]))

    def content(self):
        """The rows of the catalog, and what each file the library has besides the undo holds."""
        root = self.library.root
        return self.library.snapshot()["characters"], {name: (root / name).read_bytes() for name in tree(root)
                                                       if name.startswith(("packages/", "user/")) and (root / name).is_file()}

    def changes(self):
        """Every kind of change, by name."""
        other = self.root / ("other-%d" % len(list(self.root.iterdir()))); fixture(other, "other")
        return dict(update=lambda: self.library.install(self.package("1.0.1", bones=3), replace=True, undo=NEW),
                    same_version=lambda: self.library.install(self.package("1.0.0", bones=3), replace=True, undo=NEW),
                    imported=lambda: self.library.install(pack(other), undo=NEW), removed=lambda: self.library.remove("fixture", undo=NEW),
                    outfit_deleted=lambda: self.run_tool("remove", "--appearance", "mod_outfit"),
                    outfit_added=lambda: self.run_tool("import", "--source", self.root / "下载/Rain Coat"))

    def dressed(self):
        for folder in ("雨衣", "Rain Coat"): self.mod(folder, folder.encode())
        self.assertTrue(self.run_tool("import", "--source", self.root / "下载/雨衣")["ok"])

    def test_deleting_her_data_too_deletes_the_folder_of_an_outfit_and_undo_brings_it_back(self):
        self.dress(); folder = outfit_tool.source_dir(self.library, "fixture", "mod_a"); folder.mkdir(parents=True); (folder / "cloth.dds").write_bytes(b"mod")
        self.library.remove("fixture", undo=NEW)
        self.assertEqual(tree(folder), ["cloth.dds"])
        self.library.undo(); before = self.content()
        self.library.remove("fixture", forget=True, undo=NEW)
        self.assertFalse((self.library.root / "user/fixture").exists())
        self.library.undo()
        self.assertEqual(self.content(), before)

    def test_her_data_held_open_as_she_is_removed_goes_at_the_next_prune_unless_she_is_back(self):
        for back in (None, "undone", "installed"):
            with self.subTest(back):
                self.library.install(self.package("1.0.0"), replace=True)
                folder = outfit_tool.source_dir(self.library, "fixture", "mod_a"); folder.mkdir(parents=True, exist_ok=True)
                (folder / "cloth.dds").write_bytes(b"mod")
                rmtree, held = shutil.rmtree, PermissionError(13, "in use"); held.winerror = 32
                def refused(path, *args, **kwargs):
                    if folder.is_relative_to(path): raise held
                    rmtree(path, *args, **kwargs)
                with mock.patch("character_library.shutil.rmtree", refused):
                    self.library.remove("fixture", forget=True, undo=NEW)
                    self.assertTrue(folder.exists())
                    if back == "undone": self.library.undo()
                    if back == "installed": self.library.install(self.package("1.0.0"))
                if back == "installed":  # removed again, her imports kept this time
                    self.library.remove("fixture")
                Library.prune(self.library.root / "current.json", self.fail)
                self.assertEqual(folder.exists(), back is not None)
                self.assertEqual((self.library.root / "user/fixture").exists(), back is not None)

    def test_undo_puts_back_the_package_the_outfits_and_their_folders_once(self):
        self.dressed()
        for links in (True, False):  # a volume without hard links copies
            for name, change in self.changes().items():
                with self.subTest(name, links=links), mock.patch("character_library.os.link", os.link if links else mock.Mock(side_effect=OSError)):
                    before = self.content()
                    change()
                    self.assertNotEqual(self.content(), before)
                    self.library.undo()
                    self.assertEqual(self.content(), before)
                    self.assertEqual(self.worn(), ["mod_outfit"])
                    self.assertEqual(tree(self.library.undo_dir), [])
                    with self.assertRaisesRegex(ValueError, "nothing_to_undo"): self.library.undo()

    def test_the_last_change_can_be_undone_for_a_week_and_takes_no_room_after(self):
        self.dressed(); before = self.content()
        self.library.install(self.package("1.0.1"), replace=True, undo=NEW)
        # A rewrite the app itself makes after an update is none of the user's changes.
        package = self.library.package("fixture")
        self.library.publish_overlay("fixture", package.overlay, undo=LAST)
        self.assertGreater(self.library.undo_bytes(), 0)
        updated, prune = self.content(), lambda: Library.prune(self.library.root / "current.json", self.fail)
        prune(); self.assertEqual(self.content(), updated); self.assertIsNotNone(self.library.last_change())
        # Neither a clock set back nor a file a scanner holds for a moment is a week gone by.
        with mock.patch("character_library.time.time", return_value=time.time() - 3600): prune()
        with mock.patch.object(Library, "_undo_state", return_value=None): prune()
        with self.assertRaisesRegex(ValueError, "nothing_to_undo"): self.library.undo("another change")
        self.assertIsNotNone(self.library.last_change())
        with mock.patch("character_library.time.time", return_value=time.time() + 7 * 86400): prune()
        self.assertEqual((self.content(), tree(self.library.undo_dir), self.library.last_change()), (updated, [], None))
        # Two packages of one import go back together, and the change before them is forgotten.
        other = self.root / "other"; fixture(other, "other")
        self.library.install(self.package("1.0.2"), replace=True, undo=NEW); self.library.install(pack(other), undo=LAST)
        self.library.undo()
        self.assertEqual(self.content(), updated)

    def test_an_outfit_import_whose_undo_cannot_be_kept_is_whole(self):
        self.mod("雨衣"); replace = os.replace
        def held(source, target):
            if Path(target).parent == self.library.undo_dir: raise PermissionError(13, "held")
            replace(source, target)
        with mock.patch("fsutil.os.replace", held), mock.patch("fsutil.time.sleep"), contextlib.redirect_stderr(io.StringIO()):
            self.assertTrue(self.run_tool("import", "--source", self.root / "下载/雨衣")["ok"])
        self.assertEqual((self.worn(), self.records(), self.library.last_change()), (["mod_outfit"], [("mod_outfit", "雨衣", None)], None))

    def test_a_failed_or_a_damaged_package_of_a_batch_leaves_the_undo_of_the_others(self):
        other = self.root / "other"; fixture(other, "other"); self.library.install(pack(other))
        before, broken = self.content(), self.library.package("other").path
        damage = lambda: broken.write_bytes(b"cut")
        def failed():
            with mock.patch.object(Library, "_trim", side_effect=OSError(28, "No space left on device")), self.assertRaises(OSError):
                self.library.install(self.package("1.0.2"), replace=True, undo=LAST)
        def repaired(): damage(); self.library.install(pack(other), replace=True, undo=LAST)
        def older(): self.library.install(self.package("1.0.0", bones=5), replace=True, undo=LAST)
        def removed(): damage(); self.library.remove("other", undo=LAST)
        for later in (failed, older, repaired, removed):
            with self.subTest(later.__name__):
                self.library.install(self.package("1.0.1"), replace=True, undo=NEW)
                later()
                start = before if later in (failed, older) else (before[0], before[1] | {row["package"]: b"cut" for row in before[0] if row["id"] == "other"})
                self.library.undo()
                self.assertEqual(self.content(), start)

    def test_a_damaged_package_is_removed_and_replaced_like_any_other_and_undo_puts_back_what_was_there(self):
        other = self.root / "other"; fixture(other, "other"); self.library.install(pack(other)); self.dress()
        file = self.library.package("fixture").path; whole = file.read_bytes()
        denied = PermissionError(13, "denied")
        def change(name):
            if name == "remove": self.library.remove("fixture", undo=NEW)
            else: self.library.install(self.package(name, looks=[dict(id="new")]), replace=True, undo=NEW)
        for data in (whole[:len(whole) // 2], None):
            for name in ("remove", "1.0.1", "1.0.0"):
                with self.subTest(name, missing=data is None):
                    file.unlink(missing_ok=True)
                    if data is not None: file.write_bytes(data)
                    before = self.content()
                    # What is only held open now is not damaged: nothing of hers goes.
                    with mock.patch.object(Library, "load_entry", side_effect=denied), self.assertRaises(PermissionError): change(name)
                    self.assertEqual(self.content(), before)
                    change(name)
                    if name == "1.0.0": self.assertEqual(self.looks(), ["default", "armed", "new", "mod_a"])
                    if name != "remove": self.assertEqual((self.library.package("fixture").version, self.worn()), (name, ["mod_a"]))
                    self.assertEqual(self.library.package("other").id, "other")
                    self.assertTrue(self.library.last_change()["changes"][0]["damaged"])
                    self.library.undo()
                    self.assertEqual(self.content(), before)

    def test_over_a_damaged_package_the_check_says_so_and_what_did_not_come_along_is_named(self):
        self.dress(); package = self.library.package("fixture"); newer = self.package("1.0.1")
        check = lambda: (lambda row: (row["relation"], row["damaged"], row["outfits_left"]))(self.library.check(newer))
        self.assertEqual(check(), ("newer", False, []))
        (package.overlay / "character.json").write_bytes(b"{cut")
        self.assertEqual(check(), ("newer", True, []))
        self.assertEqual(self.library.install(newer, replace=True)[1], ["雨衣"])
        self.assertEqual((self.worn(), self.records()), ([], [("mod_a", "雨衣", None)]))

    def test_a_good_package_takes_the_place_of_one_whose_presentation_cannot_be_read(self):
        root = self.package("1.0.0").with_suffix(""); (root / "presentation.json").write_bytes(b"{cut"); bad = pack(root); newer = self.package("1.0.1")
        self.library.install(bad, replace=True)
        row = self.library.check(newer)
        self.assertEqual((row["relation"], row["damaged"]), ("newer", True))
        self.assertEqual((self.library.install(newer, replace=True)[1], self.looks()), ([], ["default", "armed"]))

    def test_an_update_over_a_package_of_another_format_counts_and_keeps_her_outfit(self):
        self.dress(); package = self.library.package("fixture"); newer = self.package("1.0.1")
        root = self.package("1.0.0").with_suffix(""); write_json(root / "bundle.json", dict(read_json(root / "bundle.json"), format=1)); old = pack(root)
        for call in (Library(self.root / "new").install, self.library.check):
            with self.assertRaisesRegex(ValueError, "^package_of_another_version$"): call(old)
        shutil.copyfile(old, package.path)
        with self.assertRaisesRegex(ValueError, "^package_of_another_version$"): self.library.package("fixture")
        row = self.library.check(newer)
        self.assertEqual((row["relation"], row["damaged"], row["installed_imports"], row["outfits_left"]), ("newer", False, dict(outfits=1, motions=0), []))
        self.assertEqual((self.library.install(newer, replace=True)[1], self.worn(), self.records()), ([], ["mod_a"], [("mod_a", "雨衣", None)]))

    def test_a_cut_json_file_of_the_overlay_is_damage_that_an_import_mends_and_undo_puts_back(self):
        self.dress(); overlay = self.library.package("fixture").overlay
        names = [name for name in tree(overlay) if name.endswith(".json")]
        self.assertLessEqual({"presentation.json", "animation/palette.json"}, {*names})
        for name in names:
            with self.subTest(name):
                file, whole = overlay / name, (overlay / name).read_bytes(); healthy = self.content()
                file.unlink(); file.write_bytes(bytes(len(whole))); cut = self.content(); newer = self.package("1.0.1")
                # A package that opens is still shown.
                if name == "presentation.json": self.assertTrue(Repository(self.library.root / "current.json").available("fixture"))
                self.assertTrue(self.library.check(newer)["damaged"])
                self.assertEqual((self.library.install(newer, replace=True, undo=NEW)[1], self.worn()), (["雨衣"], []))
                self.library.undo(); self.assertEqual(self.content(), cut)
                self.library.remove("fixture", undo=NEW); self.library.undo(); self.assertEqual(self.content(), cut)
                file.unlink(); file.write_bytes(whole)
                # Cut once the undo holds it: undo still puts it back, and an import mends it.
                self.library.install(newer, replace=True, undo=NEW)
                [kept] = self.library.undo_dir.glob("*/fixture/overlay"); (kept / name).unlink(); (kept / name).write_bytes(b"")
                self.library.undo(); self.assertEqual(file.read_bytes(), b"")
                self.library.install(self.package("1.0.0", looks=[dict(id="new")]), replace=True); self.assertEqual(self.looks(), ["default", "armed", "new"])
                self.library.remove("fixture"); shutil.rmtree(self.library.root / "user/fixture", ignore_errors=True)
                self.library.install(self.package("1.0.0")); self.dress(); self.assertEqual({*self.content()[1]}, {*healthy[1]})

    def test_a_running_agentd_sees_a_mended_overlay_and_a_package_let_go(self):
        self.dress(); package = self.library.package("fixture"); overlay = package.overlay
        def started(): agentd = Repository(self.library.root / "current.json"); return agentd, agentd.available("fixture"), [row["id"] for row in agentd.damaged()]
        whole = self.root / "whole"; shutil.copytree(overlay, whole); (overlay / "character.json").write_bytes(b"{cut")
        with self.assertLogs("brain.characters", "WARNING"): agentd, *read = started()
        self.assertEqual(read, [False, ["fixture"]])
        shutil.rmtree(overlay); os.rename(whole, overlay)
        self.assertEqual((agentd.available("fixture"), agentd.damaged()), (True, []))
        held = PermissionError(13, "Permission denied")
        with mock.patch.object(Library, "load_entry", side_effect=held), self.assertLogs("brain.characters", "WARNING"):
            agentd, *read = started()
            self.assertEqual((read, agentd.refusal("fixture")), ([False, []], dict(id="fixture", code="file_access_denied", detail="[Errno 13] Permission denied")))
        self.assertTrue(agentd.available("fixture"))

    def test_undo_brings_back_the_source_of_a_character_made_again_from_the_users_model(self):
        def make(tag, replaces):
            model = self.root / tag; model.mkdir(); (model / "source.zip").write_bytes(tag.encode())
            write_json(model / "imports.json", dict(base=dict(id="fixture"), replaces=replaces, name=tag, member="x.pmx"))
            mine = self.root / ("mine-" + tag); fixture(mine, "mine"); (mine / "extra.txt").write_text(tag, encoding="utf-8")
            self.library.install(pack(mine), replace=replaces is not None, model=model, undo=NEW)
        make("first", None); before = self.content()
        make("second", next(row["package"] for row in before[0] if row["id"] == "mine"))
        self.library.undo()
        self.assertEqual(self.content(), before)

    def test_undo_does_not_take_the_folder_chosen_after_the_change_along(self):
        self.dress("mod_outfit", folder="雨衣")
        self.library.install(self.package("1.0.1"), replace=True, undo=NEW)
        self.run_tool("import", "--appearance", "mod_outfit", "--source", self.mod("雨衣"))
        self.library.undo()
        self.assertEqual((self.library.package("fixture").version, tree(self.index.parent)), ("1.0.1", ["imports.json"]))

    def test_a_change_after_a_stopped_undo_keeps_its_files_and_is_refused_while_they_are_held(self):
        other = self.root / "other"; fixture(other, "other"); third = self.root / "third"; fixture(third, "third")
        self.dressed(); self.library.install(pack(other))
        mod = self.mod("Straw Coat")
        later = dict(remove=lambda: self.library.remove("other"), install=lambda: self.library.install(pack(third)),
                     outfit=lambda: self.run_tool("import", "--source", mod))
        start = self.root / "start"; self.library.install(self.package("1.0.1"), replace=True, undo=NEW)
        shutil.copytree(self.library.root, start); kept = set(self.content()[1])
        for name, change in later.items():
            with self.subTest(name):
                for n in itertools.count(1):
                    if not self.interrupted(n, start): break
                    staged = list(self.library.undo_dir.glob(".back-*"))
                    if staged and (staged[0] / "moves.json").exists() and any(staged[0].glob("old-*")):
                        with mock.patch("character_library.fsutil.replace", side_effect=PermissionError(13, "held", "x", 5)), self.assertRaises(PermissionError): self.library.settle()
                        self.assertTrue(staged[0].exists())
                    if name == "outfit": self.assertTrue(change()["ok"])
                    else: change()
                    self.assertEqual({path for path in kept if "other" not in path} - set(self.content()[1]), set())

    def test_undo_with_a_file_in_use_changes_nothing_and_says_so(self):
        self.dressed(); before = self.content()
        self.changes()["outfit_added"](); after = self.content()
        replace = os.replace
        def held(source, target):
            if Path(source) == self.library.imports_dir("fixture") / "outfit": raise PermissionError(13, "held", str(source), 32)
            replace(source, target)
        with mock.patch("fsutil.os.replace", held), self.assertRaises(PermissionError) as raised: self.library.undo()
        self.assertEqual(self.content(), after)
        if sys.platform == "win32": self.assertEqual(package_failure(raised.exception)[0], "file_in_use")
        self.library.undo()
        self.assertEqual(self.content(), before)

    def test_an_undo_stopped_anywhere_leaves_a_library_that_loads_and_can_be_undone_until_it_is(self):
        self.dressed(); before = self.content()
        changes = self.changes()
        for name, settled in itertools.product(("update", "same_version", "removed", "outfit_deleted"), (True, False)):
            for n in itertools.count(1):
                changes[name]()
                after = self.content()
                interrupted = self.interrupted(n)
                if settled:
                    self.assertEqual(Library.prune(self.library.root / "current.json", self.fail), "pruned")
                    self.assertIn(self.content(), (before, after), (name, n))
                if self.library.last_change() is not None: self.library.undo()
                self.assertEqual(self.content(), before, (name, n))
                if not interrupted: break

    def test_what_the_shell_kept_with_a_change_is_there_to_put_back_exactly_when_its_undo_is_made(self):
        self.dressed(); self.library.install(self.package("1.0.1"), replace=True, undo=NEW)
        revision, looks = self.library.snapshot()["revision"], b'[{"character": "fixture"}]'
        (self.library.undo_dir / str(revision) / "looks.json").write_bytes(looks)
        start = shutil.copytree(self.library.root, self.root / "start")
        for n in itertools.count(1):
            interrupted = self.interrupted(n, start)
            self.library.settle()
            made = self.library.snapshot()["revision"] - revision
            held = {path.relative_to(self.library.undo_dir).as_posix(): path.read_bytes() for path in self.library.undo_dir.glob("[0-9]*/*.json") if path.name != "state.json"}
            old, new = {f"{revision}/looks.json": looks}, {f"{revision + 1}/undone.json": looks}
            self.assertIn(held, (new, {**old, **new}) if made else (old,), n)
            self.assertEqual(Library.prune(self.library.root / "current.json", self.fail), "pruned")
            self.assertEqual([path for path in tree(self.library.undo_dir) if path.endswith("undone.json")], list(new) if made else [], n)
            if not interrupted: break
        self.assertIsNone(self.library.last_change())


# A change to her outfits that never ends.
RUNNING = """
import sys, time
sys.path.insert(0, sys.argv[1])
import outfit_tool
library = outfit_tool.Library(sys.argv[2])
with library.staging() as stages, outfit_tool.publishing(library, library.package("fixture"), stages) as (staged, stage):
    (stage / "half").write_bytes(b"half"); print("half", flush=True); time.sleep(600)
"""
# Install argv[3] into the library argv[2], or undo its last change when it is empty, ending the process before the argv[4]th rename.
STOPPED = """
import os, sys
sys.path[:0] = [sys.argv[1]]
from character_library import Library
left = int(sys.argv[4])
def ending(original):
    def run(*args, **kwargs):
        global left
        left -= 1
        if left == 0: os._exit(9)
        return original(*args, **kwargs)
    return run
os.rename, os.replace = ending(os.rename), ending(os.replace)
library = Library(sys.argv[2])
if sys.argv[3]: library.install(sys.argv[3], replace=True)
else: library.undo()
"""
