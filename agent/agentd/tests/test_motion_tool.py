"""motion_tool probes and scans motion sources and finds its packaged tools; motion_fixture builds the motion package other tests import into."""
import hashlib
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
from test_character_library import fixture, tool_command
from character_library import write_json

REPO = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(REPO / "characters/packaging"), str(REPO / "characters"),
                str(REPO / "characters/Tests/Python")]

NUMPY = importlib.util.find_spec("numpy") is not None
needs_numpy = unittest.skipUnless(NUMPY, "the importer needs numpy; run with .local/venvs/pipeline/bin/python3")


def motion_fixture(root, cid="fixture", rows=1, rig=None, imported=(), motion=None, stale=()):
    """test_character_library's package with a runtime the importer can extend: a rig, one idle clip and the action files.

    imported: (actions.json row, provenance report) pairs written as an earlier import would have left them.
    motion: {"clips": {name: (length, loop)}} archive clips after idle, {"animation"|"interaction": {file: document}} data files
    that replace or follow the default ones, a None document leaving that file out, {"metadata": {name: fields}} replacing
    fields of a clip's metadata. A rig with nodes gets test_vmd_import's humanoid.json of it by default.
    stale: runtime paths of packaged files that no runtime document names."""
    motion = motion or {}
    doc = fixture(root, cid)
    shutil.rmtree(root / "runtime"); runtime = root / "runtime"
    def put(path, value, base=""):
        data = value if isinstance(value, bytes) else (json.dumps(value, ensure_ascii=False) + "\n").encode()
        target = runtime / path; target.parent.mkdir(parents=True, exist_ok=True); target.write_bytes(data)
        return dict(file=path[len(base):], sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data))
    source = put("render/source.json", {"schema": "endfield-native-character-manifest-v1", "draws": []})
    lengths = {"idle": (1.0, True), **motion.get("clips", {})}
    clips = [dict(put("clips/%s.json" % name, {"schema": "metal-actor-clip-v1", "name": name,
        "keys": put("clips/%s.keys" % name, b"EFKEY001"), "oracle": put("clips/%s.oracle" % name, b"EFPOSE01"),
        **motion.get("metadata", {}).get(name, {})}),
        name=name, length=length, loop=loop) for name, (length, loop) in lengths.items()]
    archive = put("actor.json", {"schema": "metal-actor-source-export-v1", "source_bundle_sha256": "0" * 64,
        "rig": put("rig.json", rig or {"schema": "metal-actor-rig-v1", "nodes": []}),
        "clips": clips})
    row = lambda i: {"id": "fixture_%d" % i, "name": "idle", "section": "idle", "clips": ["idle"] if i == 0 else []}
    actions = lambda items: {"schema": "endfield-character-actions-v1", "actions": items}
    humanoid = {}
    if rig and rig["nodes"]:
        from test_vmd_import import humanoid_map
        humanoid = {"humanoid.json": humanoid_map(rig)}
    animation = {"actions.json": actions([row(i) for i in range(rows)] + [x for x, _ in imported]),
                 "intent-motion-map.json": {"clips": {"idle": {}}}, **humanoid, **motion.get("animation", {})}
    interaction = {"actions.json": actions([]), "motion-metadata.json": {"clips": {}}, "blend-times.json": {"clips": {}},
                   **motion.get("interaction", {})}
    animation, interaction = ({k: v for k, v in data.items() if v is not None} for data in (animation, interaction))
    named = lambda path, value, base: {"file": put(path, value, base)["file"]}
    pack = put("pack.json", {"schema": "endfield-character-pack/v1", "id": cid, "render": {"manifest": {"file": "source.json"}},
        "appearances": [{"id": "default"}],
        "animation": {"palette_contract": named("animation/palette.json", {"clips": [{"name": name, "loop": loop, "length": length}
                                                                                     for name, (length, loop) in lengths.items()], "meshes": []}, "animation/"),
                      "data": [named("animation/" + name, value, "animation/") for name, value in animation.items()]},
        "interaction": {"data": [named("interaction/" + name, value, "interaction/") for name, value in interaction.items()]}})
    entry = dict(id=cid, default_clip="idle", default_appearance="default", presentation=pack, actor_archive=archive, source=source,
        library=put("programs.json", {"schema": "metal-program-library-v1", "programs": []}),
        graph=put("graph.json", {"schema": "metal-frame-graph-v1", "manifest_sha256": source["sha256"], "passes": []}),
        lighting=put("lighting.json", {"schema": "metal-product-lighting/v1", "sphere_source": put("sphere.json", {})}))
    for path in stale: put(path, b"stale")
    put("bundle.json", {"schema": "metal-native-character-bundle/v1", "characters": [entry]})
    for action, report in imported:
        path = root / "provenance" / ("vmd-%s.json" % action["id"][len("mmd_"):]); path.parent.mkdir(exist_ok=True)
        write_json(path, report)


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
            for platform, name in (("win32", "fbx-motion.exe"), ("darwin", "fbx-motion")):
                with mock.patch.object(motion_tool, "AGENTD", agentd), mock.patch.object(sys, "platform", platform), \
                        mock.patch.dict(os.environ), mock.patch.object(sys, "path", list(sys.path)):
                    os.environ.pop("AAC_FBX_TOOL", None)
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
            for tool, expected in (("music-decode.exe", Path(root) / "tools/music-decode.exe"), (None, None)):
                with mock.patch.object(motion_tool, "AGENTD", agentd), mock.patch.object(motion_tool, "MUSIC_TOOL", tool), \
                        mock.patch.dict(os.environ), mock.patch.object(sys, "path", list(sys.path)):
                    os.environ.pop("AAC_MUSIC_TOOL", None)
                    motion_tool.importer()
                    self.assertEqual(os.environ.get("AAC_MUSIC_TOOL"), expected and str(expected))
            with mock.patch.object(motion_tool, "MUSIC_TOOL", "music-decode.exe"), mock.patch.dict(os.environ), \
                    mock.patch.object(sys, "path", list(sys.path)):
                os.environ.pop("AAC_MUSIC_TOOL", None)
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
