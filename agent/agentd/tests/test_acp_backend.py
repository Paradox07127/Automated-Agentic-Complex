"""The acp backend: settings, the session built from them against the fake ACP agent, approvals, semantic runs and
discovery."""
import base64
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
from types import MethodType, SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from character_agent.harness import acp_agents, deepseek
from character_agent.harness.transport import classify_failure
from character_agent.harness.registry import HARNESSES
from character_agent.harness.transport import HarnessError
from character_agent.integration import CharacterAgentController
from character_agent.routes import http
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
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "agent.jsonl"
        for patch in (mock.patch.object(acp_agents, "SEARCH_DIRS", ()),
                      mock.patch.dict(os.environ, {"PATH": str(self.bin)})):
            patch.start()
            self.addCleanup(patch.stop)

    def agent(self, script, **env):
        exports = "".join(f"export {k}={v}\n" for k, v in {"FAKE_ACP_SCRIPT": script, "FAKE_ACP_LOG": self.log, **env}.items())
        path = self.bin / "claude-agent-acp"
        path.write_text(f"#!/bin/sh\n{exports}exec {sys.executable} -I -B {FAKE} \"$@\"\n", encoding="utf-8")
        path.chmod(0o755)
        return str(path)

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

    @unittest.skipIf(sys.platform == "win32", "harness discovery and install look only in POSIX locations")
    def test_turn_reaches_the_tool_handler_over_mcp(self):
        command = self.agent("normal")
        self.decision = "allow"
        session = self.session()
        self.assertEqual(session.config.agent_command, [command])
        self.assertEqual((session.config.session_meta, session.config.mode), (None, None))
        calls = []
        events = self.run_turn(session, tool_handler=lambda name, args, **_: calls.append((name, args)) or {"ok": True})
        ready = events[0]
        self.assertEqual((ready["type"], ready["tool_names"], ready["capabilities"]["tool_injection"]),
                         ("ready", ["fixture_read"], "mcp_stdio"))
        self.assertEqual(calls, [("fixture_read", {"path": "notes.txt"})])
        result = events[-1]
        self.assertEqual((result["type"], result["success"], result["text"]), ("result", True, "Hello world"))
        # The execute request goes to an approval card like any other.
        self.assertEqual(self.agent_log("permission")[0]["answer"]["result"]["outcome"]["optionId"], "allow-once")
        self.assertEqual((self.handled, [card["data"]["preview"]["kind"] for card in self.cards]), (["allow-once"], ["execute"]))
        self.assertEqual(self.controller._acp_logins, {"claude-acp": True})
        # web access off: claude-agent-acp is told to drop its own web tools
        self.assertEqual(self.agent_log("session_new")[0]["params"]["_meta"],
                         {"claudeCode": {"options": {"disallowedTools": ["WebSearch", "WebFetch"]}}})

    @unittest.skipIf(sys.platform == "win32", "harness discovery and install look only in POSIX locations")
    def test_deepseek_harness_runs_on_the_apps_key_or_the_desktop_clients_account(self):
        dsh = self.bin / "dsh"
        dsh.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        dsh.chmod(0o755)
        base = [str(dsh), "--profile", "acp", "--patch", str(deepseek.DSH_PATCH)]
        own = self.root / "kernel-login" / "deepseek" / "patch.json"
        self.controller.logins = SimpleNamespace(deepseek_patch=lambda: own)
        common = dict(state_dir=self.root / "runner" / "acp", api_key="", model="", runtime_source="local",
                      workspace_dir=str(self.root), native_tools=True)
        for auth, key, command, env_key in (
                ("api_key", "sk-synthetic", [*base, "--patch", str(own)], "sk-synthetic"),
                ("existing_login", "sk-synthetic", [*base, "--patch", str(deepseek.DSH_ACCOUNT_PATCH)], None)):
            with self.subTest(auth=auth):
                self.controller.deepseek_key = lambda: key
                config = {**DEFAULTS, **ACP, "acp_agent": "deepseek-harness", "auth_source": auth, "_turn_effort": None}
                session = HARNESSES["acp"].session(self.controller, config, common, TOOLS)
                self.addCleanup(session.close)
                self.assertEqual(session.config.agent_command, command)
                self.assertEqual(session.config.agent_env.get("DEEPSEEK_API_KEY"), env_key)
        self.controller.deepseek_key = lambda: None
        with self.assertRaisesRegex(ValueError, "missing_provider_api_key"):
            HARNESSES["acp"].session(self.controller, {**DEFAULTS, **ACP, "acp_agent": "deepseek-harness",
                                                       "auth_source": "api_key", "_turn_effort": None}, common, TOOLS)

    @unittest.skipIf(sys.platform == "win32", "harness discovery and install look only in POSIX locations")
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

    @unittest.skipIf(sys.platform == "win32", "harness discovery and install look only in POSIX locations")
    def test_a_prompt_rejected_for_its_login_clears_the_login_state(self):
        self.agent("auth")
        session = self.session()
        with self.assertRaises(HarnessError) as raised:
            self.run_turn(session)
        self.assertEqual(raised.exception.code, "acp_auth_required")
        self.assertEqual(self.controller._acp_logins, {"claude-acp": False})
        self.assertIsNone(session._proc)
        self.assertEqual(classify_failure("acp_auth_required", ["Auth required"])["code"], "auth_expired")


