import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

import support  # noqa: F401

from components.tree import tree, tree_sha256

TOOLS = Path(__file__).resolve().parents[3] / "tools" / "release" / "component_manifest.py"


def release_tool():
    spec = importlib.util.spec_from_file_location("component_manifest_under_test", TOOLS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class TreeTest(unittest.TestCase):
    def test_hash_equals_the_release_tool(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "bin").mkdir()
            (root / "bin" / "run").write_bytes(b"#!/bin/sh\n")
            os.chmod(root / "bin" / "run", 0o755)
            (root / "lib" / "deep").mkdir(parents=True)
            (root / "lib" / "deep" / "data.bin").write_bytes(bytes(range(256)) * 5)
            (root / "lib" / "Ä-名.txt").write_text("non ascii", encoding="utf-8")
            (root / "component.json").write_text("{}", encoding="utf-8")
            (root / ".DS_Store").write_bytes(b"x")
            (root / "__pycache__").mkdir()
            (root / "__pycache__" / "x.pyc").write_bytes(b"x")
            (root / "empty").mkdir()
            if os.name != "nt":
                os.symlink("bin/run", root / "link")
            expected = release_tool()._tree(root)
            self.assertEqual(tree(root), expected)
            self.assertEqual(tree_sha256(root), expected[0])
            self.assertEqual(expected[1], 3 if os.name == "nt" else 4)


if __name__ == "__main__":
    unittest.main()
