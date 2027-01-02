"""model_tool and what the library does with a character of the user's own model. The conversion itself is stood in for by a small
package (characters/Tests/Python has its tests)."""
import contextlib
import errno
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_character_library import fixture, tool_command, tree
from test_motion_tool import motion_fixture, needs_numpy

import character_library
import model_tool
from character_library import Library, read_json, write_json
from support import pack, zip_said_utf8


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
        alone = mock.patch.object(model_tool.content_module("model_import.own_build"), "write", self.write_alone)
        alone.start(); self.addCleanup(alone.stop)

    def write(self, base, model, character, name, card, out, version, had, lore, voice, worn, materials, garments, tell):
        """build.write's package in miniature: motion_fixture's body with the card, lore, name, voice and origin it was given."""
        from test_vmd_import import authored_rig
        self.materials = materials; self.garments = garments; self.rigid = model.rigid; self.had = had
        for stage in ("textures", "motions", "package"): tell(stage)
        with tempfile.TemporaryDirectory() as folder:
            tree = Path(folder) / "tree"; motion_fixture(tree, character, rig=authored_rig())
            doc = read_json(tree / "character.json"); doc.update(version=version, display=dict(name={"zh-Hans": name}), origin=dict(kind="model", **(dict(base=base.id) if base else {}), **(dict(worn_by=base.id) if worn else {})))
            del doc["components"]["game_data"]
            if voice is not None: doc["components"]["voice"] = voice
            write_json(tree / "character.json", doc); write_json(tree / "persona/card.json", card); write_json(tree / "persona/lore.json", lore or dict(budget_tokens=0, entries=[]))
            write_json(tree / "interaction/mod-settings.json", dict(appearances=dict(default=dict(settings=[dict(id="setting", name=version)]))))
            pack(tree, out)
        return dict(left_out=model.left_out)

    def write_alone(self, model, character, name, card, out, version, had, garments, tell):
        """own_build.write's package in miniature."""
        report = self.write(None, model, character, name, card, out, version, had, None, None, False, False, garments, tell); self.alone = model.rigid; return report

    def base(self, cid="base", voice=False):
        """Install a character that can lend every kind of mesh."""
        root = self.root / cid; fixture(root, cid, voice=voice)
        draw = lambda kind: dict(mesh=f"S_actor_{cid}_{kind}_01", material=f"M_actor_{cid}_{kind}_01", pass_name="ForwardLit", queue=2000, resources=[], native_state=dict(fields=dict(culling=0)))
        write_json(root / "source/manifest.json", dict(schema="endfield-native-character-manifest-v1", draws=[draw(kind) for kind in ("face", "body", "iris", "brow", "hair", "cloth")]))
        write_json(root / "actor/manifest.json", dict(clips=[dict(name="idle", file="actor/clips/idle.json")]))
        write_json(root / "actor/clips/idle.json", dict(name="idle", keys=dict(file="idle.keys")))
        self.library.install(pack(root))

    def vrm(self, name="Box.vrm"):
        sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "characters/Tests/Python"))
        from test_model_import import write_vrm
        return write_vrm(self.root / name)

    def run_tool(self, *args):
        """(exit code, the last line of stdout or, on failure, of stderr, as JSON)."""
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err): code = model_tool.main(list(map(str, args)))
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

    def test_a_model_needs_no_character_in_the_library(self):
        code, told = self.run_tool("inspect", self.vrm(), "--library", self.library.root, "--scratch", self.scratch)
        self.assertEqual((code, told["bases"], told["base"], "error" in told), (0, [], None, False))
        result = self.built("build", self.vrm(), "--name", "Box"); self.assertIsNone(result["base"])
        self.library.install(result["package"], model=result["model"]); index = self.library.import_index("box", "model"); self.assertNotIn("base", read_json(index))
        # It is made again without a base too, though there is one now.
        self.base(); again = self.built("rebuild", "box", "--physics", out="again.acchar"); self.assertEqual((again["base"], again["version"]), (None, "1.0.1"))
        self.library.install(again["package"], model=again["model"], replace=True); self.assertNotIn("base", self.library.package("box").document["origin"])
        # An empty base takes a character back out of one that had her.
        lent = self.built("rebuild", "box", "--base", "base", out="lent.acchar"); self.library.install(lent["package"], model=lent["model"], replace=True); self.assertEqual(lent["base"], "base")
        self.assertIsNone(self.built("rebuild", "box", "--base=", out="alone.acchar")["base"])
        # What is only a base's to give cannot be asked for without one.
        for ask in (["--worn"], ["--copy", "voice"], ["--materials"]):
            code, told = self.run_tool("build", self.vrm(), "--name", "Box", *ask, "--library", self.library.root, "--scratch", self.scratch, "--out", self.scratch / "asked.acchar")
            self.assertEqual((code, told["reason"]), (2, "missing_base"))

    def test_a_run_past_its_time_or_memory_ends(self):
        def ended(change, work):
            code = "\n".join(("import sys, time; from pathlib import Path; sys.path.insert(0, sys.argv.pop(1)); import model_tool", change, "def run(args): " + work,
                              "model_tool.run_inspect = run; sys.exit(model_tool.main())"))
            done = subprocess.run([sys.executable, "-I", "-c", code, Path(model_tool.__file__).parent, "inspect", self.root / "a.vrm", "--library", self.library.root, "--scratch", self.scratch],
                                  capture_output=True, text=True, encoding="utf-8", timeout=60)
            return done.returncode, json.loads(done.stderr.splitlines()[-1])["reason"]
        self.assertEqual(ended("model_tool.SECONDS['inspect'] = 1", "sum(1 for _ in iter(int, 1))"), (2, "unsupported_model:timeout"))
        self.assertEqual(ended("model_tool.MAX_MEMORY = 300 * 1024**2", "held = b'1' * 400 * 1024**2; time.sleep(50)"), (2, "unsupported_model:too_large"))

    def test_a_full_disk_is_named(self):
        full = OSError(errno.ENOSPC, "No space left on device")
        with mock.patch.object(model_tool.content_module("model_import.own_build"), "write", side_effect=full):
            code, result = self.run_tool("build", self.vrm(), "--name", "Box", "--library", self.library.root, "--scratch", self.scratch, "--out", self.scratch / "made.acchar")
        self.assertEqual((code, result["reason"]), (2, "disk_full"))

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

    def test_a_model_worn_as_a_look_belongs_to_its_character(self):
        self.base("zed")
        made = self.built("build", self.vrm(), "--base", "zed", "--name", "Box", "--worn")
        self.library.install(made["package"], model=made["model"], undo=character_library.NEW)
        rows = {row["id"]: row for row in self.library.snapshot()["characters"]}
        self.assertEqual((rows["box"].get("worn_by"), "worn_by" in rows["zed"]), ("zed", False))
        # Her look is no character: it lends no body, and does not become the default though its id comes first.
        self.assertEqual([row["id"] for row in model_tool.bases(self.library, set(), None)[0]], ["zed"])
        self.base("other")
        self.library.publish(self.library.snapshot()["characters"], default="other"); self.library.remove("other")
        self.assertEqual(self.library.snapshot()["default_character"], "zed")
        again = self.built("rebuild", "box", out="again.acchar")
        self.library.install(again["package"], replace=True, model=again["model"])
        self.assertEqual(self.library.package("box").document["origin"]["worn_by"], "zed")
        # It leaves with her, and undo brings both back.
        self.base("last"); self.library.remove("zed", undo=character_library.NEW)
        self.assertEqual([row["id"] for row in self.library.snapshot()["characters"]], ["last"])
        self.library.undo()
        self.assertEqual([row["id"] for row in self.library.snapshot()["characters"]], ["box", "last", "zed"])
        self.assertTrue((self.library.imports_dir("box") / "model/source.zip").is_file())

    def test_a_new_character_takes_her_bases_settings_and_voice_when_asked(self):
        self.base(voice=True)
        self.assertEqual([row["voice"] for row in model_tool.bases(self.library, set(), None)[0]], [True])
        def made(cid, *args):
            result = self.built("build", self.vrm(), "--base", "base", "--name", cid, *args, out=cid + ".acchar")
            self.library.install(result["package"], model=result["model"]); package = self.library.package(cid)
            return package.card()["name"], package.card()["identity"], package.components.get("voice")
        voice = dict(character="base", language="zh")
        self.assertEqual(made("plain"), ("plain", "", None))
        self.assertEqual(made("both", "--copy", "persona", "--copy", "voice"), ("both", "a real fixture", voice))
        again = self.built("rebuild", "both", out="again.acchar")
        self.library.install(again["package"], replace=True, model=again["model"]); package = self.library.package("both")
        self.assertEqual((package.card()["identity"], package.components.get("voice")), ("a real fixture", voice))

    def test_a_model_takes_her_bases_materials_only_when_asked(self):
        self.base()
        for args, wanted in (((), False), (("--materials",), True), (("--materials", "--worn"), True)):
            made = self.built("build", self.vrm(), "--base", "base", "--name", "Box", *args, out="made%d%d.acchar" % (wanted, len(args)))
            self.assertEqual(self.materials, wanted)
        self.library.install(made["package"], model=made["model"])
        self.built("rebuild", "box", out="again.acchar"); self.assertTrue(self.materials)

    def test_a_rebuild_is_told_the_switches_of_the_package_it_replaces(self):
        self.installed(); self.assertEqual(self.had, ())
        for base in ("base", ""):
            self.built("rebuild", "box", f"--base={base}", out=f"again{base}.acchar"); self.assertEqual(self.had, [dict(id="setting", name="1.0.0")])
        # One too damaged to tell is rebuilt without.
        path = self.library.root / self.library.snapshot()["characters"][1]["package"]; path.chmod(0o644); path.write_bytes(b"broken")
        self.built("rebuild", "box", "--base=", out="mended.acchar"); self.assertEqual(self.had, ())

    def test_a_rebuild_keeps_or_changes_whether_a_model_swings_by_its_own_physics(self):
        self.base(); rigid = object(); load = model_tool.load
        def loaded(files, member): model = load(files, member); model.rigid = rigid; return model
        with mock.patch.object(model_tool, "load", loaded):
            self.built("build", self.vrm(), "--base", "base", "--name", "Box", out="without.acchar"); self.assertIsNone(self.rigid)
            made = self.built("build", self.vrm(), "--base", "base", "--name", "Box", "--physics", out="with.acchar"); self.assertIs(self.rigid, rigid)
            self.library.install(made["package"], model=made["model"])
            self.built("rebuild", "box", out="again.acchar"); self.assertIs(self.rigid, rigid)
            self.built("rebuild", "box", "--no-physics", out="off.acchar"); self.assertIsNone(self.rigid)

    def test_a_rebuild_keeps_or_changes_whether_the_clothes_can_be_pulled_off(self):
        # The kept choice is the user's word on an adult: no run may set it on its own, and one from before it has none.
        self.installed(); self.assertIs(self.garments, False)
        kept = self.library.import_index("box", "model"); record = read_json(kept); del record["garments"]; write_json(kept, record)
        self.built("rebuild", "box", out="older.acchar"); self.assertIs(self.garments, False)
        made = self.built("rebuild", "box", "--base=", "--garments", out="on.acchar"); self.assertIs(self.garments, True)
        self.assertIs(read_json(Path(made["model"]) / "imports.json")["garments"], True); write_json(kept, dict(record, garments=True))
        self.built("rebuild", "box", out="again.acchar"); self.assertIs(self.garments, True)
        self.built("rebuild", "box", "--no-garments", out="off.acchar"); self.assertIs(self.garments, False)

    def test_an_inspection_tells_whose_materials_fit_the_model(self):
        self.base(); self.base("other")
        kit = model_tool.content_module("model_import.kit")
        with mock.patch.object(kit, "lends", lambda source, model, decisions, read: source["draws"][0]["mesh"].startswith("S_actor_other")):
            code, result = self.run_tool("inspect", self.vrm(), "--library", self.library.root, "--scratch", self.scratch)
        self.assertEqual((code, {row["id"]: row["materials"] for row in result["bases"]}), (0, dict(base=False, other=True)))
        def broken(source, model, decisions, read): raise ValueError("a UV stream that cannot be read")
        with mock.patch.object(kit, "lends", broken): code, result = self.run_tool("inspect", self.vrm(), "--library", self.library.root, "--scratch", self.scratch)
        self.assertEqual([(row["usable"], row["reason"], row["materials"]) for row in result["bases"]], [(True, None, False)] * 2)

    def test_a_character_of_another_format_is_made_again_from_her_kept_model_once_her_base_is_new(self):
        self.installed()
        whole = {}
        for path in sorted((self.library.root / "packages").glob("*/*.acchar")):
            whole[path.parent.name] = path.read_bytes()
            files = character_library.container.Package(path); files = {name: bytes(files.read(name)) for name in files.names()}
            files["bundle.json"] = json.dumps(dict(json.loads(files["bundle.json"]), format=1)).encode(); path.unlink(); character_library.container.write(path, files)
        self.assertEqual([(row["id"], row["reason"]) for row in model_tool.bases(self.library, set(), None)[0]], [("base", "outdated"), ("box", "outdated")])
        (self.library.root / "packages/base/1.0.0.acchar").write_bytes(whole["base"])
        again = self.built("rebuild", "box", out="again.acchar")
        self.library.install(again["package"], replace=True, model=again["model"])
        self.assertEqual(self.library.package("box").version, "1.0.1")

    def test_a_zip_holds_a_mod_beside_the_kinds_it_already_did(self):
        def held(*names):
            path = self.root / "a.zip"
            with zipfile.ZipFile(path, "w") as archive:
                for name in names: archive.writestr(name, (self.root / "Box.vrm").read_bytes() if name.endswith(".vrm") else b"")
            code, result = self.run_tool("inspect", path, "--library", self.library.root, "--scratch", self.scratch)
            return result["kind"], result.get("also", [])
        self.base(); self.vrm()
        self.assertEqual(held("Rain/mod.ini", "Rain/cloth.dds"), ("outfit", []))
        self.assertEqual(held("Rain/mod.ini", "a.vmd"), ("dance", ["outfit"]))
        self.assertEqual(held("Rain/mod.ini", "a.vmd", "Box.vrm"), ("model", ["dance", "outfit"]))
        self.assertEqual(held("Rain/DISABLED.ini", "Rain/desktop.ini"), (None, []))

    def test_a_zip_of_japanese_names_marked_as_utf8_is_known_for_what_it_holds(self):
        self.base(); vrm = self.vrm().read_bytes()
        for files, kind, member in (({"踊り.vmd": b""}, "dance", None), ({"踊り.vmd": b"", "箱.vrm": vrm}, "model", "箱.vrm")):
            code, told = self.run_tool("inspect", zip_said_utf8(self.root / "a.zip", files), "--library", self.library.root, "--scratch", self.scratch)
            self.assertEqual((code, told["kind"], told.get("member")), (0, kind, member))

    def test_a_zip_without_a_body_is_what_else_it_holds(self):
        self.base(); path = self.root / "a.zip"; moves = json.dumps(dict(animations=[dict(channels=[], samplers=[])]))
        with zipfile.ZipFile(path, "w") as archive: archive.writestr("a.gltf", moves); archive.writestr("a.vmd", b"")
        code, told = self.run_tool("inspect", path, "--library", self.library.root, "--scratch", self.scratch)
        self.assertEqual((code, told["kind"], told.get("also")), (0, "dance", []))

    def test_a_zip_name_an_encoding_reads_as_hidden_is_read_in_the_next(self):
        # In GBK the second byte of the katakana so is a separator, and the name after it begins with a dot.
        path = self.root / "a.zip"; raw = "\uff71\u30bd.pmx".encode("cp932")
        with zipfile.ZipFile(path, "w") as archive: archive.writestr("x" * len(raw), b"")
        path.write_bytes(path.read_bytes().replace(b"x" * len(raw), raw))
        self.assertEqual(model_tool.contained(path, model_tool.inventory(path)), ["model"])

    def test_a_scene_not_shown_is_no_body(self):
        self.base(); folder = self.root / "two"; folder.mkdir(); (folder / "b.vrm").write_bytes(self.vrm().read_bytes())
        (folder / "a.gltf").write_text(json.dumps(dict(scene=0, scenes=[dict(nodes=[0]), dict(nodes=[1])], nodes=[{}, dict(mesh=0)], meshes=[dict(primitives=[])])), encoding="utf-8")
        code, told = self.run_tool("inspect", folder, "--library", self.library.root, "--scratch", self.scratch)
        self.assertEqual((code, told["kind"], told.get("member")), (0, "model", "b.vrm"))

    def test_every_model_of_a_full_list_is_named(self):
        files = [f"{n:03}.vrm" for n in range(model_tool.ITEMS + 1)]; self.base(); folder = self.root / "many"; folder.mkdir(); data = self.vrm().read_bytes()
        for name in files[:-1]: (folder / name).write_bytes(data)
        inspect = lambda *args: self.run_tool("inspect", folder, *args, "--library", self.library.root, "--scratch", self.scratch)[1]["members"]  # noqa: E731
        self.assertEqual(inspect(), files[:-1])
        (folder / files[-1]).write_bytes(data)
        self.assertEqual(inspect("--member", files[-1]), files[:-2] + files[-1:])

    def test_the_next_id_of_a_name_is_no_windows_device_either(self):
        with mock.patch.object(model_tool, "taken", lambda library: {"com"}): self.assertEqual(model_tool.new_id(self.library, "COM"), "com10")

    def test_a_motion_an_import_refuses_for_its_length_is_not_offered(self):
        import base64, struct
        self.base(); path = self.root / "moves.gltf"
        for lengths, offered in (((0, 1, 2), [1, 2]), ((0, 1, 400), [1]), ((1, 0), None), ((0, 0), None)):
            keys = b"".join(struct.pack("<2f", 0, length) for length in lengths); channel = dict(sampler=0, target=dict(node=0, path="rotation"))
            path.write_text(json.dumps(dict(nodes=[{}], buffers=[dict(uri="data:;base64," + base64.b64encode(keys).decode(), byteLength=len(keys))],
                                            bufferViews=[dict(buffer=0, byteLength=len(keys))],
                                            accessors=[dict(bufferView=0, byteOffset=8 * i, componentType=5126, count=2, type="SCALAR") for i in range(len(lengths))],
                                            animations=[dict(samplers=[dict(input=i)], channels=[channel]) for i in range(len(lengths))])), encoding="utf-8")
            code, told = self.run_tool("inspect", path, "--library", self.library.root, "--scratch", self.scratch); takes = told.get("takes")
            with self.subTest(lengths=lengths): self.assertEqual((code, told["kind"], takes and [take["index"] for take in takes]), (0, "motion", offered))

    def test_a_model_whose_animation_cannot_be_read_is_still_a_model(self):
        import struct
        self.base(); data = self.vrm().read_bytes(); size = struct.unpack_from("<I", data, 12)[0]
        doc = json.loads(data[20:20 + size]); at = len(doc["accessors"])
        doc["accessors"] += [dict(componentType=5126, count=2, type="SCALAR"), dict(componentType=5126, count=2, type="VEC4")]
        channel = dict(sampler=0, target=dict(node=0, path="rotation"))
        for animation in (dict(channels=[channel], samplers=[dict(input=at, output=at + 1)]), dict(channels=[])):
            text = json.dumps(dict(doc, animations=[animation])).encode(); text += b" " * (-len(text) % 4)
            path = self.root / "moving.glb"
            path.write_bytes(struct.pack("<4s4I", b"glTF", 2, 20 + len(text) + len(data) - 20 - size, len(text), 0x4E4F534A) + text + data[20 + size:])
            code, told = self.run_tool("inspect", path, "--library", self.library.root, "--scratch", self.scratch)
            self.assertEqual((code, told.get("kind"), told.get("also")), (0, "model", ["motion"]))
