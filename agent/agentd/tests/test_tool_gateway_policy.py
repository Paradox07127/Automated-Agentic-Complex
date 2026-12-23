from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402


class PolicyTest(unittest.TestCase):
    def test_broker_card_takes_danger_from_policy(self):
        broker = ApprovalBroker(hook_timeout=10, margin=1)
        scope = {"kind": "tool", "detail": "Bash", "updates": []}
        request = broker.open("claude", "A", "Bash", tool_summary="rm -rf build", session_scope=scope)
        card = request.to_dict(broker.clock())
        self.assertEqual((card["dangerous"], card["danger_rule"], card["options"]),
                         (True, "rm_recursive", ["allow", "deny"]))
        self.assertEqual(request.verdict.method, "card")
        self.assertEqual(broker.decide(request.request_id, request.generation, "allow_session"),
                         (False, "scope_unavailable"))
        plain = broker.open("claude", "A", "Bash", tool_summary="echo hi", session_scope=scope)
        self.assertEqual(plain.to_dict(broker.clock())["options"], ["allow", "allow_session", "deny"])