class AcpSemanticTest(AcpHarnessCase):
    """SemanticService.run with backend acp: one fake ACP agent session per task."""

    def setUp(self):
        super().setUp()
        support.enable_plugins(self, "harness_bridge")
        from brain.egress import EgressPolicy
        from brain.provider import Mouth
        from daemon.agentd_server import AgentdServer
        from infra.store import open_store
        from personal.episodes import Episodes
        from personal.history import History
        from personal.memory import Memory
        from sessions.tasks import TaskLedger
        self.db = open_store(self.root / "domain.sqlite")
        self.addCleanup(self.db.close)
        lock = threading.RLock()
        with mock.patch("socketserver.TCPServer.server_bind"), mock.patch("socketserver.TCPServer.server_activate"), \
                mock.patch.object(AgentdServer, "_tick_loop"):
            server = self.server = AgentdServer(("127.0.0.1", 48810), "hook", "ui")
        self.addCleanup(server.server_close)
        server.character = "aster"
        server.memory, server.history = Memory(self.db, lock=lock), History(self.db, lock=lock, character_id="birch")
        server.tasks, server.episodes = TaskLedger(self.db, lock=lock), Episodes(self.db, lock=lock)
        server.egress = EgressPolicy()
        server.mouth = Mouth(**support.dev_character())
        self.c = server.character_agent = CharacterAgentController(server, self.root / "state")
        self.addCleanup(lambda: (self.c.close(), self.c.store.close()))
        self.c.python = sys.executable
        self.c.settings.save({**ACP, "workspace_dir": str(self.root / "workspace")})
        self.sessions = []
        factory = self.c._session_factory
        self.c._session_factory = lambda *args, **kwargs: self.sessions.append(factory(*args, **kwargs)) or self.sessions[-1]

    @unittest.skipIf(sys.platform == "win32", "harness discovery and install look only in POSIX locations")
    def test_observation_image_reaches_the_agent_as_mcp_image_content(self):
        from character_agent.services.semantic import SemanticVision
        self.agent("json")
        png = b"\x89PNG\r\n\x1a\nfixture"
        self.assertEqual(SemanticVision(self.c.semantic).describe(png), "a terminal window")
        [reply] = [r["reply"]["result"] for r in self.agent_log("tool_result") if r["name"] == "observation_image"]
        self.assertEqual(reply["content"], [{"type": "image", "mimeType": "image/png",
                                             "data": base64.b64encode(png).decode()}])


class AcpAgentsRouteTest(AcpHarnessCase):
    def controller(self):
        controller = SimpleNamespace(_acp_probes={}, _lock=threading.RLock())
        controller.acp_agents = MethodType(CharacterAgentController.acp_agents, controller)
        controller.acp_install = MethodType(CharacterAgentController.acp_install, controller)
        return controller

    def post(self, controller, body):
        replies = []
        server = SimpleNamespace(ui_token="token", resetting=False, closing=False, character_agent=controller)
        handler = SimpleNamespace(path="/character/acp/install", server=server, auth=lambda token: token == "token",
                                  body=lambda: body, json=lambda status, data: replies.append((status, data)))
        self.assertTrue(http.route(handler, "POST", "/character/acp/install"))
        [reply] = replies
        return reply

    @unittest.skipIf(sys.platform == "win32", "harness discovery and install look only in POSIX locations")
    def test_install_runs_npm_for_the_picked_agent_and_lists_it_as_local_afterwards(self):
        log = self.root / "npm-argv"
        npm = self.bin / "npm"
        npm.write_text(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log}\nprintf '#!/bin/sh\\n' > {self.bin}/qwen\n"
                       f"/bin/chmod 755 {self.bin}/qwen\necho added 1 package\n", encoding="utf-8")
        npm.chmod(0o755)
        controller = self.controller()
        status, value = self.post(controller, {"agent_id": "qwen-code"})
        self.assertEqual((status, value), (200, {"ok": True, "agent_id": "qwen-code", "exit": 0, "output_tail": "added 1 package\n",
                                                 "command": [str(npm), "install", "-g", "@qwen-code/qwen-code@0.28.0"]}))
        self.assertEqual(log.read_text(encoding="utf-8"), "install -g @qwen-code/qwen-code@0.28.0\n")
        qwen = next(a for a in self.get(controller)["agents"] if a["id"] == "qwen-code")
        self.assertEqual((qwen["source"], qwen["command"]), ("local", [str(self.bin / "qwen"), "--acp"]))

    def get(self, controller, query=""):
        replies = []
        server = SimpleNamespace(ui_token="token", resetting=False, closing=False, character_agent=controller)
        handler = SimpleNamespace(path="/character/acp/agents" + query, server=server, auth=lambda token: token == "token",
                                  json=lambda status, data: replies.append((status, data)))
        self.assertTrue(http.route(handler, "GET", "/character/acp/agents"))
        [(status, value)] = replies
        self.assertEqual(status, 200)
        return value


if __name__ == "__main__":
    unittest.main()
