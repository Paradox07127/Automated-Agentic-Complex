from pathlib import Path
import sys
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from api.hooks import session_scope  # noqa: E402


def broker(window=0.1):
    return ApprovalBroker(hook_timeout=window + 0.2, margin=0.2)


class ApprovalBrokerTest(unittest.TestCase):
    def test_stale_decision_cannot_approve_next_request(self):
        b = broker()
        a = b.open("claude", "A", "Bash")
        self.assertIsNone(b.wait(a.request_id))
        c = b.open("claude", "A", "Bash")
        self.assertNotEqual(a.request_id, c.request_id)
        self.assertNotEqual(a.generation, c.generation)

        self.assertEqual(b.decide(a.request_id, a.generation, "allow"), (False, "expired"))
        self.assertEqual(b.decide(a.request_id, c.generation, "allow"), (False, "generation_mismatch"))
        self.assertEqual(b.decide(c.request_id, a.generation, "allow"), (False, "generation_mismatch"))
        self.assertEqual([p["request_id"] for p in b.pending()], [c.request_id])

        self.assertEqual(b.decide(c.request_id, c.generation, "deny"), (True, None))
        self.assertEqual(b.decide(c.request_id, c.generation, "allow"), (False, "already_decided"))
        self.assertEqual(b.wait(c.request_id), "deny")

    def scope(self, command):
        return {"kind": "rule", "detail": f"Bash({command})", "updates": [
            {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": command}], "behavior": "allow",
             "destination": "session"}]}

    def test_a_dangerous_or_cut_card_allows_only_once(self):
        for summary, command, dangerous, fields in (("git push --force", "git push", True, {}), ("rm -rf x", "rm:*", True, {}),
                                                    ("echo safe…", "echo:*", False, {"summary_truncated": True})):
            with self.subTest(summary=summary):
                b = broker(window=2.0)
                request = b.open("claude", "A", "Bash", tool_summary=summary, session_scope=self.scope(command), **fields)
                [card] = b.pending()
                self.assertEqual((card["dangerous"], card["options"], card["session_scope"]),
                                 (dangerous, ["allow", "deny"], None))
                self.assertEqual(b.decide(request.request_id, request.generation, "allow_session"),
                                 (False, "scope_unavailable"))
                self.assertEqual(b.decide(request.request_id, request.generation, "allow"), (True, None))
                self.assertEqual(b.wait(request.request_id), "allow")

    def test_a_coding_session_asks_every_time_for_what_cannot_be_taken_back(self):
        calls = [("Bash", command, offered) for command, offered in (
            ("npm test", True), ("git status", True), ("git push origin main", False), ("rm notes.md", False), ("gh pr merge 3", False),
            ("npm publish", False), ("curl -X POST https://example.com", False), ("cat .env", False))]
        for tool, text, offered in (*calls, ("PowerShell", "Remove-Item notes.md", False), ("Edit", "/repo/a.py", True),
                                    ("Edit", "/repo/.env", False), ("mcp__github__merge_pull_request", "{}", False),
                                    ("mcp__github__get_issue", "{}", True)):
            with self.subTest(tool=tool, text=text):
                b = broker(window=2.0)
                b.open("claude", "A", tool, tool_summary=text, session_scope=self.scope("x"), targets=[text])
                self.assertEqual("allow_session" in b.pending()[0]["options"], offered)

    def test_multi_edit_with_a_hidden_replacement_allows_only_once(self):
        event = normalize_claude({"session_id": "A", "tool_name": "MultiEdit", "tool_input": {
            "file_path": "/x", "edits": [{"new_string": "ok"}, {"new_string": "b" * 2000}]}}).to_dict()
        fields = {key: event[key] for key in ("content_preview", "content_preview_truncated",
                                              "content_preview_length")}
        b = broker(window=2.0)
        b.open("claude", "A", "MultiEdit", tool_summary=event["tool_summary"], session_scope=self.scope("x"),
               **fields)
        [card] = b.pending()
        self.assertEqual((card["options"], card["session_scope"]), (["allow", "deny"], None))

    def test_broad_suggestions_offer_no_session_scope(self):
        home = Path.home()
        safe = self.scope("git status")["updates"][0]
        broad = [{"type": "addRules", "rules": [rule], "behavior": "allow"} for rule in (
            {"toolName": "Read"}, {"toolName": "", "ruleContent": "/w/a"},
            *({"toolName": tool, "ruleContent": content} for tool, content in (
                ("Read", ""), ("Read", "/"), ("Read", "/**"), ("Read", "//**"), ("Read", "."), ("Read", "~/**"),
                ("Read", "$HOME/*"), ("Read", "${HOME}/**"), ("Read", f"/{home}/**"), ("Read", "  **  "),
                ("Bash", "*"), ("Bash", ":*"), ("Edit", "./**"))))]
        broad += [{"type": "addDirectories", "directories": [directory]} for directory in (
            "/", "/tmp/..", home.anchor, str(home.parent), f"{home}/", "$HOME", "~")]
        for suggestion in broad:
            with self.subTest(suggestion=suggestion):
                event = normalize_claude({"session_id": "A", "permission_suggestions": [safe, suggestion]})
                scope = session_scope(event.suggestions)
                self.assertIsNone(scope)
                b = broker(window=2.0)
                b.open("claude", "A", "Bash", tool_summary="git status", session_scope=scope)
                self.assertEqual(b.pending()[0]["options"], ["allow", "deny"])
        inside = str(home / "code")
        self.assertEqual(session_scope([{"type": "addDirectories", "directories": [inside]}])["detail"], inside)

    def test_session_end_cancels_waiters(self):
        b = broker(window=5.0)
        request = b.open("claude", "A")
        other = b.open("claude", "Z")
        threading.Timer(0.05, b.cancel_session, ("claude", "A")).start()
        start = time.monotonic()
        self.assertIsNone(b.wait(request.request_id))
        self.assertLess(time.monotonic() - start, 2.0)
        self.assertEqual(b.decide(request.request_id, request.generation, "allow"), (False, "cancelled"))
        self.assertEqual([p["request_id"] for p in b.pending()], [other.request_id])
