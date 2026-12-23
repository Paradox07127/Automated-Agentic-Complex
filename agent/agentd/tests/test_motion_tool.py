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
        from agentic_complex_build.mmd.io import Vmd, BoneKey
        from mmd_fixtures import write_vmd
        path = self.root / name
        write_vmd(Vmd(model=model, bones=[BoneKey("上半身", 0, (0, 0, 0), (0, 0, 0, 1)),
                             BoneKey("上半身", 30 * seconds, (0, 0, 0), (0, math.sin(.2), 0, math.cos(.2)))]), path)
        return path

    def success(self, result):
        """The result line."""
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout.splitlines()[-1])

    def wav(self, name):
        path = self.root / name
        with wave.open(str(path), "wb") as audio:
            audio.setparams((2, 2, 48000, 0, "NONE", "not compressed")); audio.writeframes(bytes(4 * 48000))
        return path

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
    def test_the_same_bvh_imported_again_is_already_imported_and_adds_no_row(self):
        from test_bvh_import import cmu_bvh_text
        library, motion = self.installed()
        (self.root / "walk.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        walk = motion("import", "--source", self.root / "walk.bvh")["action"]["id"]
        again = tool_command("motion_tool.py", "import", "--library", library.root, "--character", "fixture",
                             "--source", self.root / "walk.bvh")
        self.assertNotEqual(again.returncode, 0, again.stdout)
        self.assertIn("already_imported", again.stderr)
        self.assertEqual([row["id"] for row in motion("list")["motions"]], [walk])

    @needs_numpy
    def test_a_removed_vmd_leaves_the_overlay_as_it_was_before_the_import(self):
        library, motion = self.installed()
        overlay = library.package("fixture").overlay
        imported = motion("import", "--source", self.vmd())
        self.assertTrue(overlay.is_dir())
        motion("remove", "--action", imported["action"]["id"])
        self.assertFalse(overlay.exists(), tree(overlay) if overlay.exists() else None)

    @needs_numpy
    def test_another_dance_under_a_removed_file_name_takes_no_id_another_character_still_plays(self):
        library, motion = self.installed(others=["second"])
        first = motion("import", "--source", self.vmd())["action"]["id"]
        self.assertEqual(motion("mmd-sync", character="second")["baked"], [first])
        motion("remove", "--action", first)
        self.assertNotEqual(motion("import", "--source", self.vmd(seconds=2))["action"]["id"], first)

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

    @needs_numpy
    def test_a_vmd_import_cut_after_its_publish_keeps_its_dance_and_one_failing_before_leaves_no_entry(self):
        import contextlib
        from unittest import mock
        import motion_tool
        library, motion = self.installed()
        original = motion_tool.Library.publish_overlay
        def cut(published):
            def publish(self, *args, **kwargs):
                if published: original(self, *args, **kwargs)
                raise OSError("cut")
            return publish
        def imported(source, published):
            argv = ["motion_tool.py", "import", "--library", library.root, "--character", "fixture", "--source", source]
            with mock.patch.object(motion_tool.Library, "publish_overlay", cut(published)), \
                    mock.patch.object(sys, "argv", [str(a) for a in argv]), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(motion_tool.main(), 2)
        entries = lambda: [e["id"] for e in motion_tool.load_mmd(library)["entries"] if e["removed_at"] is None]
        rows = lambda: set(motion_tool.mmd_rows(library.package("fixture")))
        imported(self.vmd(name="early.vmd"), published=False)
        self.assertEqual((entries(), rows()), ([], set()))
        imported(self.vmd(name="late.vmd"), published=True)
        self.assertEqual(entries(), ["mmd_late"])
        self.assertEqual(rows(), {"mmd_late"})
        self.assertEqual(motion("mmd-sync")["removed"], [])
        self.assertEqual(rows(), {"mmd_late"})

    @needs_numpy
    def test_a_bake_failure_stays_until_its_package_or_its_music_changes(self):
        import motion_tool
        from character_library import write_json
        library, motion = self.installed(others=["second"])
        failing = motion("import", "--source", self.vmd(name="failing.vmd"))["action"]["id"]
        motion("import", "--source", self.vmd(name="fresh.vmd"))
        doc = motion_tool.load_mmd(library)
        entry = next(e for e in doc["entries"] if e["id"] == failing)
        entry["failures"]["second"] = dict(reason="bad_source", detail="bad", package_key=library.package("second").key_text)
        write_json(library.root / "mmd-library/index.json", doc)
        listed = lambda: self.success(tool_command("motion_tool.py", "mmd-list", "--library", library.root))["entries"]
        state = lambda: next(c["state"] for e in listed() if e["id"] == failing
                             for c in e["characters"] if c["id"] == "second")
        # The other dance's bake publishes a new package; the earlier failure still holds for it.
        self.assertEqual(motion("mmd-sync", character="second")["baked"], ["mmd_fresh"])
        self.assertEqual(state(), "failed")
        motion("mmd-media", "--action", failing, "--no-bgm")
        self.assertEqual(state(), "pending")

    @needs_numpy
    def test_a_dance_refused_for_a_full_table_is_baked_once_a_removal_makes_room(self):
        import motion_tool
        from character_library import write_json
        library, motion = self.installed(others=["second"])
        room = motion("import", "--source", self.vmd(name="room.vmd"))["action"]["id"]
        full = motion("import", "--source", self.vmd(name="full.vmd"))["action"]["id"]
        doc = motion_tool.load_mmd(library)
        entry = next(e for e in doc["entries"] if e["id"] == full)
        entry["failures"]["second"] = dict(reason="too_many_actions", detail="full", package_key=library.package("second").key_text)
        write_json(library.root / "mmd-library/index.json", doc)
        self.assertEqual(motion("mmd-sync", character="second")["baked"], [room])
        motion("remove", "--action", room)
        self.assertEqual(motion("mmd-sync", character="second")["removed"], [room])
        self.assertEqual(motion("mmd-sync", character="second")["baked"], [full])

    def import_in_process(self, library, *args):
        """motion_tool import on fixture run in this process, so a test's patches reach it; its exit code."""
        import contextlib
        from unittest import mock
        import motion_tool
        argv = ["motion_tool.py", "import", "--library", library.root, "--character", "fixture", *args]
        with mock.patch.object(sys, "argv", [str(a) for a in argv]), contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()):
            return motion_tool.main()

    @needs_numpy
    def test_a_vmd_import_whose_character_is_removed_before_its_publish_fails_leaves_no_entry(self):
        from unittest import mock
        import motion_tool
        library, _ = self.installed()
        def removed(self, character, *args, **kwargs):
            self.remove(character)
            raise OSError("cut")
        with mock.patch.object(motion_tool.Library, "publish_overlay", removed):
            self.assertEqual(self.import_in_process(library, "--source", self.vmd()), 2)
        self.assertEqual(motion_tool.load_mmd(library)["entries"], [])

    @needs_numpy
    def test_the_music_of_a_vmd_import_stays_when_an_old_source_cannot_be_deleted(self):
        from unittest import mock
        import motion_tool
        library, _ = self.installed()
        sources = library.root / "mmd-library/sources"; sources.mkdir(parents=True)
        (sources / "held.vmd").write_bytes(b"another process holds it open")
        unlink = Path.unlink
        def held_open(path, *args, **kwargs):
            if path.name == "held.vmd": raise PermissionError(13, "The process cannot access the file")
            return unlink(path, *args, **kwargs)
        with mock.patch.object(Path, "unlink", held_open):
            self.assertEqual(self.import_in_process(library, "--source", self.vmd(), "--bgm", self.wav("song.wav")), 0)
        [entry] = motion_tool.load_mmd(library)["entries"]
        self.assertTrue((sources / entry["bgm"]["file"]).is_file())
        self.assertEqual(sorted(path.name for path in sources.iterdir()), sorted([entry["source"]["file"], entry["bgm"]["file"], "held.vmd"]))

    @needs_numpy
    def test_a_new_version_takes_the_chain_edits_its_clips_can_take(self):
        import contextlib
        from unittest import mock
        import motion_tool
        from character_library import MOTION_MAP, read_json
        from support import pack
        from test_vmd_import import authored_rig
        library, motion = self.installed()
        dance = motion("import", "--source", self.vmd())["action"]["id"]
        clip = next(row["clips"][0] for row in read_json(motion_tool.pack_folder(library.package("fixture"))[1] / "animation/actions.json")["actions"]
                    if row["id"] == dance)
        chain_edit = motion_tool.motion_import(".chain_edit")
        proposal = self.root / "proposal.json"
        proposal.write_text(json.dumps(dict(schema=chain_edit.SCHEMA, character="fixture", package_key=library.package("fixture").key_text,
                                            edits=[dict(op="set", clip="idle", hold=2.5, exit=clip)])), encoding="utf-8")
        argv = ["motion_tool.py", "chain", "--library", library.root, "--character", "fixture", "--proposal", proposal]
        newer = self.root / "newer"
        motion_fixture(newer, rig=authored_rig()); definition = json.loads((newer / "character.json").read_bytes())
        (newer / "character.json").write_text(json.dumps(dict(definition, version="9.0.0")), encoding="utf-8")
        with mock.patch.object(chain_edit, "pack_graph", lambda *a, **k: dict(chains={})):
            with mock.patch.object(sys, "argv", [str(a) for a in argv]), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(motion_tool.main(), 0)
            # The dance is the shared library's, which mmd-sync bakes into the new version later: the exit to it stays behind.
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                _, _, chains_left = library.install(pack(newer), replace=True)
        package = library.package("fixture")
        self.assertEqual(package.version, "9.0.0")
        self.assertEqual(errors.getvalue(), "fixture: chain edits of idle not carried over\n")
        self.assertEqual(chains_left, 1, "the exit to the dance is left out, the hold is carried")
        self.assertEqual(read_json(package.root / MOTION_MAP)["clips"]["idle"], {"hold_seconds": 2.5})

    @needs_numpy
    def test_the_mmd_list_answers_while_an_import_runs(self):
        import motion_tool
        library, motion = self.installed()
        dance = motion("import", "--source", self.vmd())["action"]["id"]
        with motion_tool.import_lock(library):
            listed = self.success(tool_command("motion_tool.py", "mmd-list", "--library", library.root))["entries"]
        self.assertEqual([e["id"] for e in listed], [dance])

    @needs_numpy
    def test_the_loudness_lane_reads_long_music_a_little_at_a_time(self):
        import tracemalloc
        import motion_tool
        path, rate = self.root / "long.wav", 48000
        with wave.open(str(path), "wb") as audio:
            audio.setparams((2, 2, rate, 0, "NONE", "not compressed"))
            audio.writeframes(bytes(4 * rate * 30) + b"\xe8\x03" * (2 * rate * 30))
        tracemalloc.start(); self.addCleanup(tracemalloc.stop)
        self.assertEqual(motion_tool.loudness_lane(path, 60.0, 4), [0.0, 0.0, 1.0, 1.0])
        self.assertLess(tracemalloc.get_traced_memory()[1], 8 * 1024 ** 2)

    def test_restore_takes_back_the_structure_edits_and_keeps_the_imports(self):
        from unittest import mock
        import motion_tool
        from support import pack
        library, motion = self.installed()
        action = motion("import", "--source", self.vmd())["action"]["id"]
        def documents():
            overlay = library.package("fixture").overlay
            return {path.relative_to(overlay).as_posix(): json.loads(path.read_bytes()) for path in overlay.rglob("*.json")}
        imported, proposal = documents(), self.root / "proposal.json"
        clip = next(row["clips"][0] for row in imported["animation/actions.json"]["actions"] if row["id"] == action)
        chain_edit = motion_tool.motion_import(".chain_edit")
        def chain(*edits):
            proposal.write_text(json.dumps(dict(schema=chain_edit.SCHEMA, character="fixture",
                package_key=library.package("fixture").key_text, edits=list(edits))), encoding="utf-8")
            argv = ["motion_tool.py", "chain", "--library", library.root, "--character", "fixture", "--proposal", proposal]
            with mock.patch.object(chain_edit, "pack_graph", lambda *a, **k: dict(chains={})), mock.patch.object(sys, "argv", [str(a) for a in argv]):
                self.assertEqual(motion_tool.main(), 0)
        newer = self.root / "newer"
        motion_fixture(newer); definition = json.loads((newer / "character.json").read_bytes())
        (newer / "character.json").write_text(json.dumps(dict(definition, version="9.0.0")), encoding="utf-8")
        newer, same = pack(newer), library.package("fixture").path
        flags = lambda: (library.package("fixture").chains_edited(), library.check(newer)["chains_lost"], library.check(same)["chains_lost"])  # noqa: E731
        self.assertEqual(flags(), (False, False, False))
        chain(dict(op="set", clip="idle", next=clip))
        self.assertEqual(flags(), (True, True, False))
        chain(dict(op="restore"))
        self.assertEqual(flags(), (False, False, False))
        self.assertEqual(documents(), imported)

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

    @needs_numpy
    def test_an_fbx_tool_past_its_time_is_a_bad_source(self):
        import os
        from unittest import mock
        import motion_tool
        def run(args, **options): raise subprocess.TimeoutExpired(args, options["timeout"])
        with mock.patch.dict(os.environ, AAC_FBX_TOOL=sys.executable), mock.patch("subprocess.run", side_effect=run):
            fbx = motion_tool.motion_import(".fbx")
            with self.assertRaisesRegex(ValueError, "^bad_source: fbx_tool_timeout$"): fbx.probe(Path("walk.fbx"))


if __name__ == "__main__": unittest.main()
