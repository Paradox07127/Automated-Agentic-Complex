from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402
from tool_gateway.policy import POLICY  # noqa: E402


class PolicyTest(unittest.TestCase):
    def test_external_hook_policy(self):
        for kind in ('permission_request', 'tool_end', 'stop', 'prompt_submit'):
            with self.subTest(kind=kind):
                verdict = POLICY.hook(kind)
                self.assertEqual(verdict.method, 'card' if kind == 'permission_request' else 'none')
                self.assertFalse(verdict.dangerous)

    def test_broker_card_takes_danger_from_policy(self):
        broker = ApprovalBroker(hook_timeout=10, margin=1)
        scope = {"kind": "tool", "detail": "Bash", "updates": []}
        request = broker.open("claude", "A", "Bash", tool_summary="rm -rf build", session_scope=scope)
        card = request.to_dict(broker.clock())
        self.assertEqual((card["dangerous"], card["danger_rule"], card["options"]),
                         (True, "rm_recursive", ["allow", "deny"]))
        self.assertEqual((request.verdict.method, request.verdict.single_only), ("card", False))
        self.assertEqual(broker.decide(request.request_id, request.generation, "allow_session"),
                         (False, "scope_unavailable"))
        plain = broker.open("claude", "A", "Bash", tool_summary="echo hi", session_scope=scope)
        self.assertEqual(plain.to_dict(broker.clock())["options"], ["allow", "allow_session", "deny"])

    def test_dispatch_card_never_judged(self):
        verdict = POLICY.card("dispatch", "claude", ["rm -rf everything"], window=600.0)
        broker = ApprovalBroker(hook_timeout=10, margin=1)
        request = broker.open("agentd", "d1", "claude", tool_summary="rm -rf everything", kind="dispatch")
        self.assertEqual((verdict.method, verdict.dangerous, verdict.single_only, verdict.window_s),
                         ("card", False, False, 600.0))
        self.assertEqual(request.danger, {"dangerous": False, "rule": None})

    def test_verify_command(self):
        self.assertTrue(POLICY.verify_command("read_only", "git status --short"))
        self.assertFalse(POLICY.verify_command("read_only", "make test"))
        self.assertTrue(POLICY.verify_command("workspace_write", "make test"))
        self.assertTrue(POLICY.verify_command("workspace_write", 'pytest -k "a | b"'))
        self.assertFalse(POLICY.verify_command("workspace_write", "pytest && ruff check"))
        self.assertFalse(POLICY.verify_command("workspace_write", "pytest | cat"))
        self.assertFalse(POLICY.verify_command("workspace_write", "pytest > out.txt"))
        self.assertFalse(POLICY.verify_command("workspace_write", "FOO=1 pytest"))
        self.assertFalse(POLICY.verify_command("workspace_write", "rm -rf build"))
        self.assertFalse(POLICY.verify_command("workspace_write", ""))
        self.assertTrue(POLICY.verify_command("workspace_write", "checker issue#123"))
        self.assertTrue(POLICY.verify_command("workspace_write", 'checker ""'))


if __name__ == "__main__":
    unittest.main()
