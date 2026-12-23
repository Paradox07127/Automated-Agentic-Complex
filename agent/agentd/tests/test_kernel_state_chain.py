"""Real pi, ACP and Claude Code sessions driven by PersonalAgentRuntime: the run events and items the character's state
is built from."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from character_agent.harness.pi_config import PiConfig
from character_agent.harness.pi_transport import ManagedPiSession
from character_agent.harness.registry import HARNESSES
from character_agent.harness.transport import join_reapers
from character_agent.runtime import PersonalAgentRuntime
from character_agent.services.knowledge import KnowledgeService
from character_agent.services.settings import DEFAULTS
from character_agent.services.store import RunStore
from character_agent.services.workspace import WorkspaceService
from infra.store import open_store
from personal.history import History
from personal.memory import Memory
from sessions.tasks import TaskLedger
from tool_gateway.gateway import ToolGateway
from test_acp_backend import ACP, AcpHarnessCase
from test_claude_runner import fake_cli
from test_character_agent_pi import HAS_SDK, NODE, RUNTIME, FixtureModel


class Chain:
    """A PersonalAgentRuntime whose sessions come from `self.make_session(definitions)`."""

    def start_runtime(self):
        self.db = open_store(self.root / 'domain.sqlite')
        self.addCleanup(self.db.close)
        memory, history = Memory(self.db), History(self.db, character_id="birch")
        self.workspace = WorkspaceService(self.root / 'workspace', egress=EgressPolicy())
        self.addCleanup(self.workspace.close)
        self.events = []
        self.knowledge = lambda: KnowledgeService(memory=memory, history=history, egress=EgressPolicy(),
                                                  permitted=lambda source, row: False)
        store = RunStore(self.root / 'runtime' / 'runs.sqlite')
        self.addCleanup(store.close)
        self.runtime = PersonalAgentRuntime(self.root / 'runtime', self.make_session, self.workspace, egress=EgressPolicy(),
                                            run_store=store, tools=ToolGateway(store),
                                            tasks=TaskLedger(self.db), backend=self.backend, model='fixture',
                                            event_sink=self.events.append)
        self.addCleanup(self.runtime.close)

    def run_turn(self):
        return self.runtime.run(run_id='run-1', text='Read my notes', system_prompt='Synthetic assistant.', history=[],
                                character_id='one', generation=1, knowledge=self.knowledge())

    def assert_answered(self, answer):
        self.start_runtime()
        reply = self.run_turn()
        self.assertIsNone(reply.error)
        self.assertEqual(reply.text, answer)
        self.assertEqual(self.runtime.store.get('run-1')['state'], 'completed')
        text = [e for e in self.events if e.get('kind') == 'assistant_text' and 'item_seq' in e]
        self.assertEqual(''.join(e.get('text_delta', '') for e in text), answer)
        self.assertIn('completed', {e['status'] for e in text})

    def tool_calls(self, phase, tool):
        """The call ids of the tool's reports in this phase: each call is reported once."""
        return [e['tool_call_id'] for e in self.events if e.get('phase') == phase and 'item_id' not in e and e.get('tool') == tool]


class AcpChainTest(Chain, AcpHarnessCase):
    backend = 'acp'

    def make_session(self, definitions, harness_tools):
        store = self.runtime.store
        controller = SimpleNamespace(python=sys.executable, store=store, interactions=None, _acp_logins={},
                                     _harness_permission=lambda request, source, name: None)
        config = {**DEFAULTS, **ACP, "_turn_effort": None}
        common = dict(state_dir=self.root / "runner" / "acp", api_key="", model="", runtime_source="local",
                      workspace_dir=str(self.root), native_tools=True)
        session = HARNESSES["acp"].session(controller, config, common, definitions)
        self.addCleanup(session.close)
        return session

    def test_text_tools_and_answer_reach_the_run(self):
        self.agent("normal")
        self.assert_answered("Hello world")
        [started] = self.tool_calls('tool_started', 'execute')
        self.assertEqual(self.tool_calls('tool_finished', 'execute'), [started])


class ClaudeChainTest(Chain, unittest.TestCase):
    backend = 'claude'

    def setUp(self):
        import tempfile
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(join_reapers)  # a runner still open holds the directory it works in
        self.root = Path(tmp.name)
        self.cli, _ = fake_cli(self.root)

    def make_session(self, definitions, harness_tools):
        self.first_tool = definitions[0]['name']
        controller = SimpleNamespace(python=sys.executable,
                                     _selected_runtime=lambda config: {'path': self.cli, 'entry_supported': True},
                                     _harness_permission=lambda request, source, name: None)
        config = {**DEFAULTS, 'backend': 'claude', 'runtime_source': 'local', '_turn_effort': None}
        common = dict(state_dir=self.root / 'runner' / 'claude', api_key='', model='', runtime_source='local',
                      workspace_dir=str(self.root), native_tools=True)
        session = HARNESSES['claude'].session(controller, config, common, definitions)
        self.addCleanup(session.close)
        return session

    def test_endfield_tool_and_streamed_answer_reach_the_run(self):
        self.assert_answered('Hello world')
        for phase in ('tool_started', 'tool_finished'):
            self.assertEqual(self.tool_calls(phase, self.first_tool), ['toolu_1'])


@unittest.skipUnless(HAS_SDK, 'Pinned Pi SDK unavailable; run python3 -I agent/agentd/character_agent/harness/pi_install_runtime.py --destination .local/pi-runtime --npm "$(which npm)" first')
class PiChainTest(Chain, unittest.TestCase):
    backend = 'pi'

    def setUp(self):
        import tempfile
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.model = FixtureModel(['finished'])
        self.addCleanup(self.model.close)

    def make_session(self, definitions, harness_tools):
        config = PiConfig(self.root / 'private', 'endfield-fixture', 'fixture', node=NODE, runtime_dir=RUNTIME,
                          auth_source='none', base_url=self.model.url)
        session = ManagedPiSession(config, definitions)
        self.addCleanup(session.close)
        return session

    def test_the_streamed_answer_reaches_the_run(self):
        self.assert_answered('finished')


if __name__ == '__main__':
    unittest.main()
