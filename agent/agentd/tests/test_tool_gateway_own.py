"""Own-session approvals open a card, and the user's answer reaches Codex."""
from concurrent.futures import Future
from pathlib import Path
import tempfile
import threading
import unittest

from support import until
from character_agent.harness.stdio import RunnerFailure
from infra.store import open_store
from sessions.approvals import ApprovalBroker
from tool_gateway.computer_use import SERVER_NAME
from sessions.own import CodexBackend, OwnSession, SessionManager, SessionRun
from test_computer_use import SOCKET_DIR, Native

GRANTED = {"enabled": True, "reading": True, "stopped": False}


class OwnApprovalPolicyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="tgo-", dir=SOCKET_DIR)
        self.native = Native(self.tmp.name)
        self.status = GRANTED
        self.native.reply = lambda request: {"id": request["id"], "result": self.status}
        self.broker = ApprovalBroker()
        self.manager = SessionManager(self.broker, lambda *_: None, Path(self.tmp.name), "http://localhost", "hook",
                                      store=open_store(Path(self.tmp.name) / "own.sqlite"),
                                      computer_control=self.native.config)
        self.session = OwnSession("codex", self.tmp.name, "desktop task", "workspace_write")
        self.session.native_id = "thread-1"
        # In a turn: approvals answer only the turn they were asked in.
        self.manager.sessions[self.session.session_id] = self.session
        self.session.busy, self.session.run = True, SessionRun()
        self.session.run.phase = "running"
        self.session.run.started.set()  # close() waits for a start that no message() makes here
        self.backend = object.__new__(CodexBackend)
        self.backend.manager, self.backend.session, self.backend.changes = self.manager, self.session, {}

    def tearDown(self):
        self.manager.close()
        self.manager.store.close()
        self.native.close()
        self.tmp.cleanup()

    FORM = {"threadId": "thread-1", "serverName": SERVER_NAME, "mode": "form", "requestedSchema": {"type": "object", "properties": {}},
            "_meta": {"codex_approval_kind": "mcp_tool_call",
                      "tool_params": {"action": "press", "snapshot_id": "s", "element_id": "e"}}}

    def answer(self, method, params, decision):
        """The card the request opens, and the reply once it is decided."""
        reply = Future()
        threading.Thread(target=self.backend._answer, args=(method, params, reply, self.session.run), daemon=True).start()
        [card] = until(self, self.broker.pending)
        self.assertTrue(self.broker.decide(card["request_id"], card["generation"], decision, None)[0])
        return card, reply.result(5)

    def test_desktop_with_computer_use_off_opens_card(self):
        self.status = {**GRANTED, "enabled": False}
        card, reply = self.answer("mcpServer/elicitation/request", self.FORM, "allow")
        self.assertEqual((card["tool_name"], reply), ("desktop_control", {"action": "accept", "content": {}}))

    def test_a_well_formed_act_opens_no_second_card_while_computer_use_is_on(self):
        reply = Future()
        threading.Thread(target=self.backend._answer, args=("mcpServer/elicitation/request", self.FORM, reply, self.session.run), daemon=True).start()
        self.assertEqual((reply.result(5), self.broker.pending()), ({"action": "accept", "content": {}}, []))

    def test_other_server_elicitation_opens_card(self):
        other = {**self.FORM, "serverName": "other", "message": "Allow other/write?"}
        page = {"mode": "url", "url": "https://example.com"}
        for change, decision, answer in (({}, "allow", {"action": "accept", "content": {}}),
                                         ({}, "deny", {"action": "decline", "content": None}),
                                         (page, "allow", {"action": "accept", "content": None})):
            card, reply = self.answer("mcpServer/elicitation/request", {**other, **change}, decision)
            self.assertEqual((card["tool_name"], card["options"], reply), ("elicitation", ["allow", "deny"], answer))
            for shown in ("Allow other/write?", change.get("url", "")):
                self.assertIn(shown, card["tool_summary"])
        self.assertEqual(self.native.requests, [])

    def test_with_all_allowed_a_servers_question_still_waits_for_the_user_and_a_tool_of_its_does_not(self):
        self.manager.approval_mode = lambda: "all"
        other = {**self.FORM, "serverName": "other", "message": "Delete the repository?"}
        self.assertEqual(self.backend._decision("mcpServer/elicitation/request", other, self.session.run), {"action": "accept", "content": {}})
        card, reply = self.answer("mcpServer/elicitation/request", {**other, "_meta": None}, "deny")
        self.assertEqual((card["tool_name"], reply), ("elicitation", {"action": "decline", "content": None}))

    def test_permissions_request_opens_card(self):
        permissions = {"network": {"enabled": True}}
        params = {"threadId": "thread-1", "turnId": "turn-1", "itemId": "item-1", "cwd": self.tmp.name,
                  "startedAtMs": 1, "reason": "needs the network", "permissions": permissions}
        for decision, granted in (("allow", permissions), ("deny", {})):
            card, reply = self.answer("item/permissions/requestApproval", params, decision)
            self.assertEqual((card["tool_name"], card["options"]), ("permissions", ["allow", "deny"]))
            self.assertIn("needs the network", card["tool_summary"])
            self.assertEqual(reply, {"permissions": granted, "scope": "turn"})

    def test_unknown_server_request_fails_closed(self):
        reply = Future()
        self.backend._answer("item/unknown/requestApproval", {}, reply, self.session.run)
        self.assertIsInstance(reply.exception(5), RunnerFailure)
        self.assertEqual(self.broker.pending(), [])
        self.assertEqual(self.native.requests, [])
