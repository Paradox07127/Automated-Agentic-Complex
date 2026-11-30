import ast
import unittest

import support  # noqa: F401
from test_layers import ROOT, UPPER

# (file, the message's leading literal text) -> why that print stays; every other message goes through logging.
ALLOWED = {
    ("daemon/main.py", "agentd: shut down cleanly"):
        "app/electron's agentd integration test and test_c9_process read this exact line",
    ("api/handler.py", "agentd: /interaction/tap region ignored: "): "owned by another change",
    ("character_agent/integration.py", "idle runner cleanup: "): "owned by another change",
    ("character_agent/harness/acp_runner.py", "acp runner could not remove its workspace: "):
        "runs in the runner subprocess, which configures no logging",
    ("character_agent/harness/codex_runner.py", "codex runner could not preseed its state database: "):
        "runs in the runner subprocess, which configures no logging",
    ("character_agent/harness/tool_bridge.py", "MCP bridge refused: "):
        "the MCP bridge script the agent CLI runs by path; stdout is JSON-RPC and no logging is configured",
}


def head(node):
    """The leading literal text of a print's first argument, "" when it starts with no literal."""
    first = node.args[0] if node.args else None
    if isinstance(first, ast.JoinedStr):
        first = first.values[0] if first.values else None
    elif isinstance(first, ast.BinOp):
        first = first.left
    return first.value if isinstance(first, ast.Constant) and isinstance(first.value, str) else ""


def stderr_prints():
    """(file, head, line) of every print(..., file=sys.stderr) under daemon/, api/, infra/ and the domain packages."""
    for package in sorted({"infra", *UPPER}):
        for path in sorted((ROOT / package).rglob("*.py")):
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "print"
                        and any(k.arg == "file" and ast.unparse(k.value) == "sys.stderr" for k in node.keywords)):
                    yield path.relative_to(ROOT).as_posix(), head(node), node.lineno


class StderrPrintTest(unittest.TestCase):
    def test_daemon_messages_go_through_logging(self):
        found = list(stderr_prints())
        bad = [f"{file}:{line} {text!r}" for file, text, line in found if (file, text) not in ALLOWED]
        self.assertEqual(bad, [], "use logging.getLogger(__name__) so agentd.log keeps one line format")
        self.assertEqual(set(ALLOWED) - {(file, text) for file, text, _ in found}, set(), "stale allow-list entry")


if __name__ == "__main__":
    unittest.main()
