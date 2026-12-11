"""motion_tool probes and scans motion sources and finds its packaged tools; motion_fixture builds the motion package other tests import into."""
import importlib.util
import io
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_character_library import fixture, tool_command, tree

REPO = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(REPO / "characters/packaging"), str(REPO / "characters"),
                str(REPO / "characters/Tests/Python")]

NUMPY = importlib.util.find_spec("numpy") is not None
needs_numpy = unittest.skipUnless(NUMPY, "the importer needs numpy; run with .local/venvs/pipeline/bin/python3")


def motion_fixture(root, cid="fixture", rows=1, rig=None):
    """test_character_library's package source tree with what the importer extends: a rig, one idle clip and the action
    files; support.pack makes it a package file.

    A rig with nodes gets test_vmd_import's humanoid.json of it."""
    fixture(root, cid)
    def put(path, value):
        data = value if isinstance(value, bytes) else (json.dumps(value, ensure_ascii=False) + "\n").encode()
        target = root / path; target.parent.mkdir(parents=True, exist_ok=True); target.write_bytes(data)
        return dict(file=path)
    source = put("source/manifest.json", {"schema": "endfield-native-character-manifest-v1", "draws": []})
    lengths = {"idle": (1.0, True)}
    clips = [dict(put("actor/clips/%s.json" % name, {"schema": "metal-actor-clip-v1", "name": name,
        "keys": put("actor/clips/%s.keys" % name, b"EFKEY001"), "oracle": put("actor/clips/%s.oracle" % name, b"EFPOSE01")}),
        name=name, length=length, loop=loop) for name, (length, loop) in lengths.items()]
    archive = put("actor/manifest.json", {"schema": "metal-actor-source-export-v1",
        "rig": put("actor/rig.json", rig or {"schema": "metal-actor-rig-v1", "nodes": []}),
        "clips": clips})
    row = lambda i: {"id": "fixture_%d" % i, "name": "idle", "section": "idle", "clips": ["idle"] if i == 0 else []}
    actions = lambda items: {"schema": "endfield-character-actions-v1", "actions": items}
    humanoid = {}
    if rig and rig["nodes"]:
        from test_vmd_import import humanoid_map
        humanoid = {"humanoid.json": humanoid_map(rig)}
    animation = {"actions.json": actions([row(i) for i in range(rows)]),
                 "intent-motion-map.json": {"clips": {"idle": {}}}, **humanoid}
    interaction = {"actions.json": actions([]), "motion-metadata.json": {"clips": {}}, "blend-times.json": {"clips": {}}}
    pack = put("presentation.json", {"schema": "endfield-character-pack/v1", "id": cid, "render": {"manifest": source},
        "appearances": [{"id": "default"}],
        "animation": {"palette_contract": put("animation/palette.json", {"clips": [{"name": name, "loop": loop, "length": length}
                                                                                   for name, (length, loop) in lengths.items()], "meshes": []}),
                      "data": [put("animation/" + name, value) for name, value in animation.items()]},
        "interaction": {"data": [put("interaction/" + name, value) for name, value in interaction.items()]}})
    entry = dict(id=cid, default_clip="idle", default_appearance="default", presentation=pack, actor_archive=archive, source=source,
        library=put("programs/manifest.json", {"schema": "metal-program-library-v1", "programs": []}),
        graph=put("graph/frame-graph.json", {"schema": "metal-frame-graph-v1", "passes": []}),
        lighting=put("lighting/lighting.json", {"schema": "metal-product-lighting/v1", "sphere_source": put("lighting/sphere.json", {})}))
    put("bundle.json", {"schema": "metal-native-character-bundle/v1", "characters": [entry]})


class MotionToolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def vmd(self, seconds=1, name="dance.vmd", model=""):
        from agentic_complex_build.mmd.io import Vmd, BoneKey, write_vmd
        path = self.root / name
        write_vmd(Vmd(model=model, bones=[BoneKey("上半身", 0, (0, 0, 0), (0, 0, 0, 1)),
                             BoneKey("上半身", 30 * seconds, (0, 0, 0), (0, math.sin(.2), 0, math.cos(.2)))]), path)
        return path

    def success(self, result):
        """The result line."""
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout.splitlines()[-1])

    def failure(self, result):
        self.assertNotEqual(result.returncode, 0)
        doc = json.loads(result.stderr.strip().splitlines()[-1])
        self.assertEqual(sorted(doc), ["detail", "ok", "reason"]); self.assertIs(doc["ok"], False)
        return doc

    @needs_numpy
    def test_probe_reads_a_vmd_without_a_library(self):
        doc = self.success(tool_command("motion_tool.py", "probe", "--source", str(self.vmd())))
        self.assertEqual(doc, dict(ok=True, format="vmd", takes=[dict(index=0, name="dance.vmd", duration_s=1.0, frames=31, frame_rate=30.0)],
                                   has_face=False, has_camera=False, warnings=[]))

    def wav(self, name):
        path = self.root / name
        with wave.open(str(path), "wb") as audio:
            audio.setparams((2, 2, 48000, 0, "NONE", "not compressed")); audio.writeframes(bytes(4 * 48000))
        return path

    def camera_vmd(self):
        from agentic_complex_build.mmd.io import Vmd, write_vmd
        path = self.root / "camera.vmd"
        key = lambda frame, distance: (frame, distance, (0, 10, 0), (0, 0, 0), bytes([20, 107, 20, 107] * 6), 30, 0)
        write_vmd(Vmd(cameras=[key(0, -45.), key(10, -30.), key(11, -50.)]), path)
        return path

    @needs_numpy
    def test_mmd_scan_sorts_a_folder_into_bodies_cameras_and_audio(self):
        folder = self.root / "サンプルダンス"; (folder / "Camera/cam").mkdir(parents=True); (folder / "__MACOSX").mkdir()
        shutil.copyfile(self.vmd(seconds=2, model="サンプルモデルA"), folder / "Dance_Full_SampleDancerA_v1.1[f-19].vmd")
        shutil.copyfile(self.vmd(model="サンプルモデルB"), folder / "Dance_Full_SampleDancerB_v1.1[f-19].vmd")
        shutil.copyfile(self.camera_vmd(), folder / "Camera/cam/cam.vmd"); shutil.copyfile(self.wav("inst.wav"), folder / "inst.wav")
        (folder / "Readme.txt").write_text("hi", encoding="utf-8"); (folder / ".DS_Store").write_bytes(b"x")
        (folder / "__MACOSX/._inst.wav").write_bytes(b"x"); (folder / "broken.vmd").write_bytes(b"not a motion")
        unpack = self.root / "unpacked"
        doc = self.success(tool_command("motion_tool.py", "mmd-scan", "--source", str(folder), "--unpack-to", str(unpack)))
        folder = folder.resolve()
        self.assertEqual(doc, dict(ok=True, title="サンプルダンス", root=str(folder),
            bodies=[dict(path=str(folder / "Dance_Full_SampleDancerA_v1.1[f-19].vmd"), name="Dance_Full_SampleDancerA_v1.1[f-19].vmd",
                         label="SampleDancerA", model="サンプルモデルA", duration_s=2.0, place_frame=-19, has_morph=False),
                    dict(path=str(folder / "Dance_Full_SampleDancerB_v1.1[f-19].vmd"), name="Dance_Full_SampleDancerB_v1.1[f-19].vmd",
                         label="SampleDancerB", model="サンプルモデルB", duration_s=1.0, place_frame=-19, has_morph=False)],
            faces=[], cameras=[dict(path=str(folder / "Camera/cam/cam.vmd"), name="cam.vmd", duration_s=11 / 30, place_frame=None)],
            audio=[dict(path=str(folder / "inst.wav"), name="inst.wav")],
            ignored=[dict(name="Readme.txt", reason="not_motion"), dict(name="broken.vmd", reason="bad_vmd")],
            suggested=dict(body=0, face=None, camera=0, audio=0, bgm_start_s=-0.633)))

    @needs_numpy
    def test_mmd_scan_extracts_a_zip_into_the_folder_it_creates(self):
        archive = self.root / "set.zip"
        with zipfile.ZipFile(archive, "w") as z: z.write(self.vmd(), "set/dance.vmd"); z.write(self.wav("song.wav"), "set/song.wav")
        unpack = self.root / "unpacked"
        scan = lambda *paths: tool_command("motion_tool.py", "mmd-scan", "--source", str(paths[0]), *[a for p in paths[1:] for a in ("--extra", str(p))],
                                           "--unpack-to", str(unpack))
        doc = self.success(scan(archive))
        self.assertEqual((doc["title"], doc["root"], [b["name"] for b in doc["bodies"]], [a["name"] for a in doc["audio"]]),
                         ("set", str(unpack.resolve()), ["dance.vmd"], ["song.wav"]))
        self.assertTrue(Path(doc["bodies"][0]["path"]).is_relative_to(unpack.resolve()))
        self.assertEqual(self.failure(scan(archive))["reason"], "bad_source")
        shutil.rmtree(unpack)
        self.assertEqual(self.failure(scan(self.wav("song.wav"), self.camera_vmd()))["detail"], "no body motion")

    def installed(self, others=()):
        """A library with motion_fixture installed on a rig a VMD can drive, and a function running motion_tool on it
        (as character= names, else fixture); others are installed the same way."""
        from character_library import Library
        from support import pack
        from test_vmd_import import authored_rig
        library = Library(self.root / "library")
        for cid in ("fixture", *others):
            motion_fixture(self.root / cid, cid, rig=authored_rig()); library.install(pack(self.root / cid))
        return library, lambda command, *args, character="fixture": self.success(tool_command(
            "motion_tool.py", command, "--library", library.root, "--character", character, *args))

    def gltf(self, name):
        """test_bvh_import's CMU skeleton, its hips moving half a metre in a second: a .glb holds its buffer, a .gltf has it
        in a .bin beside it."""
        import struct
        from test_bvh_import import cmu_joints
        joints = cmu_joints()
        nodes = [dict(name=joint, translation=[c * .1 for c in offset],
                      children=[k for k, (_, parent, _) in enumerate(joints) if parent == joint]) for joint, _, offset in joints]
        hips = nodes[0]["translation"]
        blob = struct.pack("<2f", 0, 1) + struct.pack("<6f", *hips, hips[0], hips[1], hips[2] + .5)
        doc = dict(asset=dict(version="2.0"), nodes=nodes,
                   bufferViews=[dict(buffer=0, byteOffset=0, byteLength=8), dict(buffer=0, byteOffset=8, byteLength=24)],
                   accessors=[dict(bufferView=0, componentType=5126, count=2, type="SCALAR", min=[0], max=[1]),
                              dict(bufferView=1, componentType=5126, count=2, type="VEC3")],
                   animations=[dict(name="walk", samplers=[dict(input=0, output=1)],
                                    channels=[dict(sampler=0, target=dict(node=0, path="translation"))])])
        path = self.root / name
        if path.suffix == ".gltf":
            path.with_suffix(".bin").write_bytes(blob)
            path.write_text(json.dumps(dict(doc, buffers=[dict(uri=path.with_suffix(".bin").name, byteLength=len(blob))])), encoding="utf-8")
        else:
            text = json.dumps(dict(doc, buffers=[dict(byteLength=len(blob))])).encode(); text += b" " * (-len(text) % 4)
            path.write_bytes(struct.pack("<4sII", b"glTF", 2, 28 + len(text) + len(blob)) + struct.pack("<I4s", len(text), b"JSON") + text
                             + struct.pack("<I4s", len(blob), b"BIN\0") + blob)
        return path

    @needs_numpy
    def test_a_glb_and_a_gltf_beside_its_buffer_import_and_each_is_kept_as_one_glb(self):
        library, motion = self.installed()
        for source in (self.gltf("walk.glb"), self.gltf("run.gltf")):
            with self.subTest(source=source.name):
                self.assertEqual(motion("import", "--source", source)["format"], "gltf")
        kept = library.imports_dir("fixture") / "motion"
        self.assertEqual(sorted(path.name for path in kept.iterdir()), ["imports.json", "run.glb", "walk.glb"])

    @needs_numpy
    def test_a_bvh_with_the_name_of_a_vmd_keeps_the_vmds_music_through_its_import_and_removal(self):
        import motion_tool
        from test_bvh_import import cmu_bvh_text
        library, motion = self.installed()
        pack = lambda: motion_tool.pack_folder(library.package("fixture"))[1]
        music = lambda: {track["action"]: track["audio"]["file"] for track in
                         json.loads((pack() / "animation/motion-media.json").read_text(encoding="utf-8"))["tracks"]}
        wav = lambda action: (pack() / music()[action]).read_bytes()
        dance = motion("import", "--source", self.vmd(name="walk.vmd"), "--bgm", self.wav("a.wav"))["action"]["id"]
        before = wav(dance)
        (self.root / "walk.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        walk = motion("import", "--source", self.root / "walk.bvh", "--bgm", self.wav("b.wav"))["action"]["id"]
        self.assertNotEqual(music()[dance], music()[walk])
        self.assertEqual(wav(dance), before)
        motion("remove", "--action", walk)
        self.assertEqual(wav(dance), before)

    @needs_numpy
    def test_a_removed_vmd_leaves_the_overlay_as_it_was_before_the_import(self):
        library, motion = self.installed()
        overlay = library.package("fixture").overlay
        imported = motion("import", "--source", self.vmd())
        self.assertTrue(overlay.is_dir())
        motion("remove", "--action", imported["action"]["id"])
        self.assertFalse(overlay.exists(), tree(overlay) if overlay.exists() else None)

    @needs_numpy
    def test_a_vmd_imported_again_after_its_removal_gets_its_id_back(self):
        library, motion = self.installed()
        first = motion("import", "--source", self.vmd())["action"]["id"]
        motion("remove", "--action", first)
        self.assertEqual(motion("import", "--source", self.vmd())["action"]["id"], first)
        motion("remove", "--action", first)
        self.assertEqual(motion("list")["motions"], [])

    @needs_numpy
    def test_another_dance_under_a_removed_file_name_takes_no_id_another_character_still_plays(self):
        library, motion = self.installed(others=["second"])
        first = motion("import", "--source", self.vmd())["action"]["id"]
        self.assertEqual(motion("mmd-sync", character="second")["baked"], [first])
        motion("remove", "--action", first)
        self.assertNotEqual(motion("import", "--source", self.vmd(seconds=2))["action"]["id"], first)

    @needs_numpy
    def test_two_dances_of_one_character_both_read_their_import_reports(self):
        import motion_tool
        library, motion = self.installed()
        motion("import", "--source", self.vmd())
        motion("import", "--source", self.vmd(seconds=2))
        self.assertEqual(len(motion_tool.vmd_reports(library.package("fixture"))), 2)
        self.assertEqual(len(motion("list")["motions"]), 2)

    @needs_numpy
    def test_a_chain_proposal_of_the_installed_package_applies_without_an_overlay(self):
        import argparse
        from unittest import mock
        import motion_tool
        library, _ = self.installed()
        package = library.package("fixture")
        self.assertFalse(package.overlay.exists())
        proposal = self.root / "proposal.json"
        proposal.write_text(json.dumps(dict(schema="endfield-motion-chain-proposal/v1", character="fixture", package_key=package.key_text,
                                            edits=[dict(op="blend", clip="idle", seconds=0.5)])), encoding="utf-8")
        chain_edit = motion_tool.motion_import(".chain_edit")
        args = lambda check: argparse.Namespace(library=library.root, character="fixture", proposal=proposal, check=check)
        # A blend edit changes no chain; the fixture's clips are no motion the graph builder reads.
        with mock.patch.object(chain_edit, "pack_graph", lambda *a, **k: dict(chains={})):
            self.assertTrue(motion_tool.chain(args(True))["ok"])
            self.assertTrue(motion_tool.chain(args(False))["ok"])
        self.assertTrue(package.overlay.exists())

    @needs_numpy
    def test_a_motion_change_built_before_another_publish_is_refused_and_the_other_overlay_stays(self):
        import contextlib
        from unittest import mock
        from character_library import write_json
        import motion_tool
        library, motion = self.installed(others=["second"])
        first = motion("import", "--source", self.vmd())["action"]["id"]
        pipeline, edit, chain_edit = (motion_tool.motion_import(suffix) for suffix in (".pipeline", ".edit", ".chain_edit"))
        proposal = self.root / "proposal.json"
        def racing(module, name, character, n):
            """module.name, after which another tool publishes character's overlay with a file of its own at its top, where
            the overlay directory's mtime, its key, changes."""
            original = getattr(module, name)
            def run(*args, **kwargs):
                result = original(*args, **kwargs)
                package = library.package(character)
                stage = motion_tool.on_stage(package, self.root / ("race-%d" % n)).overlay
                write_json(stage / ("race-%d.json" % n), {"appearance": "race"})
                library.publish_overlay(character, stage, built_from=package.key_text)
                return result
            return mock.patch.object(module, name, run)
        cases = [(edit, "edit_package", "fixture", ["rename", "--action", first, "--title", "renamed"]),
                 (edit, "edit_package", "fixture", ["mmd-media", "--action", first, "--no-bgm"]),
                 (chain_edit, "chain_package", "fixture", ["chain", "--proposal", proposal]),
                 (pipeline, "import_file", "second", ["mmd-sync"]),
                 (pipeline, "import_file", "fixture", ["import", "--source", self.vmd(seconds=2)])]
        for n, (module, name, character, command) in enumerate(cases):
            with self.subTest(command=command[0]):
                proposal.write_text(json.dumps(dict(schema="endfield-motion-chain-proposal/v1", character="fixture",
                    package_key=library.package("fixture").key_text, edits=[dict(op="blend", clip="idle", seconds=0.5)])), encoding="utf-8")
                argv = ["motion_tool.py", command[0], "--library", library.root, "--character", character, *command[1:]]
                errors = io.StringIO()
                with racing(module, name, character, n), mock.patch.object(chain_edit, "pack_graph", lambda *a, **k: dict(chains={})), \
                        mock.patch.object(sys, "argv", [str(arg) for arg in argv]), contextlib.redirect_stderr(errors):
                    self.assertEqual(motion_tool.main(), 2)
                self.assertIn("upgrade_base_changed", errors.getvalue())
                self.assertTrue((library.package(character).root / ("race-%d.json" % n)).is_file())

    def test_windows_decodes_music_with_the_music_tool_and_an_aiff_as_a_wav(self):
        """prepare_music on Windows runs music-decode (Media Foundation), which reads no AIFF, as AAC_MUSIC_TOOL names it."""
        import os
        from unittest import mock
        from character_library import PackageError
        from agentic_complex_build import import_vmd
        from test_music_decode import aiff
        tool = self.root / "music-decode.exe"; tool.write_bytes(b"")
        calls = []
        def run(argv, **options):
            with wave.open(argv[1], "rb") as source: calls.append((argv, source.getparams()[:3]))
            shutil.copyfile(self.wav("decoded.wav"), argv[2])
            return subprocess.CompletedProcess(argv, 0, "", "")
        song, sound = self.wav("song.wav"), aiff(self.root / "song.aiff", [0, 0], 2, 44100)
        with mock.patch.object(sys, "platform", "win32"), mock.patch("subprocess.run", side_effect=run):
            with mock.patch.dict(os.environ, AAC_MUSIC_TOOL=str(tool)):
                for source in (song, sound): import_vmd.prepare_music(source, self.root / "music.wav", 0, .5)
            with mock.patch.dict(os.environ, AAC_MUSIC_TOOL=str(self.root / "absent.exe")), \
                    self.assertRaisesRegex(PackageError, "^bgm_decoder_missing$"):
                import_vmd.prepare_music(song, self.root / "music.wav", 0, .5)
        [(first, wav_params), (second, aiff_params)] = calls
        self.assertEqual((first[:2], wav_params), ([str(tool), str(song)], (2, 2, 48000)))
        self.assertEqual((second[0], Path(second[1]).name, aiff_params), (str(tool), "aiff.wav", (2, 2, 44100)))
        with wave.open(str(self.root / "music.wav"), "rb") as audio: self.assertEqual((audio.getnframes(), audio.getframerate()), (24000, 48000))


class PackagedFbxToolTest(unittest.TestCase):
    def test_the_packaged_fbx_tool_is_an_exe_on_windows(self):
        import os
        from unittest import mock
        import motion_tool
        with tempfile.TemporaryDirectory() as root:
            agentd = Path(root) / "agentd"
            (Path(root) / "content").mkdir()
            (Path(root) / "content/import_vmd.py").write_text("", encoding="utf-8")
            self.addCleanup(motion_tool.importer.cache_clear)  # importer() runs once per process
            for platform, name in (("win32", "fbx-motion.exe"), ("darwin", "fbx-motion")):
                with mock.patch.object(motion_tool, "AGENTD", agentd), mock.patch.object(sys, "platform", platform), \
                        mock.patch.dict(os.environ), mock.patch.object(sys, "path", list(sys.path)):
                    os.environ.pop("AAC_FBX_TOOL", None)
                    motion_tool.importer.cache_clear()
                    self.assertEqual(motion_tool.importer(), "content")
                    self.assertEqual(Path(os.environ["AAC_FBX_TOOL"]).name, name)

    def test_the_packaged_or_the_dev_music_tool_is_named_where_one_decodes_music(self):
        import os
        from unittest import mock
        import motion_tool
        with tempfile.TemporaryDirectory() as root:
            agentd = Path(root) / "agentd"
            (Path(root) / "content").mkdir()
            (Path(root) / "content/import_vmd.py").write_text("", encoding="utf-8")
            self.addCleanup(motion_tool.importer.cache_clear)  # importer() runs once per process
            for tool, expected in (("music-decode.exe", Path(root) / "tools/music-decode.exe"), (None, None)):
                with mock.patch.object(motion_tool, "AGENTD", agentd), mock.patch.object(motion_tool, "MUSIC_TOOL", tool), \
                        mock.patch.dict(os.environ), mock.patch.object(sys, "path", list(sys.path)):
                    os.environ.pop("AAC_MUSIC_TOOL", None)
                    motion_tool.importer.cache_clear()
                    motion_tool.importer()
                    self.assertEqual(os.environ.get("AAC_MUSIC_TOOL"), expected and str(expected))
            with mock.patch.object(motion_tool, "MUSIC_TOOL", "music-decode.exe"), mock.patch.dict(os.environ), \
                    mock.patch.object(sys, "path", list(sys.path)):
                os.environ.pop("AAC_MUSIC_TOOL", None)
                motion_tool.importer.cache_clear()
                motion_tool.importer()
                self.assertEqual(os.environ["AAC_MUSIC_TOOL"], str(motion_tool.dev_music_tool(motion_tool.AGENTD.parents[1] / "characters")))

    @needs_numpy
    def test_the_fbx_tool_output_is_read_as_utf8_whatever_the_code_page(self):
        """fbx-motion prints UTF-8; Windows decodes a text pipe in its ANSI code page (cp1252 here) unless told otherwise."""
        import os
        from unittest import mock
        import motion_tool
        def run(args, **options):
            data = output
            if options.get("text") or options.get("encoding"): data = data.decode(options.get("encoding") or "cp1252", options.get("errors") or "strict")
            return subprocess.CompletedProcess(args, 0, data, "")
        probe = dict(right_handed=True, takes=[dict(index=0, name="歩き", time_begin=0.0, time_end=1.0)])
        with mock.patch.dict(os.environ, AAC_FBX_TOOL=sys.executable), mock.patch("subprocess.run", side_effect=run):
            fbx = motion_tool.motion_import(".fbx")
            output = json.dumps(probe, ensure_ascii=False).encode("utf-8")
            self.assertEqual(fbx.probe(Path("walk.fbx"))["takes"][0]["name"], "歩き")
            output = b"\xff\n"
            with self.assertRaisesRegex(ValueError, "^bad_source: fbx_tool$"): fbx.probe(Path("walk.fbx"))


if __name__ == "__main__": unittest.main()
