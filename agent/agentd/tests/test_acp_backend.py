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

    def agent(self, script):
        return support.program(self.bin, "claude-agent-acp", FAKE, FAKE_ACP_SCRIPT=script, FAKE_ACP_LOG=self.log)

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
        self.controller = SimpleNamespace(store=self.store, interactions=self.interactions,
                                          _acp_logins={}, _runtime_changed=mock.Mock(), server=SimpleNamespace(_turn_trace=None, egress=EgressPolicy(),
                                                                 word_language=lambda: 'zh-Hans'))
        self.controller._harness_permission = MethodType(CharacterAgentController._harness_permission, self.controller)

    def card(self, event):
        """Answer each new approval card as the user would."""
        if event["state"] != "pending" or self.decision is None:
            return
        row = self.interactions.get(event["request_id"])
        self.cards.append(row)
        self.interactions.resume_answer(self.interactions.record_answer(event["request_id"], row["revision"], {"decision": [self.decision]}))

    def session(self):
        config = {**DEFAULTS, **ACP}
        common = dict(state_dir=self.root / "runner" / "acp", api_key="", model="",
                      workspace_dir=str(self.root), native_tools=True)
        session = HARNESSES["acp"].session(self.controller, config, common, TOOLS)
        self.addCleanup(session.close)
        return session

    def test_edit_goes_on_an_approval_card(self):
        self.agent("edit")
        for decision, agent_answer in (("allow", "allow-once"), ("deny", "reject-once")):
            with self.subTest(decision=decision):
                self.log.unlink(missing_ok=True)
                self.cards.clear()
                self.decision = decision
                run_id = "run-" + decision
                self.store.begin(run_id, "c" * 32, "aster", 1)
                session = self.session()
                events = list(session.stream("Read my notes", system_prompt="Synthetic assistant.", run_id=run_id))
                self.assertTrue(events[-1]["success"])
                self.controller._runtime_changed.assert_called()  # the engine page hears of the sign-in
                [card] = self.cards
                self.assertEqual((card["kind"], card["run_id"]), ("approval", run_id))
                self.assertEqual(card["data"]["preview"], {"source": "acp_agent", "agent": "Claude Agent",
                    "title": "Edit notes.txt", "kind": "edit", "locations": ["/work/notes.txt"],
                    "raw_input": {"path": "/work/notes.txt", "new_text": "hi"}})
                self.assertEqual(card["data"]["approval_answers"], ["allow", "deny"])
                self.assertEqual(self.agent_log("permission")[0]["answer"]["result"]["outcome"]["optionId"], agent_answer)
                session.close()

if __name__ == "__main__":
    unittest.main()
