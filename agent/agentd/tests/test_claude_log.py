from pathlib import Path
import json
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.observation import HOOK_CHARS  # noqa: E402
from sessions.claude_log import MEMORY, ClaudeLog, agent_id_of  # noqa: E402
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
                events = ClaudeLog().events(transcript(version, prompt_id)[1], now=T0_EPOCH + 100)
                self.assertEqual((events[0].ts, events[0].turn_id), (T0_EPOCH + 1, "p-1" if prompt_id else None))

    def test_payload_keys_are_a6_only(self):
        for version, prompt_id in VARIANTS:
            for p in run(transcript(version, prompt_id)):
                self.assertLessEqual(set(p), A6, p["hook_event_name"])
                self.assertNotIn("secret structured", repr(p))
                self.assertNotIn("hidden", repr(p))

    def test_unknown_and_internal_records_yield_nothing(self):
        log = ClaudeLog()
        for r in (record("queue-operation", "2.1.332", operation="enqueue"), record("attachment", "2.1.332"),
                  record("custom-title", "2.1.332", customTitle="t"), record("api-request", "2.1.332"),
                  record("something-new", "9.9.9", message={"content": "x"}),
                  record("system", "2.1.332", subtype="stop_hook_summary"),
                  {"type": "user", "message": {"content": "no session"}}, "not a dict", None):
            self.assertEqual(log.payloads(r), [], r)

    def test_tool_fp_matches_the_hook(self):
        tool_input = {"command": "ls -la", "description": "List files", "timeout": 1000, "nested": {"b": 1, "a": [2]}}
        log = ClaudeLog()
        pre, = log.payloads(record("assistant", "2.1.332", 2, requestId="r", message={
            "id": "m", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "toolu_9", "name": "Bash", "input": tool_input}]}))
        post, = log.payloads(record("user", "2.1.332", 3, message={"content": [
            {"type": "tool_result", "tool_use_id": "toolu_9", "content": "ok"}]}))
        hook = {"session_id": SESSION, "transcript_path": "/x/t.jsonl", "cwd": "/work/demo",
                "permission_mode": "default", "tool_name": "Bash", "tool_input": tool_input, "tool_use_id": "toolu_9"}
        hook_start = normalize_claude({**hook, "hook_event_name": "PreToolUse"})
        hook_end = normalize_claude({**hook, "hook_event_name": "PostToolUse", "tool_response": {"stdout": "ok"}})
        self.assertEqual(normalize_claude(pre).tool_fp, hook_start.tool_fp)
        self.assertEqual(normalize_claude(post).tool_fp, hook_end.tool_fp)
        self.assertIsNotNone(hook_start.tool_fp)

    def test_replayed_assistant_records_dedupe_by_message_and_request(self):
        records = transcript("2.1.332", True)
        log = ClaudeLog()
        first = run(records, log)
        self.assertEqual(run(records[3:9], log), [])  # a sidechain replay of the same messages
        self.assertEqual(len(first), 7)
        other_request = {**records[3], "requestId": "req-9"}
        self.assertEqual([p["hook_event_name"] for p in log.payloads(other_request)], ["PreToolUse"])

    def test_dedupe_memory_is_bounded(self):
        log = ClaudeLog()
        for n in range(MEMORY * 3):
            log.payloads(record("assistant", "2.1.332", 0, requestId=f"r{n}", message={
                "id": f"m{n}", "stop_reason": "tool_use",
                "content": [{"type": "tool_use", "id": f"t{n}", "name": "Bash", "input": {}}]}))
        self.assertLessEqual(len(log._seen), MEMORY)
        self.assertLessEqual(len(log._tools), MEMORY)

    def test_subagent_file_and_sidechain_records_carry_agent_id(self):
        self.assertEqual(agent_id_of(f"/p/slug/{SESSION}/subagents/agent-a1b2.jsonl"), "a1b2")
        self.assertIsNone(agent_id_of(f"/p/slug/{SESSION}.jsonl"))
        end = record("assistant", "2.1.332", 1, isSidechain=True, agentId="a1b2", requestId="r", message={
            "id": "m", "stop_reason": "end_turn", "content": [{"type": "text", "text": "done"}]})
        for log in (ClaudeLog(agent_id="a1b2"), ClaudeLog()):
            stop, = log.payloads(end)
            self.assertEqual((stop["hook_event_name"], stop["agent_id"]), ("SubagentStop", "a1b2"))
            self.assertEqual(normalize_claude(stop).kind, "subagent_stop")

    def test_an_interrupt_marker_is_an_interrupt_not_a_prompt(self):
        for n, content in enumerate(("[Request interrupted by user]",
                                     [{"type": "text", "text": "[Request interrupted by user for tool use]"}])):
            with self.subTest(content=content):
                payloads = ClaudeLog().payloads(record("user", "2.1.332", n, message={"role": "user",
                                                                                      "content": content}))
                self.assertEqual([(p["hook_event_name"], "prompt" in p) for p in payloads], [("Interrupt", False)])
                self.assertEqual(payloads[0]["session_id"], SESSION)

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

    def test_tool_response_is_clipped_like_the_hook_path(self):
        log = ClaudeLog()
        long = "x" * (HOOK_CHARS * 2)
        post, = log.payloads(record("user", "2.1.332", 1, message={"content": [
            {"type": "tool_result", "tool_use_id": "toolu_unknown", "content": long}]}))
        self.assertLess(len(post["tool_response"]), HOOK_CHARS + 100)
        self.assertNotIn("tool_name", post)

    def test_image_blocks_never_reach_a_payload(self):
        image = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "QUJD"}}
        log = ClaudeLog()
        prompt, = log.payloads(record("user", "2.1.332", 1, message={"content": [
            {"type": "text", "text": "look"}, image]}))
        post, = log.payloads(record("user", "2.1.332", 2, message={"content": [
            {"type": "tool_result", "tool_use_id": "t", "content": [image]}]}))
        self.assertEqual(prompt["prompt"], "look")
        self.assertEqual(post["tool_response"], "")


class HeldMemory(unittest.TestCase):
    """Following sessions for days keeps memory bounded: a finished tool call and an idle transcript hold nothing."""

    def test_a_tool_result_releases_its_input(self):
        log = ClaudeLog(None)
        for line in transcript("2.1.0", True):
            log.payloads(line)
        self.assertEqual(dict(log._tools), {})

    def test_mappers_are_kept_for_the_latest_files_only(self):
        from sessions.logs import MAPPERS, SessionLogs
        logs = SessionLogs(lambda *_: None)
        line = json.dumps(transcript("2.1.0", True)[1])
        for n in range(MAPPERS + 40):
            logs._claude_line(f"/nonexistent/sub/agent-{n}.jsonl", line)
        self.assertEqual(len(logs._claude), MAPPERS)
        self.assertIn(f"/nonexistent/sub/agent-{MAPPERS + 39}.jsonl", logs._claude)


if __name__ == "__main__":
    unittest.main()
