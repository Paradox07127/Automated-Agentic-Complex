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
from character_agent.services.approvals import WorkApprovals
from character_agent.services.settings import DEFAULTS
from character_agent.services.store import RunStore
from sessions.approvals import ApprovalBroker
import support

FAKE = Path(__file__).resolve().parent / "fixtures/fake_acp_agent.py"
TOOLS = [{"name": "fixture_read", "description": "Read a fixture",
          "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}]
ACP = {"backend": "acp", "runtime_source": "local", "acp_agent": "goose"}


class AcpHarnessCase(unittest.TestCase):
    """A temp bin whose goose is the fake ACP agent; nothing else is on the search path."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(join_reapers)  # a runner still open holds the directory it works in
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "agent.jsonl"
        for patch in (mock.patch.object(acp_agents, "acp_search_dirs", return_value=()),
                      mock.patch.dict(os.environ, {"PATH": str(self.bin)})):
            patch.start()
            self.addCleanup(patch.stop)

    def agent(self, script):
        return support.program(self.bin, "goose", FAKE, FAKE_ACP_SCRIPT=script, FAKE_ACP_LOG=self.log)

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
        self.broker = ApprovalBroker()
        server = SimpleNamespace(_turn_trace=None, egress=EgressPolicy())
        self.controller = SimpleNamespace(store=self.store, workspace=None, server=server,
                                          settings=SimpleNamespace(snapshot=lambda: {"approval_mode": "ask"}),
                                          engine=SimpleNamespace(approval_in_force=lambda source, chosen: chosen),
                                          approvals=WorkApprovals(self.broker, self.store, lambda: server.egress, lambda run_id: None),
                                          _handed_over=lambda *_: False, _acp_logins={}, _runtime_changed=mock.Mock())
        opens = self.broker.open

        def opened(*args, **more):
            card = opens(*args, **more)
            self.card(card)
            return card
        self.broker.open = opened
        self.controller._harness_permission = MethodType(CharacterAgentController._harness_permission, self.controller)

    def card(self, request):
        """Answer each new approval card as the user would."""
        self.cards += self.broker.pending()
        self.broker.decide(request.request_id, request.generation, self.decision)

    def session(self):
        config = {**DEFAULTS, **ACP}
        common = dict(state_dir=self.root / "runner" / "acp", api_key="", model="",
                      workspace_dir=str(self.root), native_tools=True)
        session = HARNESSES["acp"].session(self.controller, config, common, TOOLS)
        self.addCleanup(session.close)
        return session

    def test_a_message_the_agent_answers_with_an_error_leaves_its_session_open(self):
        self.agent("busy")
        session = self.session()
        for run_id in ("run-1", "run-2"):
            end = list(session.stream("Read my notes", system_prompt="Synthetic assistant.", run_id=run_id))[-1]
            self.assertEqual((end["success"], end["error"], end["failure"]["code"]), (False, "acp_prompt_failed", "provider_overloaded"))
        self.assertTrue(session.running)
        self.assertEqual(len(self.agent_log("session_new")), 1)

    def test_the_pictures_of_a_message_go_only_to_an_agent_that_takes_them(self):
        for script, takes in (("pictures", True), ("text_only", False)):
            with self.subTest(script):
                self.log.unlink(missing_ok=True)
                self.agent(script)
                session = self.session()
                self.assertEqual(session.takes_pictures("Synthetic assistant."), takes)
                events = list(session.stream("What is this?", system_prompt="Synthetic assistant.", run_id="run-1", images=[support.PICTURE]))
                self.assertTrue(events[-1]["success"], events[-1])
                [sent] = self.agent_log("prompt")
                self.assertEqual([part for part in sent["content"] if part["type"] == "image"], [{"type": "image", **support.PICTURE}] * takes)
                self.assertIn("What is this?", sent["content"][-1]["text"])
                session.close()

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
                self.assertEqual((card["work"]["run_id"], card["work"]["agent"], card["source"]), (run_id, "goose", "acp_agent"))
                self.assertEqual((card["tool_name"], card["title"], card["tool_summary"]),
                                 ("edit", "Edit notes.txt", "path: /work/notes.txt\nnew_text: hi"))
                self.assertEqual(card["options"], ["allow", "allow_session", "deny"])
                self.assertEqual(self.agent_log("permission")[0]["answer"]["result"]["outcome"]["optionId"], agent_answer)
                session.close()
