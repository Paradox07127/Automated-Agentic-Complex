"""The user's imported dances through motion_tool; motion_fixture builds the motion package other tests import into."""
import contextlib
import importlib.util
import io
import json
import math
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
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

    def main(self, library, command, *args, character="fixture"):
        """(exit code, stderr) of motion_tool run in this process, where a test can patch it."""
        import motion_tool
        argv = ["motion_tool.py", command, "--library", library.root, "--character", character, *args]
        with mock.patch.object(sys, "argv", [str(arg) for arg in argv]), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as errors:
            return motion_tool.main(), errors.getvalue()

    def old_links(self, library, **fields):
        """idle's row as a chain edit of an earlier version left it in fixture's overlay."""
        import motion_tool
        from character_library import LAST, MOTION_MAP, read_json, write_json
        package = library.package("fixture")
        stage = motion_tool.on_stage(package, self.root / "old").overlay
        mapping = read_json(package.root / MOTION_MAP)
        mapping["clips"]["idle"].update(fields)
        write_json(stage / MOTION_MAP, mapping)
        library.publish_overlay("fixture", stage, built_from=package.key_text, undo=LAST)

    def newer(self, **options):
        """The package file of fixture's version 9.0.0."""
        from support import pack
        newer = self.root / ("newer-%d" % len(list(self.root.iterdir())))
        motion_fixture(newer, **options)
        definition = json.loads((newer / "character.json").read_bytes())
        (newer / "character.json").write_text(json.dumps(dict(definition, version="9.0.0")), encoding="utf-8")
        return pack(newer)

    @needs_numpy
    def test_each_motion_of_a_file_is_an_action_of_its_own_and_undo_takes_them_back_together(self):
        from test_vmd_import import VmdImportTests
        library, motion = self.installed()
        file = VmdImportTests.vrma(self, "moves.vrma", [], takes=2)
        told = self.success(tool_command("model_tool.py", "inspect", file, "--library", library.root, "--scratch", self.root / "scratch"))
        self.assertEqual([take["index"] for take in told["takes"]], [0, 1])
        for index, more in ((0, []), (1, ["--same-change"])):
            motion("import", "--source", file, "--take", index, "--title", "moves · %d" % index, *more)
        titles = lambda: [row["title"] for row in motion("list")["motions"]]
        self.assertEqual(titles(), ["moves · 0", "moves · 1"])
        library.undo(library.last_change()["id"])
        self.assertEqual(titles(), [])

    @needs_numpy
    def test_the_motions_of_a_file_keep_their_ids_in_a_new_version_when_one_before_them_is_deleted(self):
        from test_vmd_import import VmdImportTests, authored_rig
        library, motion = self.installed()
        file = VmdImportTests.vrma(self, "moves.vrma", [], takes=3)
        ids = [motion("import", "--source", file, "--take", index, "--title", str(index))["action"]["id"] for index in range(3)]
        motion("remove", "--action", ids[0])
        shown = lambda: [(row["id"], row["clip"], row["title"]) for row in motion("list")["motions"]]
        before = shown()
        library.install(self.newer(rig=authored_rig()), replace=True)
        self.assertEqual((shown(), [row[0] for row in before]), (before, ids[1:]))

    @needs_numpy
    def test_a_motion_that_waits_keeps_its_id_from_a_new_one_and_never_takes_it_back_from_another(self):
        from character_library import MOTION_MAP
        from test_vmd_import import VmdImportTests, authored_rig
        library, motion = self.installed(); index = library.import_index("fixture", "motion")
        file = VmdImportTests.vrma(self, "moves.vrma", [], takes=3)
        def wait(was):
            doc = json.loads(index.read_bytes()); doc["imports"].insert(0, dict(first, action=None, clip=None, was=was))
            index.write_text(json.dumps(doc), encoding="utf-8")
        take = lambda n: motion("import", "--source", file, "--take", n, "--title", str(n))["action"]["id"]
        doc = lambda: json.loads(index.read_bytes())
        shown = lambda: {row["title"]: row["action"] for row in doc()["imports"]}
        update = lambda: library.install(self.newer(rig=authored_rig()), replace=True)
        self.assertEqual(take(0), "vrma_moves"); first = doc()["imports"][0]; motion("remove", "--action", "vrma_moves"); wait("vrma_moves")
        self.assertEqual(take(1), "vrma_moves-2"); update()
        self.assertEqual(shown(), {"0": "vrma_moves", "1": "vrma_moves-2"})
        for action, cut in (("vrma_moves", False), ("vrma_moves-2-2", True)):  # cut: the overlay does not tell which clips it has
            with self.subTest(cut=cut):
                motion("remove", "--action", action); wait("vrma_moves-2")
                if cut: (library.package("fixture").overlay / MOTION_MAP).write_bytes(b"{")
                update()
                self.assertEqual(shown(), {"0": "vrma_moves-2-2", "1": "vrma_moves-2"})

    @needs_numpy
    def test_the_next_start_deletes_the_copies_no_record_names(self):
        from test_vmd_import import VmdImportTests
        library, motion = self.installed(); kept, dances = library.import_index("fixture", "motion").parent, library.root / "mmd-library/sources"
        motion("import", "--source", VmdImportTests.vrma(self, "moves.vrma", []), "--title", "moves"); dances.mkdir(parents=True)
        for folder in (kept, dances):
            for name in ("left.vrma", "moves.vrma.partial"): (folder / name).write_bytes(b"x")
        with library._locked(): library._prune_locked(self.fail)
        self.assertEqual((sorted(p.name for p in kept.iterdir()), list(dances.iterdir())), (["imports.json", "moves.vrma"], []))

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
    def test_a_new_name_leaves_the_package_as_it_is_and_goes_wherever_the_motion_does(self):
        import motion_tool
        from character_library import Library, export_package
        from test_bvh_import import cmu_bvh_text
        library, motion = self.installed(others=["second"])
        (self.root / "walk.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        walk = motion("import", "--source", self.root / "walk.bvh")["action"]["id"]
        dance = motion("import", "--source", self.vmd())["action"]["id"]
        before = library.package("fixture").key_text
        for action, title in ((walk, " 散步 "), (dance, "慢舞")):
            self.assertEqual(motion("rename", "--action", action, "--title", title)["title"], title.strip())
        named = {walk: "散步", dance: "慢舞"}
        listed = lambda: {row["id"]: row["title"] for row in motion("list")["motions"]}
        self.assertEqual((library.package("fixture").key_text, listed()), (before, named))
        self.assertEqual((library.motion_titles("fixture"), library.motion_titles("second")), (named, {dance: "慢舞"}))
        # Undo takes the last change back, not a name given since.
        for gone, action, title in ((walk, dance, "快舞"), (dance, walk, "漫步")):
            motion("remove", "--action", gone); motion("rename", "--action", action, "--title", title); named[action] = title
            library.undo(); self.assertEqual(listed(), named)
        self.assertIn("unknown_action", self.main(library, "rename", "--action", "none", "--title", "x")[1])
        self.assertIn("bad_title", self.main(library, "rename", "--action", walk, "--title", " ")[1])
        export_package(library.package("fixture"), self.root / "out.acchar", library.motion_titles("fixture"))
        # The other machine has the package's motions without their import records.
        library = Library(self.root / "elsewhere"); library.install(self.root / "out.acchar")
        rows = lambda: {row["id"]: row["name"] for row in motion_tool.animation_rows(library.package("fixture"))}
        self.assertEqual({i: name for i, name in rows().items() if i in named}, named)
        self.assertEqual(self.main(library, "rename", "--action", walk, "--title", "快走")[0], 0)
        self.assertEqual(library.motion_titles("fixture"), {walk: "快走"})
        self.assertEqual(self.main(library, "remove", "--action", walk)[0], 0)
        self.assertEqual((library.motion_titles("fixture"), walk in rows()), ({}, False))
        library.undo(); self.assertEqual((library.motion_titles("fixture"), walk in rows()), ({walk: "快走"}, True))

    @needs_numpy
    def test_an_export_carries_the_added_motions_and_music_the_user_left_ticked(self):
        from character_library import Package
        import motion_tool
        from test_bvh_import import cmu_bvh_text
        library, motion = self.installed()
        (self.root / "walk.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        dance = motion("import", "--source", self.vmd(), "--bgm", self.wav("a.wav"))["action"]["id"]
        walk = motion("import", "--source", self.root / "walk.bvh")["action"]["id"]
        tool = lambda command, *args: self.success(tool_command("character_tool.py", command, "fixture", "--library", library.root, *args))
        listed = {(item["kind"], item["id"]) for item in tool("export-list")["items"]}
        self.assertEqual(listed, {("dance", dance), ("motion", walk), ("music", dance)})
        for n, (left_out, actions, tracks) in enumerate((((), {dance, walk}, [dance]), (("motion:" + walk, "music:" + dance), {dance}, []),
                                                         (("dance:" + dance,), {walk}, []))):
            with self.subTest(left_out=left_out):
                output = self.root / ("out-%d.acchar" % n)
                tool("export", "--output", output, *(arg for item in left_out for arg in ("--without", item)))
                exported = Package(output)
                self.assertEqual({row["id"] for row in motion_tool.animation_rows(exported)} & {dance, walk}, actions)
                media = json.loads((motion_tool.pack_folder(exported)[1] / "animation/motion-media.json").read_text(encoding="utf-8")) \
                    if (motion_tool.pack_folder(exported)[1] / "animation/motion-media.json").is_file() else {"tracks": []}
                self.assertEqual([track["action"] for track in media["tracks"] if track.get("audio")], tracks)
        self.assertEqual({(item["kind"], item["id"]) for item in tool("export-list")["items"]}, listed)

    @needs_numpy
    def test_an_export_can_leave_out_any_motions_music_and_a_motion_that_another_leads_to_and_leaves_no_file_of_it(self):
        import character_tool
        from character_library import MOTION_MAP, Library, read_json
        from test_bvh_import import cmu_bvh_text
        library, motion = self.installed()
        (self.root / "walk.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        walk = motion("import", "--source", self.root / "walk.bvh", "--bgm", self.wav("b.wav"))["action"]
        self.old_links(library, next=walk["clip"])
        package = library.package("fixture")
        listed = [(item["kind"], item["id"]) for item in character_tool.additions(library, package)]
        self.assertEqual(listed, [("motion", walk["id"]), ("music", walk["id"])])
        for left_out, following in ((["music:" + walk["id"]], walk["clip"]), (["music:" + walk["id"], "motion:" + walk["id"]], None)):
            with self.subTest(left_out=left_out):
                made = character_tool.without(package, self.root / ("stage-%d" % len(left_out)), left_out)
                self.assertEqual(read_json(made.root / MOTION_MAP)["clips"]["idle"].get("next"), following)
                self.assertFalse([name for name in made.files() if name.startswith("animation/music/")])
                self.assertFalse((made.root / "animation/motion-media.json").is_file())
        whole = self.root / "whole.acchar"
        self.success(tool_command("character_tool.py", "export", "fixture", "--library", library.root, "--output", whole))
        other = Library(self.root / "other"); other.install(whole)
        package = other.package("fixture")
        self.assertEqual([(item["kind"], item["id"]) for item in character_tool.additions(other, package)], listed, "it came with the package")
        (self.root / "stage-other").mkdir()
        made = character_tool.without(package, self.root / "stage-other", ["motion:" + walk["id"]])
        traces = lambda names: [name for name in names if "walk" in name]
        self.assertTrue(traces(made.files()))
        self.assertEqual(traces(set(made.files()) - character_tool.left_behind(made)), [])
        self.assertEqual(traces(set(package.files()) & character_tool.left_behind(package)), [])

        (self.root / "stride.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        for args in (("remove", "--action", walk["id"]), ("import", "--source", self.root / "stride.bvh", "--bgm", self.wav("c.wav"))):
            stride = self.success(tool_command("motion_tool.py", *args[:1], "--library", other.root, "--character", "fixture", *args[1:])).get("action")
        package = other.package("fixture")
        self.assertEqual([(item["kind"], item["id"]) for item in character_tool.additions(other, package)],
                         [("motion", stride["id"]), ("music", stride["id"])], "music deleted here comes back with the next import")
        self.assertEqual(traces(set(package.files()) - character_tool.left_behind(package)), [])

    def imported(self, motion, *dances):
        """mmd-import's results for dances, (VMD, music or None) each."""
        plan = self.root / "plan.json"
        plan.write_text(json.dumps([dict(source=str(vmd), morph=None, camera=None, bgm=bgm and str(bgm), bgm_start=None, title=vmd.stem, project="p", role="r")
                                    for vmd, bgm in dances]), encoding="utf-8")
        return motion("mmd-import", "--plan", plan)["results"]

    @needs_numpy
    def test_a_batch_imports_what_it_can_and_says_of_each_other_dance_why_not(self):
        import motion_tool
        library, motion = self.installed()
        noise = self.root / "noise.mp3"; noise.write_bytes(bytes(100))
        left, right = self.vmd(1, "duo左.vmd"), self.vmd(2, "duo右.vmd")  # one name once it is a file's of the library
        cut = self.root / "cut.vmd"; cut.write_bytes(left.read_bytes()[:100])
        results = self.imported(motion, (left, self.wav("song.wav")), (cut, None), (right, noise), (right, None), (left, self.wav("song.wav")))
        self.assertEqual([r.get("reason") for r in results], [None, "vmd_incomplete", "music_unreadable", None, "already_imported"])
        self.assertIn("noise.mp3", results[2]["detail"])
        made = {results[n]["action"]["id"] for n in (0, 3)}
        self.assertEqual((len(made), set(motion_tool.mmd_rows(library.package("fixture")))), (2, made))
        entries = {e["id"]: e for e in motion_tool.load_mmd(library)["entries"]}
        self.assertEqual([entries[results[n]["action"]["id"]]["duration_s"] for n in (0, 3)], [1, 2])
        self.assertEqual({p.name for p in (library.root / "mmd-library/sources").iterdir()},
                         {e[key]["file"] for e in entries.values() for key in ("source", "bgm") if e[key]})
        library.undo()
        self.assertEqual(motion_tool.mmd_rows(library.package("fixture")), {})

    @needs_numpy
    def test_a_dance_over_the_host_s_limit_is_left_out_of_a_batch_and_of_a_sync(self):
        import motion_tool
        library, motion = self.installed(others=["second"])
        one, two = self.vmd(1, "one.vmd"), self.vmd(2, "two.vmd")
        with mock.patch.object(motion_tool, "HOST_TRACKS", 1):
            self.imported(motion, (one, None))
            code, errors = self.main(library, "import", "--source", two)
            self.assertEqual((code, json.loads(errors)["reason"]), (2, "too_many_media"))
        self.imported(motion, (two, None))
        with mock.patch.object(motion_tool, "HOST_TRACKS", 1): self.main(library, "mmd-sync", character="second")
        self.assertEqual(len(motion_tool.mmd_rows(library.package("second"))), 1)
        self.assertEqual(motion("mmd-sync", character="second")["baked"], [], "nothing changed that could end the failure")

    @needs_numpy
    def test_a_vmd_whose_end_is_damaged_keeps_its_dance_and_says_so(self):
        library, motion = self.installed()
        whole = self.vmd()
        for name, data in (("cut", whole.read_bytes()[:-2]), ("more", whole.read_bytes() + b"rest")):
            path = self.root / (name + ".vmd"); path.write_bytes(data)
            result = motion("import", "--source", path)
            self.assertEqual((result["action"]["duration_s"], result["warnings"]), (1, ["vmd_tail"]))

    @needs_numpy
    def test_a_motion_change_built_before_another_publish_is_refused_and_the_other_overlay_stays(self):
        from character_library import write_json
        import motion_tool
        library, motion = self.installed(others=["second"])
        first = motion("import", "--source", self.vmd())["action"]["id"]
        vmd, edit = motion_tool.content_module("import_vmd"), motion_tool.motion_import(".edit")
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
        cases = [(edit, "edit_package", "fixture", ["mmd-media", "--action", first, "--no-bgm"]),
                 (vmd, "install_motion", "second", ["mmd-sync"]),
                 (vmd, "install_motion", "fixture", ["import", "--source", self.vmd(seconds=2)]),
                 (edit, "edit_package", "fixture", ["remove", "--action", first])]
        for n, (module, name, character, command) in enumerate(cases):
            with self.subTest(command=command[0]):
                with racing(module, name, character, n):
                    code, errors = self.main(library, *command, character=character)
                self.assertEqual(code, 2)
                self.assertIn("upgrade_base_changed", errors)
                self.assertTrue((library.package(character).root / ("race-%d.json" % n)).is_file())

    @needs_numpy
    def test_a_vmd_import_cut_after_its_publish_keeps_its_dance_and_one_failing_before_leaves_no_entry(self):
        import motion_tool
        library, motion = self.installed()
        original = motion_tool.Library.publish_overlay
        def cut(published):
            def publish(self, *args, **kwargs):
                if published: original(self, *args, **kwargs)
                raise OSError("cut")
            return publish
        def imported(source, published):
            with mock.patch.object(motion_tool.Library, "publish_overlay", cut(published)):
                self.assertEqual(self.main(library, "import", "--source", source)[0], 2)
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
    def test_a_motion_stopped_around_its_publish_has_a_record_as_long_as_her_package_has_it(self):
        import motion_tool
        from test_bvh_import import cmu_bvh_text
        library, motion = self.installed()
        source = self.root / "walk.bvh"
        source.write_text(cmu_bvh_text(), encoding="utf-8")
        original = motion_tool.Library.publish_overlay
        def cut(error, published, *args):
            def publish(self, *a, **k):
                if published: original(self, *a, **k)
                raise error
            with mock.patch.object(motion_tool.Library, "publish_overlay", publish):
                try: self.main(library, *args)
                except KeyboardInterrupt: pass  # as a killed tool: nothing after it runs
        records = lambda: [e["action"] for e in library.read_imports("fixture", "motion")["imports"]]
        rows = lambda: [r["id"] for r in motion_tool.animation_rows(library.package("fixture")) if r["id"].startswith("bvh_")]
        add, delete = ("import", "--source", source), ("remove", "--action", "bvh_walk")
        cut(OSError("full"), False, *add)
        self.assertEqual((records(), rows()), ([], []))
        cut(KeyboardInterrupt(), True, *add)
        self.assertEqual((records(), rows()), (["bvh_walk"], ["bvh_walk"]))
        cut(OSError("full"), False, *delete)
        self.assertEqual((records(), rows()), (["bvh_walk"], ["bvh_walk"]))
        cut(KeyboardInterrupt(), True, *delete)
        self.assertEqual((records(), rows()), ([], []))

    @needs_numpy
    def test_a_dance_whose_report_an_older_version_wrote_is_listed_given_other_music_and_deleted(self):
        library, motion = self.installed()
        dance = motion("import", "--source", self.vmd(), "--bgm", self.wav("first.wav"))["action"]
        path = library.package("fixture").overlay / "provenance/vmd-dance.json"
        path.write_text(json.dumps(dict(
            schema="endfield-vmd-import/v1", character="fixture", action=dance["id"], clip=dance["clip"], frames=31, duration=1.0,
            provenance=dict(vmd="dance.vmd", source_start_seconds=0.0, foot_ik=True), coverage={},
            bgm=dict(source="first.wav", source_start_seconds=0.0, padded_frames=0, frames=48000, sample_rate=48000), scope="")), encoding="utf-8")
        def states(): return [(e["id"], e["characters"][0]["state"]) for e in self.success(
            tool_command("motion_tool.py", "mmd-list", "--library", library.root))["entries"]]
        self.assertEqual(states(), [(dance["id"], "baked")])
        [listed] = motion("list")["motions"]
        self.assertEqual((listed["id"], listed["format"], listed["has_bgm"]), (dance["id"], "vmd", True))
        motion("mmd-media", "--action", dance["id"], "--bgm", self.wav("second.wav"))
        self.assertEqual(motion("mmd-detail", "--action", dance["id"])["detail"]["bgm"]["name"], "second.wav")
        self.assertEqual(states(), [(dance["id"], "baked")])
        motion("remove", "--action", dance["id"])
        self.assertEqual(motion("list")["motions"], [])

    @needs_numpy
    def test_a_dance_whose_entry_is_broken_hides_no_other_and_is_kept(self):
        import motion_tool
        library, motion = self.installed()
        broken, other = (motion("import", "--source", self.vmd(seconds=n, name=name))["action"]["id"] for n, name in ((1, "one.vmd"), (2, "two.vmd")))
        index = library.root / "mmd-library/index.json"
        doc = json.loads(index.read_bytes()); entry = next(e for e in doc["entries"] if e["id"] == broken)
        del entry["failures"]; index.write_text(json.dumps(doc), encoding="utf-8")
        self.assertEqual([e["id"] for e in self.success(tool_command("motion_tool.py", "mmd-list", "--library", library.root))["entries"]], [other])
        self.assertEqual(motion("mmd-sync")["removed"], [])
        motion("remove", "--action", other)
        self.assertEqual(set(motion_tool.mmd_rows(library.package("fixture"))), {broken})
        self.assertEqual(json.loads(index.read_bytes())["unread"], [entry])
        self.assertTrue((library.root / "mmd-library/sources" / entry["source"]["file"]).is_file())

    @needs_numpy
    def test_a_dance_another_character_brought_is_deleted_before_this_one_has_it(self):
        import motion_tool
        library, motion = self.installed(others=["second"])
        dance = motion("import", "--source", self.vmd(), character="second")["action"]["id"]
        self.assertTrue(motion("remove", "--action", dance)["ok"])
        self.assertEqual([e["id"] for e in motion_tool.load_mmd(library)["entries"] if e["removed_at"] is None], [])

    @needs_numpy
    def test_undo_brings_a_deleted_dance_of_the_shared_library_back_to_every_character(self):
        import motion_tool
        library, motion = self.installed(others=["second"])
        dance = motion("import", "--source", self.vmd(), "--bgm", self.wav("first.wav"))["action"]["id"]
        motion("mmd-sync", character="second")
        def kept():
            files = {path.relative_to(library.root).as_posix(): path.read_bytes() for path in (library.root / "mmd-library").rglob("*")
                     if path.is_file() and path.name != "index.json"}
            return files, [set(motion_tool.mmd_rows(library.package(cid))) for cid in ("fixture", "second")], \
                [e["id"] for e in motion_tool.load_mmd(library)["entries"] if e["removed_at"] is None]
        before = kept()
        self.assertEqual(before[1:], ([{dance}, {dance}], [dance]))
        motion("remove", "--action", dance)
        motion("mmd-sync", character="second")
        self.assertEqual(kept()[1:], ([set(), set()], []))
        library.undo()
        motion("mmd-sync", character="second")
        self.assertEqual(kept(), before)

    @needs_numpy
    def test_a_text_only_package_lets_what_she_had_wait_for_the_next_with_a_body(self):
        from support import pack
        from test_bvh_import import cmu_bvh_text
        from test_vmd_import import authored_rig
        import motion_tool
        library, motion = self.installed()
        (self.root / "wave.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        wave = motion("import", "--source", self.root / "wave.bvh")["action"]
        dance = motion("import", "--source", self.vmd())["action"]["id"]
        definition = json.loads((self.root / "fixture/character.json").read_bytes())
        definition["components"].pop("render")
        (self.root / "fixture/character.json").write_text(json.dumps(dict(definition, version="2.0.0")), encoding="utf-8")
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(library.install(pack(self.root / "fixture"), replace=True)[1], ["wave"])
            self.assertEqual(library.install(self.newer(rig=authored_rig()), replace=True)[1], [])
        self.assertEqual(self.main(library, "mmd-sync"), (0, ""))
        package = library.package("fixture")
        self.assertLessEqual({wave["id"], dance}, {row["id"] for row in motion_tool.animation_rows(package)})

    @needs_numpy
    def test_chains_an_older_app_wrote_into_the_package_become_the_user_s_links_and_survive_a_new_version(self):
        import motion_tool
        from character_library import MOTION_MAP, read_json, write_json
        from motion.edits import MotionEdits
        from test_vmd_import import authored_rig
        library, motion = self.installed()
        action = motion("import", "--source", self.vmd())["action"]["id"]
        documents = lambda: {path.relative_to(library.package("fixture").overlay).as_posix(): json.loads(path.read_bytes())  # noqa: E731
                             for path in library.package("fixture").overlay.rglob("*.json")}
        imported = documents()
        self.old_links(library, hold_seconds=2.5, next="gone")
        index = library.import_index("fixture", "motion")
        waiting = library.read_imports("fixture", "motion")
        write_json(index, dict(waiting, chain_edits=[["idle", "hold_seconds", 2.5], ["left", "next", "idle"],
                                                     ["idle", "exit", "idle"]]))  # refused by a new version: not in the map
        links = {"idle": {"next": "gone", "hold_seconds": 2.5}, "left": {"next": "idle"}}
        edits = MotionEdits(self.root / "edits")
        for _ in range(2):
            edits.take_links(library, library.packages())
            self.assertEqual(edits.links("fixture"), links)
            self.assertEqual((documents(), read_json(index)), (imported, waiting))
        self.assertIsNone(library.last_change(), "an undo would bring them back into the package")
        library.install(self.newer(rig=authored_rig()), replace=True)
        edits.take_links(library, library.packages())
        self.assertEqual(edits.links("fixture"), links)
        self.assertTrue(action)


if __name__ == "__main__": unittest.main()
