"""The native confirmation agentd asks of a decision sent from a surface other than the main window (api/confirm_gate.py)."""
import http.client
import json
from types import SimpleNamespace
import unittest

import support
from api.confirm_gate import confirm  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402


class ConfirmGateRouteTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI,
                                   broker=ApprovalBroker(hook_timeout=30, margin=1), events_token="events-token")
        self.thread = support.serve_in_thread(self.server)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def post(self, path, body, **headers):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request("POST", path, body=json.dumps(body).encode(), headers={
            "Content-Type": "application/json", "Authorization": f"Bearer {support.UI}", **headers})
        response = conn.getresponse()
        data = json.loads(response.read() or b"null")
        conn.close()
        return response.status, data

    def test_a_dangerous_allow_from_the_stack_waits_for_the_native_confirmation(self):
        card = self.server.broker.open("codex", "A", "fileChange", tool_summary="update .ssh/config",
                                       targets=[".ssh/config"], cwd="/Users/me")
        path, allow = f"/approvals/{card.request_id}/decision", {"decision": "allow", "generation": card.generation}
        self.assertEqual(self.post(path, allow, **{"X-Surface": "stack"}),
                         (428, {"error": "confirm_required", "confirm": {"kind": "dangerous", "summary": "update .ssh/config"}}))
        self.assertEqual(card.status, "pending")
        self.assertEqual(self.post(path, allow, **{"X-Surface": "stack", "X-Native-Confirmed": "1"}), (200, {"ok": True}))

    def test_the_main_window_and_a_deny_go_through_at_once(self):
        main = self.server.broker.open("codex", "A", "fileChange", tool_summary="update .ssh/config",
                                       targets=[".ssh/config"], cwd="/Users/me")
        self.assertEqual(self.post(f"/approvals/{main.request_id}/decision",
                                   {"decision": "allow", "generation": main.generation}, **{"X-Surface": "main"}),
                         (200, {"ok": True}))
        denied = self.server.broker.open("codex", "B", "fileChange", tool_summary="update .ssh/config",
                                         targets=[".ssh/config"], cwd="/Users/me")
        self.assertEqual(self.post(f"/approvals/{denied.request_id}/decision",
                                   {"decision": "deny", "generation": denied.generation}, **{"X-Surface": "stack"}),
                         (200, {"ok": True}))

    def test_a_dispatch_let_write_its_workspace_asks_whichever_mode_says_so(self):
        card = self.server.broker.open("agentd", "d1", "claude", tool_summary="写周报", kind="dispatch",
                                       dispatch={"prompt": "写周报", "mode": "read_only"})
        path = f"/approvals/{card.request_id}/decision"
        self.assertEqual(self.post(path, {"decision": "allow", "generation": card.generation, "mode": "workspace_write"},
                                   **{"X-Surface": "stack"}),
                         (428, {"error": "confirm_required", "confirm": {"kind": "workspace_write", "summary": "写周报"}}))
        self.assertEqual(self.post(path, {"decision": "allow", "generation": card.generation, "mode": "read_only"},
                                   **{"X-Surface": "stack"}), (200, {"ok": True}))

    def test_an_unknown_approval_is_left_to_the_route(self):
        status, body = self.post("/approvals/abcd/decision", {"decision": "allow", "generation": 1}, **{"X-Surface": "stack"})
        self.assertEqual((status, body["error"]), (404, "unknown_request"))


class ConfirmGateAnswerTest(unittest.TestCase):
    """An exact-call approval card's answer: only a refusal of a dangerous call needs no gesture."""

    def server(self, row):
        return SimpleNamespace(broker=ApprovalBroker(hook_timeout=30, margin=1),
                               character_agent=SimpleNamespace(interactions=SimpleNamespace(get=lambda ident: row)))

    def row(self, **data):
        return {"kind": "approval", "state": "pending",
                "data": {"dangerous": True, "questions": [{"id": "decision", "question": "是否允许这一次操作？"}], **data}}

    def test_answers(self):
        path = f"/agent/interactions/{'a' * 32}/answer"
        self.assertEqual(confirm(self.server(self.row()), path, {"answers": {"decision": ["允许"]}}),
                         {"kind": "dangerous", "summary": "是否允许这一次操作？"})
        self.assertEqual(confirm(self.server(self.row(preview={"title": "删除"})), path, {"answers": {"decision": ["Allow"]}}),
                         {"kind": "dangerous", "summary": '{\n  "title": "删除"\n}'})
        for answer in (["拒绝"], ["deny"], ["Deny"]):
            with self.subTest(answer=answer):
                self.assertIsNone(confirm(self.server(self.row()), path, {"answers": {"decision": answer}}))
        self.assertIsNone(confirm(self.server(self.row(dangerous=False)), path, {"answers": {"decision": ["允许"]}}))
        self.assertIsNone(confirm(self.server({**self.row(), "state": "answered"}), path, {"answers": {"decision": ["允许"]}}))
        self.assertIsNone(confirm(self.server(self.row()), f"/agent/interactions/{'a' * 32}/dismiss", {"expected_version": 1}))


if __name__ == "__main__":
    unittest.main()
