"""model_tool and what the library does with a character of the user's own model. The conversion itself is stood in for by a small
package (characters/Tests/Python has its tests)."""
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_character_library import fixture, text_fixture, tool_command, tree
from test_motion_tool import motion_fixture, needs_numpy

import character_library
import character_tool
import model_tool
from brain.persona import OWN_MODEL_RULE, render_persona
from character_library import Library, Package, read_json, write_json
from infra.platform import lock_file
from support import pack

KINDS = ("face", "body", "iris", "brow", "hair", "cloth")


@needs_numpy
class ModelToolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); self.scratch = self.root / "scratch"
        self.library = Library(self.root / "character-libraries" / "main")
        self.catalog = self.library.root / "current.json"
        import numpy
        images = model_tool.content_module("model_import.images")
        # The pixels of the synthetic model's flat pictures, without the native decoder.
        decoded = mock.patch.object(images, "decode", lambda data, label: numpy.full((2, 2, 4), 255, numpy.uint8))
        decoded.start(); self.addCleanup(decoded.stop)
        written = mock.patch.object(model_tool.content_module("model_import.build"), "write", self.write)
        written.start(); self.addCleanup(written.stop)

    def write(self, base, model, character, name, card, out, version, tell):
        """build.write's package in miniature: motion_fixture's body with the card, name and origin it was given."""
        from test_vmd_import import authored_rig
        for stage in ("textures", "motions", "package"): tell(stage)
        with tempfile.TemporaryDirectory() as folder:
            tree = Path(folder) / "tree"; motion_fixture(tree, character, rig=authored_rig())
            doc = read_json(tree / "character.json"); doc.update(version=version, display=dict(name={"zh-Hans": name}), origin=dict(kind="model", base=base.id))
            del doc["components"]["game_data"]
            write_json(tree / "character.json", doc); write_json(tree / "persona/card.json", dict(card, name=name))
            pack(tree, out)
        return dict(left_out=model.left_out)

    def base(self, cid="base", kinds=KINDS, clip=None, origin=None):
        """Install a character that can lend the kinds of mesh named; clip: what its clip document has besides; origin: its character.json's."""
        root = self.root / cid; fixture(root, cid)
        draw = lambda kind: dict(mesh=f"S_actor_{cid}_{kind}_01", material=f"M_actor_{cid}_{kind}_01", pass_name="ForwardLit", queue=2000, resources=[], native_state=dict(fields=dict(culling=0)))
        write_json(root / "source/manifest.json", dict(schema="endfield-native-character-manifest-v1", draws=[draw(kind) for kind in kinds]))
        write_json(root / "actor/manifest.json", dict(clips=[dict(name="idle", file="actor/clips/idle.json")]))
        write_json(root / "actor/clips/idle.json", dict(name="idle", keys=dict(file="idle.keys"), **(clip or {})))
        if origin: write_json(root / "character.json", dict(read_json(root / "character.json"), origin=origin))
        self.library.install(pack(root))

    def vrm(self, name="Box.vrm", **options):
        sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "characters/Tests/Python"))
        from test_model_import import write_vrm
        return write_vrm(self.root / name, **options)

    def run_tool(self, *args, main=model_tool.main):
        """(exit code, the last line of stdout or, on failure, of stderr, as JSON)."""
        out, err = io.StringIO(), io.StringIO(); before = signal.getsignal(signal.SIGTERM)
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err): code = main(list(map(str, args)))
        finally: signal.signal(signal.SIGTERM, before)
        return code, json.loads((err if code else out).getvalue().splitlines()[-1])

    def built(self, command, *args, out="made.acchar"):
        code, result = self.run_tool(command, *args, "--library", self.library.root, "--scratch", self.scratch, "--out", self.scratch / out)
        self.assertEqual(code, 0, result)
        return result

    def installed(self):
        """The base and the character box, made from Box.vrm, in the library."""
        self.base()
        result = self.built("build", self.vrm(), "--base", "base", "--name", "Box")
        self.library.install(result["package"], model=result["model"])
        return self.library.import_index("box", "model")

    def test_a_model_is_inspected_with_the_bases_that_cannot_lend_and_why(self):
        self.base("old", clip=dict(curves=[1])); self.base(); self.base("bald", kinds=KINDS[:2] + KINDS[3:]); self.base("mine", origin=dict(kind="model"))
        text_fixture(self.root / "words", "words"); self.library.install(pack(self.root / "words"))
        inspect = lambda source: self.run_tool("inspect", source, "--library", self.library.root, "--scratch", self.scratch, "--character", "old")[1]
        found = inspect(self.vrm())
        self.assertEqual((found["kind"], found["format"], found["info"]["name"], found["body"]["bones"], found["body"]["eyes"], found["triangles"]),
                         ("model", "vrm1", "Box", True, True, 12 * 17))
        self.assertEqual({row["id"]: (row["usable"], row["reason"], row["lacks"]) for row in found["bases"]},
                         {"old": (False, "clip", []), "base": (True, None, []), "bald": (False, "no_material", ["eyes"]), "mine": (False, "imported", []),
                          "words": (False, "no_body", [])})
        self.assertEqual(found["base"], "base")
        def footless(doc): del doc["extensions"]["VRMC_vrm"]["humanoid"]["humanBones"]["leftFoot"]
        broken = inspect(self.vrm("broken.vrm", edit=footless))
        self.assertEqual((broken["error"], broken["body"]["missing"], broken["info"]["name"]),
                         (dict(code="unsupported_model:missing_bone", detail="leftFoot"), ["leftFoot"], "Box"))
        code, failed = self.run_tool("build", self.vrm(), "--base", "bald", "--name", "Box", "--library", self.library.root, "--scratch", self.scratch,
                                     "--out", self.scratch / "a.acchar")
        self.assertEqual((code, failed["reason"], failed["detail"]), (2, "unsupported_base:no_material", "eyes"))
        self.assertEqual(tree(self.scratch), [])
        def wordy(doc): doc["extensions"]["VRMC_vrm"]["meta"].update(name="n" * 9000, authors=["a"] * 900, thumbnailImage=0, copyrightInformation="c" * 9000)
        source = self.vrm("wordy.vrm", edit=wordy); info = inspect(source)["info"]
        self.assertEqual((info["name"], len(info["author"]), len(info["license"]["copyrightInformation"])), ("n" * 200, 200, 2000))
        self.assertTrue(Path(info["thumbnail"]).read_bytes().startswith(b"\x89PNG"))
        with mock.patch.object(model_tool, "MAX_PICTURE", 8): self.assertIsNone(inspect(source)["info"]["thumbnail"])

    def test_a_folder_or_zip_is_what_the_tool_that_imports_it_can_read_there(self):
        def moving(doc): doc["animations"] = [dict(channels=[], samplers=[])]
        def bodiless(doc): moving(doc); del doc["meshes"], doc["skins"], doc["extensions"]; doc["nodes"] = [dict(name="hips")]
        inspect = lambda source, *args: self.run_tool("inspect", source, "--library", self.library.root, "--scratch", self.scratch, *args)[1]
        def folder(name, *files):
            for file in files: path = self.root / name / file; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(b"1234")
            return self.root / name
        mixed = folder("mixed", ".cache/huge", "old/pack.acchar", "desktop.ini")
        self.vrm("mixed/a.glb", edit=bodiless); self.vrm("mixed/b.vrm"); self.vrm("mixed/c.glb", edit=moving)
        found = inspect(mixed)
        self.assertEqual((found["kind"], found["members"], found["member"], found.get("also"), found.get("error")), ("model", ["a.glb", "b.vrm", "c.glb"], "b.vrm", None, None))
        self.assertEqual(found["bytes"], 8 + sum((mixed / name).stat().st_size for name in found["members"]))
        # motion_tool opens no model file in a folder.
        self.assertNotIn("also", inspect(mixed, "--member", "c.glb")); self.assertEqual(inspect(mixed / "c.glb")["also"], ["motion"])
        self.assertEqual(inspect(mixed, "--member", "a.glb")["error"]["code"], "unsupported_model:motion")
        self.vrm("moves.glb", edit=bodiless); self.assertEqual(inspect(self.root / "moves.glb"), dict(kind="motion"))
        folder("only", "note.txt"); self.vrm("only/moves.glb", edit=bodiless); self.assertEqual(inspect(self.root / "only")["error"]["code"], "unsupported_model:motion")
        def empty(doc): bodiless(doc); del doc["animations"]
        self.vrm("empty.glb", edit=empty); self.assertEqual(inspect(self.root / "empty.glb")["error"]["code"], "unsupported_model:no_mesh")
        def zipped(name, file):
            with zipfile.ZipFile(self.root / name, "w") as archive: archive.writestr(file, b"1234")
            return self.root / name
        self.assertEqual([inspect(source)["kind"] for source in (folder("packages", "a.acchar"), folder("outfit", "mod/mod.ini"), zipped("dance.zip", "a/b.vmd"),
                                                                 folder("deep", "old/a.acchar"), folder("plain", "desktop.ini"), zipped("package.zip", "a.acchar"), zipped("outfit.zip", "mod.ini"))],
                         ["package", "outfit", "dance", None, None, None, None])
        with mock.patch.object(model_tool.content_module("model_import.source"), "MAX_FILES", 3): self.assertEqual(inspect(mixed)["error"]["code"], "unsupported_model:too_many_files")

    def test_every_temporary_file_is_in_the_scratch_directory(self):
        self.base(); seen = []; opened = model_tool.opened
        def spied(path): seen.append(Path(tempfile.gettempdir()).parent); return opened(path)
        with mock.patch.object(model_tool, "opened", spied):
            self.run_tool("inspect", self.vrm(), "--library", self.library.root, "--scratch", self.scratch)
            self.built("build", self.vrm(), "--base", "base", "--name", "Box")
        self.assertEqual({model_tool.plain_path(path) for path in seen}, {str(self.scratch.resolve())})

    def test_a_base_is_checked_for_the_model_with_its_new_chains(self):
        self.base("bald", kinds=KINDS[:2] + KINDS[3:]); grown = []
        with mock.patch.object(model_tool.content_module("model_import.chains"), "grow", grown.append), \
                mock.patch.object(model_tool, "kinds", lambda model: {"eyes"} if any(one is model for one in grown) else set()):
            code, failed = self.run_tool("build", self.vrm(), "--base", "bald", "--name", "Box", "--library", self.library.root, "--scratch", self.scratch,
                                         "--out", self.scratch / "a.acchar")
        self.assertEqual((code, failed["reason"]), (2, "unsupported_base:no_material"))

    def test_a_package_another_run_wrote_stays(self):
        self.base(); out = self.scratch / "made.acchar"; write = model_tool.content_module("model_import.build").write
        def beaten(*args, **options): out.write_bytes(b"theirs"); return write(*args, **options)
        with mock.patch.object(model_tool.content_module("model_import.build"), "write", beaten):
            code, failed = self.run_tool("build", self.vrm(), "--base", "base", "--name", "Box", "--library", self.library.root, "--scratch", self.scratch, "--out", out)
        self.assertEqual((code, failed["reason"], out.read_bytes(), tree(self.scratch)), (2, "output_already_exists", b"theirs", ["made.acchar"]))

    def test_a_run_past_its_time_or_memory_ends_and_leaves_no_file(self):
        def ended(change, work):
            code = "\n".join(("import sys, time; from pathlib import Path; sys.path.insert(0, sys.argv.pop(1)); import model_tool", change, "def run(args):",
                              "    with model_tool.working(args.scratch) as folder:", "        (folder / 'half').write_bytes(b'half')", "        " + work,
                              "model_tool.run_inspect = run; sys.exit(model_tool.main())"))
            done = subprocess.run([sys.executable, "-I", "-c", code, Path(model_tool.__file__).parent, "inspect", self.root / "a.vrm", "--library", self.library.root, "--scratch", self.scratch],
                                  capture_output=True, text=True, encoding="utf-8", timeout=60)
            return done.returncode, json.loads(done.stderr.splitlines()[-1])["reason"], tree(self.scratch) if sys.platform != "win32" else []
        self.assertEqual(ended("model_tool.SECONDS['inspect'] = 1", "sum(1 for _ in iter(int, 1))"), (2, "unsupported_model:timeout", []))
        self.assertEqual(ended("model_tool.MAX_MEMORY = 300 * 1024**2", "held = b'1' * 400 * 1024**2; time.sleep(50)"), (2, "unsupported_model:too_large", []))

    def test_a_new_id_is_free_and_a_name_windows_can_keep(self):
        for cid in ("whalechan", "whalechan2"): text_fixture(self.root / cid, cid); self.library.install(pack(self.root / cid))
        # The motions of an uninstalled character wait for it under its id.
        (self.library.root / "user/seed/imports/motion").mkdir(parents=True)
        names = [model_tool.new_id(self.library, name) for name in ("Whale-chan", "Seed", "鲸鱼", "Con")]
        self.assertEqual(names[:2], ["whalechan3", "seed2"])
        # A row the library cannot read stays in the catalog.
        catalog = read_json(self.catalog); catalog["characters"].append(dict(id=["seed"])); write_json(self.catalog, catalog)
        self.assertEqual(model_tool.new_id(self.library, "Seed"), "seed2")
        for name in names[2:]: self.assertRegex(name, "^model_[0-9a-f]{8}$")

    def test_a_failed_install_leaves_neither_package_nor_source(self):
        index = self.installed(); before = tree(self.library.root)
        other = self.built("build", self.vrm("Other.vrm"), "--base", "base", "--name", "Other", out="other.acchar")
        again = self.built("rebuild", "box", out="again.acchar")
        write = character_library.fsutil.atomic_write_text
        def full(path, text, *args, **options):
            if Path(path) == self.catalog: raise OSError(28, "No space left on device")
            return write(path, text, *args, **options)
        def fail(result, **options):
            with mock.patch.object(character_library.fsutil, "atomic_write_text", full), self.assertRaises(OSError):
                self.library.install(result["package"], model=result["model"], **options)
        fail(other); self.assertEqual(tree(self.library.root), before)
        kept = read_json(index); fail(again, replace=True)
        self.assertEqual((tree(self.library.root), read_json(index)), (before, kept))
        # A process killed there cleans up nothing: the next start does.
        with mock.patch.object(Library, "_prune_locked"): fail(other); fail(again, replace=True)
        self.assertEqual(read_json(index)["version"], "1.0.1")
        self.assertEqual(Library.prune(self.catalog, self.fail), "pruned")
        self.assertEqual((tree(self.library.root), read_json(index)), (before, kept))
        # On Windows a file someone reads keeps the new source from being deleted: the old one waits for a prune that can.
        rmtree = character_library.shutil.rmtree
        def held(path, *args, **options):
            if Path(path) == index.parent: raise PermissionError(13, "in use")
            return rmtree(path, *args, **options)
        with mock.patch.object(character_library.shutil, "rmtree", held): fail(again, replace=True)
        self.assertEqual(Library.prune(self.catalog, self.fail), "pruned")
        self.assertEqual((tree(self.library.root), read_json(index)), (before, kept))
        # A base removed since the conversion.
        self.library.remove("base")
        with self.assertRaisesRegex(ValueError, "^missing_base: base"): self.library.install(other["package"], model=other["model"])
        self.assertIsNone(self.library.package("other"))

    def test_a_rebuilt_character_keeps_its_motions_and_an_uninstalled_one_loses_the_model_source(self):
        from test_bvh_import import cmu_bvh_text
        index = self.installed()
        (self.root / "walk.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        moved = tool_command("motion_tool.py", "import", "--library", self.library.root, "--character", "box", "--source", self.root / "walk.bvh")
        self.assertEqual(moved.returncode, 0, moved.stderr)
        action = json.loads(moved.stdout.splitlines()[-1])["action"]["id"]
        self.base("other"); self.library.remove("base")
        code, failed = self.run_tool("rebuild", "box", "--library", self.library.root, "--scratch", self.scratch, "--out", self.scratch / "made2.acchar")
        self.assertEqual((code, failed["reason"]), (2, "missing_base"))
        again = self.built("rebuild", "box", "--base", "other", out="again.acchar")
        _, lost = self.library.install(again["package"], replace=True, model=again["model"])
        package = self.library.package("box")
        self.assertEqual((lost, package.version, package.document["origin"]["base"]), ([], "1.0.1", "other"))
        self.assertIn(action, [row["id"] for row in read_json(package.root / "animation/actions.json")["actions"]])
        self.assertEqual((read_json(index)["package"], zipfile.ZipFile(index.parent / "source.zip").read("Box.vrm")),
                         ("packages/box/1.0.1.acchar", (self.root / "Box.vrm").read_bytes()))
        self.library.remove("box")
        self.assertFalse((index.parent).exists()); self.assertTrue((self.library.root / "user/box/imports/motion/imports.json").exists())

    def test_a_model_source_stays_while_nobody_can_tell_whose_it_is(self):
        index = self.installed(); held = index.parent; aside = held.parents[1] / ".import-x.tmp" / "model"
        # As a rebuild that ended between placing its source and the catalog leaves them.
        shutil.copytree(held, aside); write_json(held / "imports.json", dict(read_json(index), package="packages/box/9.9.9.acchar"))
        kept = (aside / "imports.json").read_bytes()
        for unknown in (b"{", b"[]", b"{}", None):
            with self.subTest(unknown):
                (aside / "imports.json").write_bytes(unknown) if unknown else (aside / "imports.json").unlink()
                self.assertEqual(self.library.prune(self.library.root / "current.json", self.fail), "pruned")
                self.assertTrue((held / "source.zip").is_file() and (aside / "source.zip").is_file())
        (aside / "imports.json").write_bytes(kept)
        self.library.prune(self.library.root / "current.json", self.fail)
        self.assertEqual(read_json(index)["package"], "packages/box/1.0.0.acchar"); self.assertFalse(aside.parent.exists())
        # The directory it belongs in is gone too.
        aside.parent.mkdir(); os.rename(held, aside); held.parent.rmdir()
        self.library.prune(self.library.root / "current.json", self.fail)
        self.assertTrue((held / "source.zip").is_file())

    def test_a_check_tells_that_the_users_own_model_would_go_though_its_package_is_damaged(self):
        self.installed(); source = self.scratch / "made.acchar"; other = self.library.package("base").path
        self.assertEqual([self.library.check(path)["own_model"] for path in (source, other)], [True, False])
        with mock.patch.object(Library, "load_or_damage", lambda library, entry, snapshot: (None, "broken")):
            self.assertEqual([(row["relation"], row["own_model"]) for row in map(self.library.check, (source, other))], [("damaged", True), ("damaged", False)])

    @unittest.skipIf(sys.platform == "win32", "a symlink needs a privilege on Windows")
    def test_a_linked_imports_directory_is_neither_read_nor_changed(self):
        index = self.installed(); imports = index.parents[1]; outside = self.root / "outside"
        again = self.built("rebuild", "box", out="again.acchar")
        os.rename(imports, outside); imports.symlink_to(outside, target_is_directory=True); before, there = tree(self.library.root), tree(outside)
        code, failed = self.run_tool("rebuild", "box", "--library", self.library.root, "--scratch", self.scratch, "--out", self.scratch / "b.acchar")
        self.assertEqual((code, failed["reason"]), (2, "unsupported_model:no_source"))
        with self.assertRaisesRegex(ValueError, "^runtime_symlink"): self.library.install(again["package"], replace=True, model=again["model"])
        self.assertEqual((tree(self.library.root), tree(outside)), (before, there))
        self.library.remove("box"); self.assertEqual(tree(outside), there)

    @unittest.skipIf(sys.platform == "win32", "Windows ends a process without a signal it could handle; clean deletes what it leaves")
    def test_a_cancelled_conversion_leaves_no_file(self):
        self.base(); build = model_tool.content_module("model_import.build")
        def cancelled(*args, **options): (Path(tempfile.gettempdir()) / "half").write_bytes(b"half"); os.kill(os.getpid(), signal.SIGTERM); signal.pause()
        with mock.patch.object(build, "write", cancelled), self.assertRaises(SystemExit) as ended:
            self.built("build", self.vrm(), "--base", "base", "--name", "Box")
        self.assertEqual((ended.exception.code, tree(self.scratch)), (143, []))

    def test_clean_deletes_only_what_an_ended_run_left(self):
        for name in (model_tool.WORK + "ended", model_tool.WORK + "running", "of-the-user"): (self.scratch / name).mkdir(parents=True)
        with (self.scratch / (model_tool.WORK + "running") / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            self.assertEqual(self.run_tool("clean", "--scratch", self.scratch), (0, dict(ok=True, removed=1)))
        self.assertEqual(sorted(path.name for path in self.scratch.iterdir()), [model_tool.WORK + "running", "of-the-user"])

    def test_a_package_check_tells_what_it_holds(self):
        fixture(self.root / "full", "full", voice=True, portrait=True); self.scratch.mkdir(); source = pack(self.root / "full")
        _, [row] = self.run_tool("check", source, "--library", self.library.root, "--scratch", self.scratch, main=self.check)
        self.assertEqual((row["relation"], row["profile"], row["appearances"], row["voice_languages"], row["persona"], row["bytes"], row["origin"]),
                         ("new", [dict(key="faction", label="阵营", value=None)], [dict(id="default", name=None)], ["zh"], "a real fixture",
                          source.stat().st_size, None))
        self.assertEqual([Path(row[name]).read_bytes() for name in ("head", "portrait")],
                         [(self.root / "full/ui" / (name + ".png")).read_bytes() for name in ("head", "portrait")])
        _, [bare] = self.run_tool("check", source, "--library", self.library.root, main=self.check)
        self.assertEqual(bare, dict(source=str(source), **self.library.check(source)))
        with mock.patch.object(character_tool, "MAX_PICTURE", 8):
            _, [large] = self.run_tool("check", source, "--library", self.library.root, "--scratch", self.scratch, main=self.check)
        with mock.patch.object(character_tool, "MAX_PICTURE", 8 * 1024**2), mock.patch.object(Package, "resolve", self.artless):
            _, [artless] = self.run_tool("check", source, "--library", self.library.root, "--scratch", self.scratch, main=self.check)
        for row in (large, artless): self.assertEqual((row["head"], row["portrait"], row["relation"]), (None, None, "new"))

    @staticmethod
    def artless(package, ref):
        """Package.resolve of a package without the pictures it names."""
        return character_library.referenced(package.root, dict(file="gone.png") if ref["file"].startswith("ui/") else ref)

    @staticmethod
    def check(args):
        with mock.patch.object(sys, "argv", ["character_tool.py", *args]): return character_tool.main()

    def test_a_character_without_a_card_is_told_to_invent_no_past(self):
        self.installed(); package = self.library.package("box")
        rule = OWN_MODEL_RULE.format(name="Box")
        self.assertIn(rule, render_persona(package.card(), own_model=character_library.own_model(package.document)))
        self.assertNotIn(rule, render_persona(package.card(), own_model=character_library.own_model(self.library.package("base").document)))


if __name__ == "__main__": unittest.main()
