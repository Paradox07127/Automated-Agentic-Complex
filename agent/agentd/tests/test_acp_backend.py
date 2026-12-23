"""The acp backend's approval cards against the fake ACP agent."""
import json
import os
from pathlib import Path
import sys
import tempfile
from types import MethodType, SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from character_agent.harness import acp_agents
from character_agent.harness.registry import HARNESSES
from character_agent.harness.transport import join_reapers
from character_agent.integration import CharacterAgentController
from character_agent.services.interactions import InteractionService
from character_agent.services.settings import DEFAULTS
from character_agent.services.store import RunStore
import support

FAKE = Path(__file__).resolve().parent / "fixtures/fake_acp_agent.py"
TOOLS = [{"name": "fixture_read", "description": "Read a fixture",
          "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}]
ACP = {"backend": "acp", "runtime_source": "local", "acp_agent": "claude-acp"}


class AcpHarnessCase(unittest.TestCase):
    """A temp bin whose claude-agent-acp is the fake ACP agent; nothing else is on the search path."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(join_reapers)  # a runner still open holds the directory it works in
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "agent.jsonl"
        for patch in (mock.patch.object(acp_agents, "SEARCH_DIRS", ()),
                      mock.patch.dict(os.environ, {"PATH": str(self.bin)})):
            patch.start()
            self.addCleanup(patch.stop)

    def agent(self, script, **env):
        return support.program(self.bin, "claude-agent-acp", FAKE, FAKE_ACP_SCRIPT=script, FAKE_ACP_LOG=self.log, **env)

    def agent_log(self, event):
        with open(self.log, encoding="utf-8") as f:
            return [r for r in map(json.loads, f) if r["event"] == event]


class AcpSessionTest(AcpHarnessCase):
    def setUp(self):
        super().setUp()
        self.store = RunStore(self.root / "ledger.sqlite3")
        self.addCleanup(self.store.db.close)
        self.cards = []
        self.decision = None
        self.interactions = InteractionService(self.store, emit=self.card)
        self.controller = SimpleNamespace(python=sys.executable, store=self.store, interactions=self.interactions, semantic=SimpleNamespace(reply=lambda: None),
                                          _acp_logins={}, server=SimpleNamespace(_turn_trace=None, egress=EgressPolicy()))
        self.handled = []
        approve = MethodType(CharacterAgentController._harness_permission, self.controller)
        self.controller._harness_permission = lambda request, source, name: \
            self.handled.append(approve(request, source, name)) or self.handled[-1]

    def card(self, event):
        """Answer each new approval card as the user would."""
        if event["state"] != "pending" or self.decision is None:
            return
        row = self.interactions.get(event["request_id"])
        self.cards.append(row)
        self.interactions.resume_answer(self.interactions.record_answer(event["request_id"], row["revision"], {"decision": [self.decision]}))

    def session(self):
        config = {**DEFAULTS, **ACP, "_turn_effort": None}
        common = dict(state_dir=self.root / "runner" / "acp", api_key="", model="", runtime_source="local",
                      workspace_dir=str(self.root), native_tools=True)
        session = HARNESSES["acp"].session(self.controller, config, common, TOOLS)
        self.addCleanup(session.close)
        return session

    def run_turn(self, session, run_id="run-1", tool_handler=None):
        self.store.begin(run_id, "c" * 32, "aster", 1)
        return list(session.stream("Read my notes", system_prompt="Synthetic assistant.", run_id=run_id,
                                   tool_handler=tool_handler))

    def test_edit_goes_on_an_approval_card(self):
        self.agent("edit")
        for decision, option_id, agent_answer in (("allow", "allow-once", "allow-once"), ("deny", None, "reject-once")):
            with self.subTest(decision=decision):
                self.log.unlink(missing_ok=True)
                self.handled.clear()
                self.cards.clear()
                self.decision = decision
                session = self.session()
                events = self.run_turn(session, run_id="run-" + decision)
                self.assertTrue(events[-1]["success"])
                self.assertEqual(self.handled, [option_id])
                [card] = self.cards
                self.assertEqual((card["kind"], card["run_id"]), ("approval", "run-" + decision))
                self.assertEqual(card["data"]["preview"], {"source": "acp_agent", "agent": "Claude Agent",
                    "title": "Edit notes.txt", "kind": "edit", "locations": ["/work/notes.txt"],
                    "raw_input": {"path": "/work/notes.txt", "new_text": "hi"}})
                self.assertEqual(card["data"]["approval_answers"], ["allow", "deny"])
                self.assertIn("permission_requested", [e["type"] for e in events])
                self.assertEqual(self.agent_log("permission")[0]["answer"]["result"]["outcome"]["optionId"], agent_answer)
                session.close()

if __name__ == "__main__":
    unittest.main()
