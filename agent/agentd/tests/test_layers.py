import ast
import graphlib
import unittest
from pathlib import Path

import support  # noqa: F401

ROOT = Path(__file__).resolve().parents[1]


def load_imports():
    """Module under ROOT -> the modules loading it runs: its top-level imports and the packages they pass through. An
    import inside a function runs on call, and one under `if TYPE_CHECKING:` never runs."""
    files = {}
    for path in ROOT.rglob("*.py"):
        rel = path.relative_to(ROOT)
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


if __name__ == "__main__":
    unittest.main()
