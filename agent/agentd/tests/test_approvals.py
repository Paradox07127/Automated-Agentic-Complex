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
    def test_pending_survives_history_eviction(self):
        b = ApprovalBroker(history=2)
        pending = b.open("claude", "first")
        finished = b.open("claude", "second")
        b.decide(finished.request_id, finished.generation, "allow")
        b.wait(finished.request_id)
        b.open("claude", "third")
        self.assertEqual(b.decide(pending.request_id, pending.generation, "deny"), (True, None))

    def test_timeout_returns_no_decision(self):
        b = broker()
        request = b.open("claude", "A", "Bash")
        start = time.monotonic()
        self.assertIsNone(b.wait(request.request_id))
        self.assertGreaterEqual(time.monotonic() - start, 0.09)
        self.assertEqual(b.pending(), [])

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
        self.assertEqual(b.wait(c.request_id), "deny")

    def test_decision_is_one_shot(self):
        b = broker(window=2.0)
        request = b.open("codex", "B", "apply_patch")
        results = []
        waiter = threading.Thread(target=lambda: results.append(b.wait(request.request_id)))
        waiter.start()
        self.assertEqual(b.decide(request.request_id, request.generation, "allow"), (True, None))
        self.assertEqual(b.decide(request.request_id, request.generation, "deny"), (False, "already_decided"))
        waiter.join(2)
        self.assertEqual(results, ["allow"])
        self.assertEqual(b.decide(request.request_id, request.generation, "allow"), (False, "already_decided"))

    def test_mismatched_or_malformed_decisions_rejected(self):
        b = broker(window=2.0)
        request = b.open("claude", "A")
        self.assertEqual(b.decide(request.request_id, request.generation + 1, "allow"),
                         (False, "generation_mismatch"))
        self.assertEqual(b.decide(request.request_id, str(request.generation), "allow"),
                         (False, "generation_mismatch"))
        self.assertEqual(b.decide(request.request_id, True, "allow"), (False, "generation_mismatch"))
        self.assertEqual(b.decide(request.request_id, request.generation, "yes"), (False, "invalid_decision"))
        self.assertEqual(b.decide("ffff", request.generation, "allow"), (False, "unknown_request"))
        self.assertEqual(len(b.pending()), 1)

    def scope(self, command):
        return {"kind": "rule", "detail": f"Bash({command})", "updates": [
            {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": command}], "behavior": "allow",
             "destination": "session"}]}

    def test_dangerous_card_is_marked_and_allows_only_once(self):
        for summary, command in (("git push --force", "git push"), ("rm -rf x", "rm:*")):
            with self.subTest(summary=summary):
                b = broker(window=2.0)
                risky = b.open("claude", "A", "Bash", tool_summary=summary, session_scope=self.scope(command))
                [card] = b.pending()
                self.assertEqual((card["dangerous"], card["options"], card["session_scope"]),
                                 (True, ["allow", "deny"], None))
                self.assertEqual(b.decide(risky.request_id, risky.generation, "allow_session"),
                                 (False, "scope_unavailable"))
                self.assertEqual(b.decide(risky.request_id, risky.generation, "allow"), (True, None))
                self.assertEqual(b.wait(risky.request_id), "allow")

    def test_truncated_cards_allow_only_once(self):
        for field in ("summary_truncated", "content_preview_truncated"):
            with self.subTest(field=field):
                b = broker(window=2.0)
                request = b.open("claude", "A", "Bash", tool_summary="echo safe…",
                                 session_scope=self.scope("echo:*"), **{field: True})
                [card] = b.pending()
                self.assertEqual((card["options"], card["session_scope"]), (["allow", "deny"], None))
                self.assertEqual(b.decide(request.request_id, request.generation, "allow_session"),
                                 (False, "scope_unavailable"))
                self.assertEqual(b.decide(request.request_id, request.generation, "allow"), (True, None))

    def test_multi_edit_with_a_hidden_replacement_allows_only_once(self):
        event = normalize_claude({"session_id": "A", "tool_name": "MultiEdit", "tool_input": {
            "file_path": "/x", "edits": [{"new_string": "ok"}, {"new_string": "b" * 2000}]}}).to_dict()
        fields = {key: event[key] for key in ("content_preview", "content_preview_truncated",
                                              "content_preview_length", "content_preview_sha256")}
        b = broker(window=2.0)
        b.open("claude", "A", "MultiEdit", tool_summary=event["tool_summary"], session_scope=self.scope("x"),
               **fields)
        [card] = b.pending()
        self.assertEqual((card["options"], card["session_scope"]), (["allow", "deny"], None))

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_broad_suggestions_offer_no_session_scope(self):
        safe = self.scope("git status")["updates"][0]
        broad = [{"type": "addRules", "rules": [{"toolName": "Read"}], "behavior": "allow"}]
        broad += [{"type": "addRules", "rules": [{"toolName": "Read", "ruleContent": content}],
                   "behavior": "allow"} for content in ("/", "/*", "/**", "~", "~/**", "$HOME", "$HOME/**", "")]
        contents = ("*", "**", ":*", ".", "./**", "//", "//**", "//*", "~/*", "$HOME/*",
                    "${HOME}", "${HOME}/**", "${HOME}/*", f"/{Path.home()}", f"/{Path.home()}/**")
        broad += [{"type": "addRules", "rules": [{"toolName": tool, "ruleContent": content}], "behavior": "allow"}
                  for tool, value in [("Read", content) for content in contents]
                  + [("Bash", "*"), ("Bash", "**"), ("Bash", ":*"), ("Edit", "./**")]
                  for content in (value, f"  {value}  ")]
        broad += [{"type": "addRules", "rules": [{"toolName": "", "ruleContent": "/w/a"}], "behavior": "allow"}]
        broad += [{"type": "addDirectories", "directories": [directory]}
                  for directory in ("/", "/tmp/..", str(Path.home()), str(Path.home()) + "/", "$HOME", "~")]
        for suggestion in broad:
            with self.subTest(suggestion=suggestion):
                event = normalize_claude({"session_id": "A", "permission_suggestions": [safe, suggestion]})
                scope = session_scope(event.suggestions)
                self.assertIsNone(scope)
                b = broker(window=2.0)
                b.open("claude", "A", "Bash", tool_summary="git status", session_scope=scope)
                self.assertEqual(b.pending()[0]["options"], ["allow", "deny"])

    def test_roots_and_ancestors_of_home_offer_no_session_scope(self):
        home = Path.home()
        for directory in (home.anchor, str(home.parent), str(home.parent) + "/"):
            with self.subTest(directory=directory):
                self.assertIsNone(session_scope([{"type": "addDirectories", "directories": [directory]}]))
        inside = str(home / "code")
        self.assertEqual(session_scope([{"type": "addDirectories", "directories": [inside]}])["detail"], inside)

    def test_card_without_a_scope_cannot_allow_for_the_session(self):
        b = broker(window=2.0)
        request = b.open("claude", "A", "Bash", tool_summary="git status")
        [card] = b.pending()
        self.assertEqual((card["options"], card["session_scope"]), (["allow", "deny"], None))
        self.assertEqual(b.decide(request.request_id, request.generation, "allow_session"),
                         (False, "scope_unavailable"))
        self.assertEqual(request.status, "pending")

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

    def test_retire_leaves_ambiguous_matches_alone(self):
        b = broker(window=5.0)
        first = b.open("claude", "A", "Bash", tool_fp="f1")
        second = b.open("claude", "A", "Bash", tool_fp="f1")
        self.assertEqual(b.retire("claude", "A", None, "Bash", "f1"), [])
        self.assertEqual((first.status, second.status), ("pending", "pending"))
        self.assertEqual(len(b.pending()), 2)

    def test_cancel_agent_only_cancels_that_agent(self):
        b = broker(window=5.0)
        main = b.open("claude", "A", "Bash")
        x = b.open("claude", "A", "Bash", agent_id="x")
        y = b.open("claude", "A", "Bash", agent_id="y")
        other = b.open("claude", "Z", "Bash")
        self.assertEqual(b.cancel_agent("claude", "A", "x"), [x.request_id])
        self.assertEqual(b.cancel_agent("claude", "A", None), [main.request_id])
        self.assertEqual([p["request_id"] for p in b.pending()], [y.request_id, other.request_id])
        self.assertEqual(b.cancel_session("claude", "Z"), [other.request_id])

    def test_abandoned_waiter_returns_without_decision(self):
        b = broker(window=5.0)
        request = b.open("claude", "A", "Bash")
        gone = threading.Event()
        threading.Timer(0.05, gone.set).start()
        start = time.monotonic()
        self.assertIsNone(b.wait(request.request_id, abandoned=gone.is_set))
        self.assertLess(time.monotonic() - start, 0.5)
        self.assertEqual(request.status, "abandoned")
        self.assertEqual(b.pending(), [])


if __name__ == "__main__":
    unittest.main()
