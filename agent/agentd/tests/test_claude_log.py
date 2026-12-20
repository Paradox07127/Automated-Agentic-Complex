from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.claude_log import ClaudeLog  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402

# Hook payload keys a log-derived payload may carry: the A6 fields plus the event name, session and tool name.
A6 = {"hook_event_name", "session_id", "tool_name", "prompt", "tool_input", "tool_response", "tool_output", "result",
      "last_assistant_message", "error_type", "error", "permission_suggestions", "session_title", "transcript_path",
      "agent_id", "turn_id", "prompt_id", "cwd", "notification_type", "agentd_origin", "agentd_started_at"}

SESSION = "11111111-2222-3333-4444-555555555555"
T0_EPOCH = 1767323045.0  # 2026-01-02T03:04:05Z, the first fixture record's time


def record(kind, version, n=0, **extra):
    base = {"type": kind, "sessionId": SESSION, "cwd": "/work/demo", "version": version,
            "uuid": f"u{n}", "parentUuid": f"u{n - 1}" if n else None, "isSidechain": False,
            "timestamp": f"2026-01-02T03:04:{5 + n:02d}.000Z", "userType": "external"}
    return {**base, **extra}


def transcript(version, prompt_id):
    """One synthetic turn: a prompt, a Bash call and its result, a failing Read, then the closing text."""
    pid = {"promptId": "p-1"} if prompt_id else {}
    bash = {"command": "make test", "description": "Run the tests", "timeout": 60000}
    return [
        record("file-history-snapshot", version, 0, snapshot={"trackedFileBackups": {}}),
        record("user", version, 1, message={"role": "user", "content": "please run the tests"}, **pid),
        record("assistant", version, 2, requestId="req-1", message={
            "id": "msg-1", "role": "assistant", "stop_reason": None,
            "content": [{"type": "thinking", "thinking": "plan", "signature": "sig"}]}),
        record("assistant", version, 3, requestId="req-1", message={
            "id": "msg-1", "role": "assistant", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": bash}]}),
        record("user", version, 4, toolUseResult={"stdout": "secret structured", "stderr": ""}, message={
            "role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1",
                                         "content": "3 passed", "is_error": False}]}, **pid),
        record("assistant", version, 5, requestId="req-2", message={
            "id": "msg-2", "role": "assistant", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "toolu_2", "name": "Read",
                         "input": {"file_path": "/work/demo/missing.txt"}}]}),
        record("user", version, 6, toolUseResult="Error: no such file", message={
            "role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_2", "is_error": True,
                                         "content": [{"type": "text", "text": "File does not exist."}]}]}, **pid),
        record("attachment", version, 7, attachment={"type": "hook_additional_context", "content": ["x"]}),
        record("assistant", version, 8, requestId="req-3", message={
            "id": "msg-3", "role": "assistant", "stop_reason": "end_turn",
            "content": [{"type": "thinking", "thinking": "hidden", "signature": "sig"},
                        {"type": "text", "text": "Tests pass."}]}),
        record("system", version, 9, subtype="compact_boundary", compactMetadata={"trigger": "auto"}),
        record("user", version, 10, isCompactSummary=True, isMeta=False,
               message={"role": "user", "content": "This session is being continued..."}),
        record("user", version, 11, isMeta=True, message={"role": "user", "content": "<local-command-caveat>"}),
    ]


VARIANTS = (("2.1.332", True), ("1.0.80", False))


def run(records, log=None):
    log = log or ClaudeLog()
    return [p for r in records for p in log.payloads(r)]


class ClaudeLogTest(unittest.TestCase):
    def test_turn_maps_to_hook_events_in_both_versions(self):
        for version, prompt_id in VARIANTS:
            with self.subTest(version=version):
                payloads = run(transcript(version, prompt_id))
                self.assertEqual([p["hook_event_name"] for p in payloads],
                                 ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PreToolUse",
                                  "PostToolUseFailure", "Stop", "PostCompact"])
                prompt, pre, post, _, failure, stop, _ = payloads
                self.assertEqual(prompt["prompt"], "please run the tests")
                self.assertEqual(prompt.get("prompt_id"), "p-1" if prompt_id else None)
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

    def test_replayed_assistant_records_dedupe_by_message_and_request(self):
        records = transcript("2.1.332", True)
        log = ClaudeLog()
        first = run(records, log)
        self.assertEqual(run(records[3:9], log), [])  # a sidechain replay of the same messages
        self.assertEqual(len(first), 7)
        other_request = {**records[3], "requestId": "req-9"}
        self.assertEqual([p["hook_event_name"] for p in log.payloads(other_request)], ["PreToolUse"])

    def test_an_api_error_record_is_a_failed_stop(self):
        error = record("assistant", "2.1.332", 3, isApiErrorMessage=True, message={
            "id": "m-e", "model": "<synthetic>", "role": "assistant", "stop_reason": "stop_sequence",
            "content": [{"type": "text", "text": "API Error: 529 overloaded"}]})
        log = ClaudeLog()
        payloads = log.payloads(error)
        self.assertEqual([p["hook_event_name"] for p in payloads], ["StopFailure"])
        self.assertEqual(normalize_claude(payloads[0]).kind, "stop_failure")
        self.assertLessEqual(set(payloads[0]), A6)
        self.assertEqual(log.payloads(error), [])

    def test_image_blocks_never_reach_a_payload(self):
        image = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "QUJD"}}
        log = ClaudeLog()
        prompt, = log.payloads(record("user", "2.1.332", 1, message={"content": [
            {"type": "text", "text": "look"}, image]}))
        post, = log.payloads(record("user", "2.1.332", 2, message={"content": [
            {"type": "tool_result", "tool_use_id": "t", "content": [image]}]}))
        self.assertEqual(prompt["prompt"], "look")
        self.assertEqual(post["tool_response"], "")


if __name__ == "__main__":
    unittest.main()
