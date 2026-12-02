import ast
import graphlib
import tempfile
import unittest
from pathlib import Path

import support  # noqa: F401

ROOT = Path(__file__).resolve().parents[1]
DOMAIN = ("sessions", "observation", "personal", "character", "voice", "models", "motion", "traces", "tool_gateway",
          "brain", "character_agent")
# Read by test_stderr_prints.
UPPER = {"daemon", "api", *DOMAIN}


def load_imports(root=ROOT):
    """Module under root -> the modules loading it runs: its top-level imports and the packages they pass through. An
    import inside a function runs on call, and one under `if TYPE_CHECKING:` never runs."""
    files = {}
    for path in root.rglob("*.py"):
        rel = path.relative_to(root)
        if rel.parts[0] in ("tests", ".venv") or "__pycache__" in rel.parts:
            continue
        parts = rel.with_suffix("").parts
        files[".".join(parts[:-1] if parts[-1] == "__init__" else parts)] = path

    def known(name):
        while name and name not in files:
            name = name.rpartition(".")[0]
        return name

    graph = {}
    for name, path in files.items():
        package = name.split(".") if path.name == "__init__.py" else name.split(".")[:-1]
        edges, body = set(), list(ast.parse(path.read_text(encoding="utf-8")).body)
        while body:
            node = body.pop()
            if isinstance(node, ast.If) and "TYPE_CHECKING" in ast.unparse(node.test):
                body += node.orelse
            elif isinstance(node, (ast.If, ast.Try)):
                body += [*node.body, *node.orelse, *getattr(node, "finalbody", []),
                         *(s for handler in getattr(node, "handlers", []) for s in handler.body)]
            elif isinstance(node, ast.Import):
                edges.update(known(alias.name) for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ""
                if node.level:
                    base = ".".join([*package[:len(package) - node.level + 1], *([node.module] if node.module else [])])
                edges.update(known(f"{base}.{alias.name}") for alias in node.names)
        # `import a.b.c` runs a/__init__ and a/b/__init__ first; the importer's own packages are already loading.
        mine = {".".join(name.split(".")[:n]) for n in range(1, name.count(".") + 2)}
        passed = {".".join(e.split(".")[:n]) for e in edges if e for n in range(1, e.count(".") + 1)}
        graph[name] = {e for e in edges | {p for p in passed if p in files} if e and e not in mine}
    return graph

class LayerTest(unittest.TestCase):
    def test_no_import_cycle_at_load(self):
        try:
            graphlib.TopologicalSorter(load_imports()).prepare()
        except graphlib.CycleError as error:
            self.fail(f"agentd modules import each other at load time: {error.args[1]}")

    def test_load_imports_follows_package_inits_and_skips_type_checking(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "pkg").mkdir()
            (root / "start.py").write_text("import pkg.child\nneeded = 1\n", encoding="utf-8")
            (root / "pkg" / "__init__.py").write_text("from start import needed\n", encoding="utf-8")
            (root / "pkg" / "child.py").write_text("", encoding="utf-8")
            (root / "a.py").write_text("from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import b\n", encoding="utf-8")
            (root / "b.py").write_text("import a\n", encoding="utf-8")
            graph = load_imports(root)
        self.assertEqual(graph["start"], {"pkg", "pkg.child"})
        self.assertEqual(graph["a"], set())
        with self.assertRaises(graphlib.CycleError):
            graphlib.TopologicalSorter(graph).prepare()


if __name__ == "__main__":
    unittest.main()
