"""The user's imported motions through motion_tool; motion_fixture builds the motion package other tests import into."""
import contextlib
import errno
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import struct
import sys
import tempfile
import unittest
from unittest import mock
import wave

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_character_library import fixture, package_format, tool_call, tool_command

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
    clips = [dict(put("actor/clips/%s.json" % name, {"schema": "metal-actor-clip-v1", "name": name, "length": length,
        "keys": put("actor/clips/%s.keys" % name, b"EFKEY001")}),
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
    entry = dict(format=package_format.VERSION, default_clip="idle", presentation=pack, actor_archive=archive, source=source,
        library=put("programs/manifest.json", {"schema": "metal-program-library-v1", "programs": []}),
        graph=put("graph/frame-graph.json", {"schema": "metal-frame-graph-v1", "passes": []}),
        lighting=put("lighting/lighting.json", {"schema": "metal-product-lighting/v1", "sphere_source": put("lighting/sphere.json", {})}))
    put("bundle.json", entry)


class MotionToolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def success(self, result):
        """The result line."""
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout.splitlines()[-1])

    def wav(self, name):
        path = self.root / name
        with wave.open(str(path), "wb") as audio:
            audio.setparams((2, 2, 48000, 0, "NONE", "not compressed")); audio.writeframes(bytes(4 * 48000))
        return path

    def bvh(self, name):
        from test_bvh_import import cmu_bvh_text
        path = self.root / (name + ".bvh"); path.write_text(cmu_bvh_text(), encoding="utf-8")
        return path

    def installed(self, others=()):
        """A library with motion_fixture installed on a rig a motion can drive, and a function running motion_tool on it;
        others are installed the same way."""
        from character_library import Library
        import motion_tool
        from support import pack
        from test_vmd_import import authored_rig
        library = Library(self.root / "library")
        for cid in ("fixture", *others):
            motion_fixture(self.root / cid, cid, rig=authored_rig()); library.install(pack(self.root / cid))
        return library, lambda command, *args: self.success(tool_call(
            motion_tool, command, "--library", library.root, "--character", "fixture", *args))

    def test_an_error_of_the_tools_own_is_told_after_its_traceback_and_a_refusal_alone(self):
        import motion_tool
        for error, lines in ((motion_tool.Failure("bad_title", ""), 1), (ZeroDivisionError("x"), None)):
            with self.subTest(error), contextlib.redirect_stderr(io.StringIO()) as err:
                self.assertEqual(motion_tool.tool_main(mock.Mock(side_effect=error)), 2)
            told = err.getvalue().splitlines()
            self.assertFalse(json.loads(told[-1])["ok"])
            self.assertEqual(len(told) if lines else told[0], lines or "Traceback (most recent call last):")

    def main(self, library, command, *args):
        """(exit code, stderr) of motion_tool run in this process, where a test can patch it."""
        import motion_tool
        done = tool_call(motion_tool, command, "--library", library.root, "--character", "fixture", *args)
        return done.returncode, done.stderr

    @needs_numpy
    def test_a_file_that_is_gone_is_a_bad_source_and_one_it_may_not_read_is_named_as_such(self):
        library, _ = self.installed()
        for name in ("moved.bvh", "moved.gltf"):
            code, told = self.main(library, "import", "--source", self.root / name)
            told = json.loads(told.splitlines()[-1]); self.assertEqual((code, told["reason"], told["detail"]), (2, "bad_source", "bad_source: " + name))
        source = self.root / "walk.gltf"
        source.write_text(json.dumps(dict(buffers=[dict(uri="walk.bin", byteLength=4)], animations=[{}])), encoding="utf-8"); (self.root / "walk.bin").write_bytes(bytes(4))
        with mock.patch.object(Path, "read_bytes", autospec=True, side_effect=lambda path, read=Path.read_bytes: self.denied(path) if path.name == "walk.bin" else read(path)):
            code, told = self.main(library, "import", "--source", source)
        self.assertEqual((code, json.loads(told.splitlines()[-1])["reason"]), (2, "file_access_denied"))

    def denied(self, path): raise PermissionError(errno.EACCES, "Permission denied", str(path))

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
        library, motion = self.installed(); kept = library.import_index("fixture", "motion").parent
        motion("import", "--source", VmdImportTests.vrma(self, "moves.vrma", []), "--title", "moves")
        for name in ("left.vrma", "moves.vrma.partial"): (kept / name).write_bytes(b"x")
        with library._locked(): library._prune_locked(self.fail)
        self.assertEqual(sorted(p.name for p in kept.iterdir()), ["imports.json", "moves.vrma"])

    @needs_numpy
    def test_a_new_name_leaves_the_package_as_it_is_and_goes_wherever_the_motion_does(self):
        import motion_tool
        from character_library import Library, export_package
        library, motion = self.installed()
        walk, run = (motion("import", "--source", self.bvh(name))["action"]["id"] for name in ("walk", "run"))
        before = library.package("fixture").key_text
        for action, title in ((walk, " 散步 "), (run, "慢跑")):
            self.assertEqual(motion("rename", "--action", action, "--title", title)["title"], title.strip())
        named = {walk: "散步", run: "慢跑"}
        listed = lambda: {row["id"]: row["title"] for row in motion("list")["motions"]}
        self.assertEqual((library.package("fixture").key_text, listed()), (before, named))
        self.assertEqual(library.motion_titles("fixture"), named)
        # Undo takes the last change back, not a name given since.
        for gone, action, title in ((walk, run, "快跑"), (run, walk, "漫步")):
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
        import character_tool
        from character_library import Package
        import motion_tool
        library, motion = self.installed()
        run = motion("import", "--source", self.bvh("run"), "--bgm", self.wav("a.wav"))["action"]["id"]
        walk = motion("import", "--source", self.bvh("walk"))["action"]["id"]
        tool = lambda command, *args: self.success(tool_call(character_tool, command, "fixture", "--library", library.root, *args))
        listed = {(item["kind"], item["id"]) for item in tool("export-list")["items"]}
        self.assertEqual(listed, {("motion", run), ("motion", walk), ("music", run)})
        for n, (left_out, actions, tracks) in enumerate((((), {run, walk}, [run]), (("motion:" + walk, "music:" + run), {run}, []),
                                                         (("motion:" + run,), {walk}, []))):
            with self.subTest(left_out=left_out):
                output = self.root / ("out-%d.acchar" % n)
                tool("export", "--output", output, *(arg for item in left_out for arg in ("--without", item)))
                exported = Package(output)
                self.assertEqual({row["id"] for row in motion_tool.animation_rows(exported)} & {run, walk}, actions)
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
        package = library.package("fixture")
        listed = [(item["kind"], item["id"]) for item in character_tool.additions(library, package)]
        self.assertEqual(listed, [("motion", walk["id"]), ("music", walk["id"])])
        for left_out in (["music:" + walk["id"]], ["music:" + walk["id"], "motion:" + walk["id"]]):
            with self.subTest(left_out=left_out):
                made = character_tool.without(package, self.root / ("stage-%d" % len(left_out)), left_out)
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

    @needs_numpy
    def test_a_motion_change_built_before_another_publish_is_refused_and_the_other_overlay_stays(self):
        from character_library import write_json
        import motion_tool
        library, motion = self.installed()
        first = motion("import", "--source", self.bvh("one"))["action"]["id"]
        pipeline, edit = motion_tool.motion_import(".pipeline"), motion_tool.motion_import(".edit")
        def racing(module, name, n):
            """module.name, after which another tool publishes fixture's overlay with a file of its own at its top, where
            the overlay directory's mtime, its key, changes."""
            original = getattr(module, name)
            def run(*args, **kwargs):
                result = original(*args, **kwargs)
                package = library.package("fixture")
                stage = motion_tool.on_stage(package, self.root / ("race-%d" % n)).overlay
                write_json(stage / ("race-%d.json" % n), {"appearance": "race"})
                library.publish_overlay("fixture", stage, built_from=package.stamp)
                return result
            return mock.patch.object(module, name, run)
        cases = [(pipeline, "import_file", ["import", "--source", self.bvh("two")]), (edit, "edit_package", ["remove", "--action", first])]
        for n, (module, name, command) in enumerate(cases):
            with self.subTest(command=command[0]):
                with racing(module, name, n): code, errors = self.main(library, *command)
                self.assertEqual(code, 2)
                self.assertIn("upgrade_base_changed", errors)
                self.assertTrue((library.package("fixture").root / ("race-%d.json" % n)).is_file())

    @needs_numpy
    def test_a_motion_built_before_a_package_of_the_same_version_came_is_refused_and_that_package_stays(self):
        from character_library import export_package
        import motion_tool
        sender, motion = self.installed()
        one = motion("import", "--source", self.bvh("one"))["action"]["id"]
        whole = self.root / "whole.acchar"; export_package(sender.package("fixture"), whole, {})
        library = motion_tool.Library(self.root / "elsewhere"); library.install(self.root / "fixture.acchar")
        pipeline = motion_tool.motion_import(".pipeline"); original = pipeline.import_file
        def meanwhile(*args, **kwargs):
            result = original(*args, **kwargs); library.install(whole, replace=True)
            return result
        with mock.patch.object(pipeline, "import_file", meanwhile): code, errors = self.main(library, "import", "--source", self.bvh("two"))
        self.assertEqual((code, "upgrade_base_changed" in errors), (2, True), errors)
        self.assertEqual(([row["id"] for row in motion_tool.animation_rows(library.package("fixture"))][1:], library.read_imports("fixture", "motion")["imports"]),
                         ([one], []))

    @needs_numpy
    def test_a_package_with_another_motion_of_the_same_id_keeps_the_users_beside_it_and_one_with_the_same_adds_none(self):
        from character_library import Library, export_package
        import motion_tool
        library, motion = self.installed(); wave = self.bvh("wave")
        mine = motion("import", "--source", wave)["action"]
        def shared(library, name):
            export_package(library.package("fixture"), self.root / name, library.motion_titles("fixture")); return self.root / name
        own = shared(library, "own.acchar")
        other = Library(self.root / "other"); other.install(self.root / "fixture.acchar")
        wave.write_text(wave.read_text(encoding="utf-8").replace("0.0333333333", "0.1000000000"), encoding="utf-8")
        self.assertEqual(self.main(other, "import", "--source", wave, "--title", "slow")[0], 0)
        shown = lambda: {row["id"]: (row["title"], round(row["duration_s"] / mine["duration_s"])) for row in motion("list")["motions"]}
        def cut():
            table = library.package("fixture").overlay / "animation/actions.json"
            table.parent.mkdir(parents=True, exist_ok=True); table.write_bytes(b"{")
        for before in (lambda: None, cut):  # a damaged overlay tells nothing of the motion
            before()
            self.assertEqual((library.install(own, replace=True)[1], shown()), ([], {mine["id"]: ("wave", 1)}))
        both, others = ([], {mine["id"]: ("slow", 3), mine["id"] + "-2": ("wave", 1)}), shared(other, "other.acchar")
        index, move = library.import_index("fixture", "motion"), os.replace
        def full(source, target):
            if Path(target) == index: raise OSError(errno.ENOSPC, "full")
            move(source, target)
        before = library.snapshot(), shown(), index.read_bytes()
        with mock.patch("os.replace", full), self.assertRaises(OSError): library.install(others, replace=True)
        library.settle()
        self.assertEqual((library.snapshot(), shown(), index.read_bytes()), before)
        library.package("fixture").path.write_bytes(b"cut off")
        self.assertEqual((library.install(others, replace=True)[1], shown()), both)

    @needs_numpy
    def test_a_package_with_a_motion_of_the_same_id_and_body_but_another_face_keeps_both(self):
        from character_library import Library, export_package
        import motion_tool
        from test_vmd_import import VmdImportTests
        plain, files = VmdImportTests.package(self, face=True).path, {}
        for face in ("happy", "oh"):
            library = Library(self.root / face); library.install(plain)
            self.assertEqual(self.main(library, "import", "--source", VmdImportTests.vrma(self, "moods.vrma", [face]), "--title", face)[0], 0)
            files[face] = self.root / (face + ".acchar"); export_package(library.package("fixture"), files[face], library.motion_titles("fixture"))
        for source, rows in (("oh", ["oh"]), ("happy", ["happy", "oh"])):
            self.assertEqual(library.install(files[source], replace=True)[1], [])
            self.assertEqual(sorted(row["name"] for row in motion_tool.animation_rows(library.package("fixture")) if row["id"] != "fixture_0"), rows)

    @needs_numpy
    def test_a_package_with_a_motion_of_the_same_id_and_keys_for_other_bones_keeps_both(self):
        from character_library import Library, export_package
        import motion_tool
        from test_vmd_import import authored_rig
        pack, nodes = motion_tool.motion_import(".generated").pack, {node["path"]: i for i, node in enumerate(authored_rig()["nodes"])}
        keys = b"EFKEY001" + b"".join(struct.pack("<6fI", at, value, 0, 0, 1 / 3, 1 / 3, 0) for value in (0.0, 0.0, .5, .75 ** .5) for at in (0.0, 1 / 30))
        names, files = [name for name in nodes if "Hand" in name or "Head" in name][:2], {}
        self.assertEqual(len(names), 2, list(nodes))
        library, _ = self.installed()
        for name in names:
            curves = [dict(node=nodes[name], attribute="rotation", component=c, offset=8 + 56 * c, count=2, stride=28, pre_wrap=1, post_wrap=1) for c in range(4)]
            meta = dict(schema="metal-actor-clip-v1", name="nod", length=1 / 30, frame_rate=30, loop=False, curves=curves, curve_provenance=dict(kind="x"))
            source = self.root / "nod.efgen"; source.write_bytes(pack(json.dumps(meta).encode(), keys))
            other = Library(self.root / name); other.install(self.root / "fixture.acchar")
            self.assertEqual(self.main(other, "import", "--source", source, "--title", name)[0], 0)
            files[name] = self.root / (name + ".acchar"); export_package(other.package("fixture"), files[name], other.motion_titles("fixture"))
            library = other
        self.assertEqual(library.install(files[names[0]], replace=True)[1], [])
        self.assertEqual(sorted(row["name"] for row in motion_tool.animation_rows(library.package("fixture")) if row["id"] != "fixture_0"), sorted(names))

    @needs_numpy
    def test_an_undo_right_after_a_motion_is_removed_keeps_its_file(self):
        import motion_tool
        library, motion = self.installed(); motion("import", "--source", self.bvh("walk"), "--title", "walk")
        [row] = library.read_imports("fixture", "motion")["imports"]
        published = motion_tool.Library.publish_overlay
        def undone(self, *args, **kwargs): published(self, *args, **kwargs); library.undo()
        with mock.patch.object(motion_tool.Library, "publish_overlay", undone): self.assertEqual(self.main(library, "remove", "--action", row["action"])[0], 0)
        self.assertEqual(library.read_imports("fixture", "motion")["imports"], [row])
        self.assertTrue((library.import_index("fixture", "motion").parent / row["source"]["file"]).is_file())

    @needs_numpy
    def test_a_motion_stopped_around_its_publish_has_a_record_as_long_as_her_package_has_it(self):
        import motion_tool
        library, motion = self.installed()
        source, kept = self.bvh("walk"), library.import_index("fixture", "motion").parent / "walk.bvh"
        def cut(error, published, *args):
            """Run the tool, killed once it has published, or out of disk space as it writes the catalog; then start again."""
            name = "publish_overlay" if published else "publish"; original = getattr(motion_tool.Library, name)
            def publish(self, *a, **k):
                if published: original(self, *a, **k)
                raise error
            with mock.patch.object(motion_tool.Library, name, publish):
                try: self.main(library, *args)
                except KeyboardInterrupt: pass  # as a killed tool: nothing after it runs
            with library._locked(): library._prune_locked(self.fail)
        records = lambda: [e["action"] for e in library.read_imports("fixture", "motion")["imports"]]
        rows = lambda: [r["id"] for r in motion_tool.animation_rows(library.package("fixture")) if r["id"].startswith("bvh_")]
        add, delete = ("import", "--source", source), ("remove", "--action", "bvh_walk")
        cut(OSError("full"), False, *add)
        self.assertEqual((records(), rows()), ([], []))
        cut(KeyboardInterrupt(), True, *add)
        self.assertEqual((records(), rows()), (["bvh_walk"], ["bvh_walk"]))
        cut(OSError("full"), False, *delete)
        self.assertEqual((records(), rows(), kept.is_file()), (["bvh_walk"], ["bvh_walk"], True))
        stopped, move = motion_tool.Library(self.root / "stopped"), os.replace
        def after_index(source, target):
            move(source, target)
            if Path(target) == kept.parent / "imports.json": shutil.copytree(library.root, stopped.root)
        with mock.patch("os.replace", after_index): motion(*delete)
        with stopped._locked(): stopped._prune_locked(self.fail)
        self.assertEqual([row["action"] for row in stopped.read_imports("fixture", "motion")["imports"]], ["bvh_walk"])
        self.assertEqual((stopped.import_index("fixture", "motion").parent / kept.name).read_bytes(), source.read_bytes())
        library.undo()
        cut(KeyboardInterrupt(), True, *delete)
        self.assertEqual((records(), rows()), ([], []))

    @needs_numpy
    def test_a_text_only_package_lets_what_she_had_wait_for_the_next_with_a_body(self):
        from support import pack
        from test_bvh_import import cmu_bvh_text
        from test_vmd_import import authored_rig
        import motion_tool
        library, motion = self.installed()
        (self.root / "wave.bvh").write_text(cmu_bvh_text(), encoding="utf-8")
        wave = motion("import", "--source", self.root / "wave.bvh")["action"]
        definition = json.loads((self.root / "fixture/character.json").read_bytes())
        definition["components"].pop("render")
        (self.root / "fixture/character.json").write_text(json.dumps(dict(definition, version="2.0.0")), encoding="utf-8")
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(library.install(pack(self.root / "fixture"), replace=True)[1], ["wave"])
            self.assertEqual(library.install(self.newer(rig=authored_rig()), replace=True)[1], [])
        self.assertIn(wave["id"], {row["id"] for row in motion_tool.animation_rows(library.package("fixture"))})

    @needs_numpy
    def test_carry_stops_at_the_host_action_row_limit_and_leaves_the_rest_waiting(self):
        from support import pack
        from test_vmd_import import authored_rig
        import motion_tool
        library, motion = self.installed()
        one = motion("import", "--source", self.bvh("one"), "--title", "one")["action"]["id"]
        two = motion("import", "--source", self.bvh("two"), "--title", "two")["action"]["id"]
        newer_dir = self.root / "full"
        motion_fixture(newer_dir, rig=authored_rig())
        definition = json.loads((newer_dir / "character.json").read_bytes())
        (newer_dir / "character.json").write_text(json.dumps(dict(definition, version="2.0.0")), encoding="utf-8")
        # 1 animation row + (HOST_ROWS - 2) interaction rows leaves room for exactly one carried motion.
        filler = [{"id": f"fill_{i}", "name": f"fill_{i}", "section": "touch", "clips": ["idle"]} for i in range(motion_tool.HOST_ROWS - 2)]
        (newer_dir / "interaction/actions.json").write_text(json.dumps({"schema": "endfield-character-actions-v1", "actions": filler}), encoding="utf-8")
        with contextlib.redirect_stderr(io.StringIO()):
            _, left = library.install(pack(newer_dir), replace=True)
        package = library.package("fixture")
        _, pack_root = motion_tool.pack_folder(package)
        total = sum(len(json.loads((pack_root / s / "actions.json").read_bytes())["actions"]) for s in ("animation", "interaction"))
        self.assertEqual(total, motion_tool.HOST_ROWS)
        self.assertEqual(left, ["two"])
        self.assertEqual({row["title"]: (row["action"], row.get("was")) for row in library.read_imports("fixture", "motion")["imports"]},
                         {"one": (one, None), "two": (None, two)})
