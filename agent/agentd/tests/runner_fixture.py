"""An engine's link driven as a session drives it, against the fakes in fixtures/."""
import json
import os
from pathlib import Path
import queue
import sys
import tempfile

from support import program
from character_agent.harness.acp_runner import AcpRunner
from character_agent.harness.claude_runner import ClaudeRunner

FIXTURES = Path(__file__).resolve().parent / "fixtures"
TOOLS = [{"name": "fixture_read", "description": "Read a fixture",
          "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}]


def fake_claude(directory, script="normal"):
    """An executable `claude` in `directory` that runs the fake with its script, and the fake's log."""
    log = os.path.join(directory, "cli.jsonl")
    return program(directory, "claude", FIXTURES / "fake_claude_cli.py", FAKE_CLAUDE_SCRIPT=script, FAKE_CLAUDE_LOG=log), log


class Link:
    def __init__(self, test, kind, script, tools=TOOLS, agent_env=None, agent_args=(), **config):
        directory = tempfile.TemporaryDirectory()
        test.addCleanup(directory.cleanup)
        config = {"state_dir": os.path.join(directory.name, "state"), "model": "", "approval_mode": "auto", **config}
        if kind == "claude":
            config["cli_path"], self.log = fake_claude(directory.name, script)
        else:
            self.log = os.path.join(directory.name, "agent.jsonl")
            config.update(agent_command=[sys.executable, "-I", "-B", str(FIXTURES / "fake_acp_agent.py"), *agent_args],
                          agent_env={"FAKE_ACP_SCRIPT": script, "FAKE_ACP_LOG": self.log, **(agent_env or {})})
        self.events = queue.Queue()
        self.runner = {"claude": ClaudeRunner, "acp": AcpRunner}[kind](config, dict(os.environ))
        self.runner.start(self.events.put)
        test.addCleanup(self.runner.close)
        self.runner.send({"type": "init", "system_prompt": "-Synthetic personal assistant.", "tools": tools})

    def next(self, kind, timeout=20):
        """(the next event of this kind, every event up to it)"""
        seen = []
        while True:
            event = self.events.get(timeout=timeout)
            if event is None:
                raise AssertionError(f"the engine ended before {kind}; saw {seen}")
            seen.append(event)
            if event["type"] == kind:
                return event, seen

    def query(self, run_id="run-1", folders=(), images=()):
        self.runner.send({"type": "query", "run_id": run_id, "prompt": "Read my notes", "history": None, "material": [], "folders": list(folders),
                          "images": list(images)})

    def tell(self, *messages):
        """What a CLI of the script "told" says next."""
        with open(self.log + ".say", "a", encoding="utf-8") as f:
            f.writelines(json.dumps(message) + "\n" for message in messages)

    def permit(self, request, option_id, run_id="run-1"):
        self.runner.send({"type": "permission_result", "run_id": run_id, "request_id": request["request_id"],
                          "option_id": option_id})

    def logged(self, event):
        with open(self.log, encoding="utf-8") as f:
            return [r for r in map(json.loads, f) if r["event"] == event]
