"""The user's imported dances and chain edits through motion_tool; motion_fixture builds the motion package other tests import into."""
import importlib.util
import io
import json
import math
from pathlib import Path
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_character_library import fixture, tool_command

REPO = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(REPO / "characters/packaging"), str(REPO / "characters"),
                str(REPO / "characters/Tests/Python")]

NUMPY = importlib.util.find_spec("numpy") is not None
needs_numpy = unittest.skipUnless(NUMPY, "the importer needs numpy; run with .local/venvs/pipeline/bin/python3")


def motion_fixture(root, cid="fixture", rig=None):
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
    actions = lambda items: {"schema": "endfield-character-actions-v1", "actions": items}
    humanoid = {}
    if rig and rig["nodes"]:
        from test_vmd_import import humanoid_map
        humanoid = {"humanoid.json": humanoid_map(rig)}
    animation = {"actions.json": actions([{"id": "fixture_0", "name": "idle", "section": "idle", "clips": ["idle"]}]),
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

    def vmd(self, seconds=1, name="dance.vmd"):
        from agentic_complex_build.mmd.io import Vmd, BoneKey
        from mmd_fixtures import write_vmd
        path = self.root / name
        write_vmd(Vmd(bones=[BoneKey("上半身", 0, (0, 0, 0), (0, 0, 0, 1)),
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
    def test_a_dance_another_character_brought_is_deleted_before_this_one_has_it(self):
        import motion_tool
        library, motion = self.installed(others=["second"])
        dance = motion("import", "--source", self.vmd(), character="second")["action"]["id"]
        self.assertTrue(motion("remove", "--action", dance)["ok"])
        self.assertEqual([e["id"] for e in motion_tool.load_mmd(library)["entries"] if e["removed_at"] is None], [])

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
        flags = lambda: (bool(library.package("fixture").chain_edits()), library.check(newer)["chains_lost"],  # noqa: E731
                         library.check(same)["chains_lost"])
        self.assertEqual(flags(), (False, False, False))
        chain(dict(op="set", clip="idle", next=clip))
        self.assertEqual(flags(), (True, True, False))
        chain(dict(op="restore"))
        self.assertEqual(flags(), (False, False, False))
        self.assertEqual(documents(), imported)


if __name__ == "__main__": unittest.main()
