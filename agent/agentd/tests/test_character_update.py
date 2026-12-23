"""What a package of an installed character does to the outfits, motions and switches the user added to the one before."""
import errno
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import outfit_tool
from character_library import Library, read_json, write_json
from support import pack
from test_character_library import fixture, tool_command, tree

AGENTD = Path(__file__).resolve().parents[1]
TEXTURE = "outfits/mod_a/cloth.tex"


def draw(mesh, file): return dict(mesh=mesh, pass_name="ForwardLit", queue=2000, resources=[dict(names=["_BaseMap"], file=file)])


def drawable(root, version, bones=2):
    """The package file at version of a character with one mesh, body, of so many bones."""
    fixture(root, weapon=True)
    definition = read_json(root / "character.json")
    write_json(root / "character.json", dict(definition, version=version))
    write_json(root / "source/manifest.json", {"schema": "endfield-native-character-manifest-v1", "draws": [draw("body", "source/body.tex")]})
    write_json(root / "graph/frame-graph.json", {"schema": "metal-frame-graph-v1", "passes": [dict(id="ForwardLit", draws=[0])], "sampler_overrides": {},
                                                 "frame_inputs": dict(visible_draws=[0], state_overrides=[], overrides=[])})
    write_json(root / "animation/palette.json", {"meshes": [dict(mesh="body", bones=list(range(bones))), dict(mesh="weapon", appearances=["armed"])]})
    (root / "source/body.tex").write_bytes(b"body")
    return pack(root)


def wear(package, appearance="mod_a", name="雨衣"):
    """What import_outfit writes into package's overlay."""
    d = outfit_tool.documents(package)
    clone = "outfit:%s/body" % appearance
    d.source["draws"].append(draw(clone, TEXTURE)); d.graph["passes"][0]["draws"].append(1); d.graph["frame_inputs"]["visible_draws"].append(1)
    d.palette["meshes"].append(dict(d.palette["meshes"][0], mesh=clone, appearances=[appearance]))
    d.pack["appearances"].append(dict(id=appearance, name=name, kind="imported", source=dict(format="efmi", folder="Rain", imported_at="2026-12-01")))
    (package.overlay / TEXTURE).parent.mkdir(parents=True, exist_ok=True); (package.overlay / TEXTURE).write_bytes(b"cloth")
    write_json(package.overlay / ("provenance/outfit-%s.json" % appearance), dict(warnings=[]))
    outfit_tool.finish(d, package)


class CharacterUpdateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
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
        for file in outfit_tool.named_files(outfit_tool.documents(package).source): (package.root / file).read_bytes()
        return outfit_tool.imported(package)

    def records(self): return [(e["appearance"], e["name"], e["removed_at"]) for e in read_json(self.index)["imports"]]

    def dress(self):
        outfit_tool.locked(self.library, self.library.package("fixture"), wear)
        write_json(self.index, dict(imports=[dict(appearance="mod_a", name="雨衣", folder="Rain", created_at="2026-12-01", removed_at=None)]))

    def update(self, version, **options):
        _, left, _ = self.library.install(self.package(version, **options), replace=True)
        return left

    def test_an_update_and_a_package_of_the_same_version_with_other_content_keep_the_outfit(self):
        self.dress()
        for version in ("1.0.1", "1.0.1", "1.0.0"):
            self.assertEqual((self.update(version), self.worn(), self.records()), ([], ["mod_a"], [("mod_a", "雨衣", None)]))
        self.assertEqual([p for p in tree(self.library.root / "user/fixture") if "/" not in p], ["1.0.0", "imports"])

    def test_a_package_of_the_same_version_is_taken_in_whole_under_the_outfit(self):
        self.dress()
        self.assertEqual(self.update("1.0.0", bones=3), ["雨衣"])
        self.assertEqual(len(read_json(self.library.package("fixture").root / "animation/palette.json")["meshes"][0]["bones"]), 3)

    def test_an_outfit_a_version_cannot_take_waits_and_the_next_that_can_has_it_again(self):
        self.dress()
        self.assertEqual((self.update("1.0.1", bones=3), self.worn(), self.records()), (["雨衣"], [], [("mod_a", "雨衣", None)]))
        self.assertEqual((self.update("1.0.2", bones=4), self.worn(), self.records()), ([], [], [("mod_a", "雨衣", None)]))
        self.assertEqual((self.update("1.0.3"), self.worn(), self.records()), ([], ["mod_a"], [("mod_a", "雨衣", None)]))
        self.assertEqual(tree(self.index.parent), ["imports.json"])

    def test_what_earlier_releases_marked_not_carried_over_comes_back(self):
        lost = dict(appearance="mod_a", name="雨衣", folder="Rain", created_at="2026-12-01", removed_at="2026-12-02", migration_failure="template_changed:body")
        deleted = {key: value for key, value in lost.items() if key != "migration_failure"}
        write_json(self.index, dict(imports=[lost, dict(deleted, appearance="mod_b")]))
        motions = self.library.import_index("fixture", "motion")
        take = dict(format="bvh", action="walk", clip="walk", title="walk", created_at="2026-12-01", removed_at="2026-12-02")
        write_json(motions, dict(imports=[dict(take, source=dict(file="kept.bvh")), dict(take, source=dict(file="deleted.bvh"))]))
        (motions.parent / "kept.bvh").write_bytes(b"")
        self.assertEqual(Library.prune(self.library.root / "current.json", self.fail), "pruned")
        self.assertEqual(self.records(), [("mod_a", "雨衣", None)])
        self.assertEqual([(e["source"]["file"], e["removed_at"]) for e in read_json(motions)["imports"]], [("kept.bvh", None)])

    def test_an_update_without_room_or_stopped_anywhere_leaves_the_version_before_whole(self):
        self.dress()
        with mock.patch.object(outfit_tool, "carry", side_effect=OSError(errno.ENOSPC, "No space left on device")), self.assertRaises(OSError):
            self.update("1.0.1")
        self.assertEqual((self.library.package("fixture").version, self.worn()), ("1.0.0", ["mod_a"]))
        before = {name: (self.library.root / name).read_bytes() for name in tree(self.library.root / "user") if (self.library.root / name).is_file()}
        # The process ends at each rename and catalog write in turn, for a newer package and for one of the same version.
        for version in ("1.0.0", "1.0.1"):
            source, ended = self.package(version, bones=2), 0
            for n in range(1, 20):
                result = subprocess.run([sys.executable, "-I", "-c", STOPPED, str(AGENTD), str(self.library.root), str(source), str(n)],
                                        capture_output=True, text=True, encoding="utf-8")
                self.assertIn(result.returncode, (0, 9), result.stderr)
                self.assertEqual(Library.prune(self.library.root / "current.json", self.fail), "pruned")
                self.assertEqual(self.worn(), ["mod_a"])
                if result.returncode == 0: break
                ended += 1
            self.assertGreater(ended, 3)
        self.assertEqual({name: data for name, data in before.items() if "imports/" in name and data != (self.library.root / name).read_bytes()}, {})

    def test_an_outfit_her_package_lacks_can_be_deleted(self):
        self.dress(); self.update("1.0.1", bones=3)
        done = tool_command("outfit_tool.py", "remove", "--library", self.library.root, "--character", "fixture", "--appearance", "mod_a")
        self.assertTrue(json.loads(done.stdout)["ok"], done.stderr)
        self.assertEqual((self.records(), tree(self.index.parent)), ([], ["imports.json"]))


# Install argv[3] into the library argv[2], ending the process before the argv[4]th rename.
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
Library(sys.argv[2]).install(sys.argv[3], replace=True)
"""


if __name__ == "__main__": unittest.main()
