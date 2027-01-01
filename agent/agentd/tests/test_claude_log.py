from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.claude_log import ClaudeLog, named  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402

SESSION = "11111111-2222-3333-4444-555555555555"
T0_EPOCH = 1767323045.0  # 2026-01-02T03:04:05Z, the first fixture record's time


def record(kind, n, **extra):
    base = {"type": kind, "sessionId": SESSION, "cwd": "/work/demo", "version": "2.1.332",
            "uuid": f"u{n}", "parentUuid": f"u{n - 1}" if n else None, "isSidechain": False,
            "timestamp": f"2026-01-02T03:04:{5 + n:02d}.000Z", "userType": "external"}
    return {**base, **extra}


def transcript():
    """One synthetic turn: a prompt, a Bash call and its result, a failing Read, then the closing text."""
    pid = {"promptId": "p-1"}
    bash = {"command": "make test", "description": "Run the tests", "timeout": 60000}
    return [
        record("file-history-snapshot", 0, snapshot={"trackedFileBackups": {}}),
        record("user", 1, message={"role": "user", "content": "please run the tests"}, **pid),
        record("assistant", 2, requestId="req-1", message={
            "id": "msg-1", "role": "assistant", "stop_reason": None,
            "content": [{"type": "thinking", "thinking": "plan", "signature": "sig"}]}),
        record("assistant", 3, requestId="req-1", message={
            "id": "msg-1", "role": "assistant", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": bash}]}),
        record("user", 4, toolUseResult={"stdout": "secret structured", "stderr": ""}, message={
            "role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1",
                                         "content": "3 passed", "is_error": False}]}, **pid),
        record("assistant", 5, requestId="req-2", message={
            "id": "msg-2", "role": "assistant", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "toolu_2", "name": "Read",
                         "input": {"file_path": "/work/demo/missing.txt"}}]}),
        record("user", 6, toolUseResult="Error: no such file", message={
            "role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_2", "is_error": True,
                                         "content": [{"type": "text", "text": "File does not exist."}]}]}, **pid),
        record("attachment", 7, attachment={"type": "hook_additional_context", "content": ["x"]}),
        record("assistant", 8, requestId="req-3", message={
            "id": "msg-3", "role": "assistant", "stop_reason": "end_turn",
            "content": [{"type": "thinking", "thinking": "hidden", "signature": "sig"},
                        {"type": "text", "text": "Tests pass."}]}),
        record("system", 9, subtype="compact_boundary", compactMetadata={"trigger": "auto"}),
        record("user", 10, isCompactSummary=True, isMeta=False,
               message={"role": "user", "content": "This session is being continued..."}),
        record("user", 11, isMeta=True, message={"role": "user", "content": "<local-command-caveat>"}),
    ]


class ClaudeLogTest(unittest.TestCase):
    def test_turn_maps_to_hook_events(self):
        log = ClaudeLog()
        payloads = [p for r in transcript() for p in log.payloads(r)]
        self.assertEqual([p["hook_event_name"] for p in payloads],
                         ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PreToolUse",
                          "PostToolUseFailure", "Stop", "PostCompact"])
        prompt, pre, post, _, failure, stop, _ = payloads
        self.assertEqual(prompt["prompt"], "please run the tests")
        self.assertEqual(prompt["prompt_id"], "p-1")
        self.assertEqual(pre["tool_input"]["command"], "make test")
        self.assertEqual((post["tool_name"], post["tool_response"]), ("Bash", "3 passed"))
        self.assertEqual((failure["tool_name"], failure["tool_response"]), ("Read", "File does not exist."))
        self.assertEqual(stop["last_assistant_message"], "Tests pass.")
        for p in payloads:
            self.assertEqual((p["session_id"], p["cwd"]), (SESSION, "/work/demo"))
            self.assertNotIn("agent_id", p)
        self.assertEqual(prompt["agentd_started_at"], T0_EPOCH + 1)
        kinds = [normalize_claude(p, now=T0_EPOCH + 100).kind for p in payloads]
        self.assertEqual(kinds, ["prompt_submit", "tool_start", "tool_end", "tool_start", "tool_failure",
                                 "stop", "compact_end"])

    def test_a_record_of_an_unknown_shape_is_no_name(self):
        self.assertIsNone(named({"type": {"a": 1}, "sessionId": SESSION}))

    def test_image_blocks_never_reach_a_payload(self):
        image = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "QUJD"}}
        log = ClaudeLog()
        prompt, = log.payloads(record("user", 1, message={"content": [
            {"type": "text", "text": "look"}, image]}))
        post, = log.payloads(record("user", 2, message={"content": [
            {"type": "tool_result", "tool_use_id": "t", "content": [image]}]}))
        self.assertEqual(prompt["prompt"], "look")
        self.assertEqual(post["tool_response"], "")
