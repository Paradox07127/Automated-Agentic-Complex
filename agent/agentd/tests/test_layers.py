import ast
import graphlib
import unittest
from pathlib import Path

import support  # noqa: F401

ROOT = Path(__file__).resolve().parents[1]
DOMAIN = ("sessions", "observation", "personal", "character", "voice", "models", "motion", "traces", "tool_gateway",
          "brain", "character_agent")
# Packages above the domain layer, and the domain packages themselves: infra/ imports none of them.
UPPER = {"daemon", "api", *DOMAIN}


def imported_packages(package):
    """(file, top-level name) of every import statement under agent/agentd/<package>/, lazy ones included."""
    for path in sorted((ROOT / package).rglob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                yield from ((path, alias.name.split(".")[0]) for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                yield path, node.module.split(".")[0]



def load_imports():
    """agentd module -> the agentd modules its top-level statements import; an import inside a function runs on call."""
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
            if isinstance(node, (ast.If, ast.Try)):
                body += [*node.body, *node.orelse, *getattr(node, "finalbody", []),
                         *(s for handler in getattr(node, "handlers", []) for s in handler.body)]
            elif isinstance(node, ast.Import):
                edges.update(known(alias.name) for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ""
                if node.level:
                    base = ".".join([*package[:len(package) - node.level + 1], *([node.module] if node.module else [])])
                edges.update(known(f"{base}.{alias.name}") for alias in node.names)
        graph[name] = {e for e in edges if e and e != name}
    return graph

class LayerTest(unittest.TestCase):
    def test_domain_packages_do_not_import_daemon_or_api(self):
        bad = [f"{p.relative_to(ROOT)}: {name}" for package in DOMAIN for p, name in imported_packages(package)
               if name in ("daemon", "api")]
        self.assertEqual(bad, [])

    def test_no_import_cycle_at_load(self):
        try:
            graphlib.TopologicalSorter(load_imports()).prepare()
        except graphlib.CycleError as error:
            self.fail(f"agentd modules import each other at load time: {error.args[1]}")

    def test_infra_imports_no_upper_layer(self):
        bad = [f"{p.relative_to(ROOT)}: {name}" for p, name in imported_packages("infra") if name in UPPER]
        self.assertEqual(bad, [])

    def test_imports_are_absolute_outside_the_harness(self):
        bad = [f"{p.relative_to(ROOT)}:{node.lineno}" for p in sorted(ROOT.rglob("*.py"))
               if "harness" not in p.parts
               for node in ast.walk(ast.parse(p.read_text(encoding="utf-8")))
               if isinstance(node, ast.ImportFrom) and node.level > 0]
        self.assertEqual(bad, [], "import absolutely (from observation.blacklist import X)")

    def test_harness_writes_each_default_once(self):
        # The approval window is POLICY's; the budget check and the timeout defaults are harness/transport.py's.
        texts = ('"permission_timeout", 180', '"tool_timeout", 210', "= 180.0", "= 210.0", "= 30.0",
                 'ValueError("invalid_budget")')
        bad = [f"{p.name}: {text}" for p in sorted((ROOT / "character_agent" / "harness").glob("*.py"))
               if p.name != "transport.py" for text in texts if text in p.read_text(encoding="utf-8")]
        self.assertEqual(bad, [])

    def test_cursor_rings_are_feeds(self):
        bad = [f"{p.relative_to(ROOT)}: {node.name}" for p in sorted(ROOT.rglob("*.py"))
               if p != ROOT / "character" / "feed.py" and "tests" not in p.relative_to(ROOT).parts
               for node in ast.walk(ast.parse(p.read_text(encoding="utf-8"))) if isinstance(node, ast.ClassDef)
               and {"since", "stream_state"} <= {f.name for f in node.body if isinstance(f, ast.FunctionDef)}]
        self.assertEqual(bad, [], "hold a character.feed.Feed instead of another seq ring")

    def test_jsonl_logs_are_pruned_logs(self):
        bad = [str(p.relative_to(ROOT)) for p in sorted(ROOT.rglob("*.py"))
               if p != ROOT / "infra" / "store.py" and "tests" not in p.relative_to(ROOT).parts
               and "rewrite_jsonl" in p.read_text(encoding="utf-8")]
        self.assertEqual(bad, [], "keep a pruned JSONL log in an infra.store.PrunedLog")

    def test_character_agent_state_names_are_infra_paths(self):
        names = ("character-agent", "character-workspace.sqlite")
        bad = [f"{p.relative_to(ROOT)}:{node.lineno}" for p in sorted(ROOT.rglob("*.py"))
               if p != ROOT / "infra" / "paths.py" and "tests" not in p.relative_to(ROOT).parts
               for node in ast.walk(ast.parse(p.read_text(encoding="utf-8")))
               if isinstance(node, ast.Constant) and isinstance(node.value, str)
               and any(name in node.value.split("/") for name in names)]
        self.assertEqual(bad, [], "build character-agent state paths with infra.paths")


if __name__ == "__main__":
    unittest.main()
