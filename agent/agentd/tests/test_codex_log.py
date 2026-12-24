from pathlib import Path
import json
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.check_result import parse  # noqa: E402
from sessions.codex_log import CodexLog, _code_call  # noqa: E402

# Research A6: the only body keys a payload derived from an agent's session log may carry.
A6 = {"hook_event_name", "session_id", "tool_name", "prompt", "tool_input", "tool_response", "tool_output", "result",
      "last_assistant_message", "error_type", "error", "permission_suggestions", "session_title", "transcript_path",
      "agent_id", "turn_id", "prompt_id", "cwd", "notification_type", "agentd_origin", "agentd_started_at"}
SHELL_ARGS = {"cmd": "ls -la", "workdir": "/work", "yield_time_ms": 1000}
PATCH = "*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch\n"


def meta(mode, originator="codex_cli_rs", source="cli"):
    return {"type": "session_meta", "payload": {
        "id": "thr-1", "session_id": "thr-1", "cwd": "/work", "cli_version": "0.173.0", "source": source,
        "originator": originator, "history_mode": mode, "base_instructions": {"text": "secret"}, "git": {"branch": "b"}}}


def turn(mode):
    """One synthetic turn: a prompt, a shell call, a patch, an answer; legacy adds the event_msg mirrors."""
    legacy = mode == "legacy"
    lines = [
        meta(mode),
        {"type": "response_item", "payload": {"type": "message", "role": "developer",
                                              "content": [{"type": "input_text", "text": "dev"}]}},
        {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "u1", "model_context_window": 1}},
        {"type": "turn_context", "payload": {"cwd": "/work", "model": "m"}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": "<environment_context>\n  <cwd>/work</cwd>\n</environment_context>"}]}},
        {"type": "response_item", "payload": {"type": "message", "role": "user",
                                              "content": [{"type": "input_text", "text": "list the files"}]}},
        *([{"type": "event_msg", "payload": {"type": "user_message", "message": "list the files", "images": []}}]
          if legacy else []),
        {"type": "response_item", "payload": {"type": "reasoning", "summary": [], "encrypted_content": "x"}},
        {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command",
                                              "arguments": json.dumps(SHELL_ARGS), "call_id": "c1"}},
        {"type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {}}}},
        {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "c1", "output": "a.txt"}},
        {"type": "response_item", "payload": {"type": "custom_tool_call", "status": "completed", "call_id": "c2",
                                              "name": "apply_patch", "input": PATCH}},
        {"type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "c2", "output": "Done"}},
        *([{"type": "event_msg", "payload": {"type": "patch_apply_end", "call_id": "c2", "success": True}},
           {"type": "event_msg", "payload": {"type": "agent_message", "message": "done"}}] if legacy else
          [{"type": "event_msg", "payload": {"type": "item_completed", "item": {"type": "agent_message"}}}]),
        {"type": "world_state", "payload": {"x": 1}},
        {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "u1", "last_agent_message": "done"}},
    ]
    for i, line in enumerate(lines):
        line["timestamp"] = f"2026-12-03T01:00:{i:02d}.000Z"
        if not legacy:
            line["ordinal"] = i
            line["metadata"] = {"k": "v"}
    return lines


def run(lines, log=None):
    log = log or CodexLog()
    return log, [pair for line in lines for pair in log.feed(line, now=2e9)]


class CodexLogTest(unittest.TestCase):
    def test_the_code_tool_counts_as_the_tool_its_code_calls(self):
        def call(name, code, output):
            return [{"type": "response_item", "payload": {"type": "custom_tool_call", "name": name, "input": code, "call_id": "c"}},
                    {"type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "c", "output": output}}]
        for code, category, command in (
                ('await tools.exec_command({cmd: "pytest -q \\"a b\\"", max_output_tokens: 9})', "command", 'pytest -q "a b"'),
                ("text(await tools.exec_command({workdir:'/w',cmd:`pytest\n-q`}))", "command", "pytest\n-q"),
                ('await eval(load("sh"))(`pytest -q`)', "command", "pytest -q"),
                ('text(load("pytest"))', "command", 'text(load("pytest"))'),
                ("await tools.apply_patch(`*** Begin Patch`)", "write", None),
                ("await tools.web__run({search_query:[{q:'x'}]})", "search", None)):
            with self.subTest(code):
                output = [{"type": "input_text", "text": "Script completed"},
                          {"type": "input_text", "text": "FAILED tests/test_a.py::test_x - assert 0\n1 failed, 2 passed in 0.10s"}]
                _, [(start, _), (end, body)] = run([meta("paginated"), *call("exec", code, output)])
                self.assertEqual([start.tool_category, end.tool_category, end.tool_name], [category, category, start.tool_name])
                check = parse(end.tool_name, body["tool_input"], body)
                if command is None:
                    self.assertIsNone(check)
                else:
                    self.assertEqual((body["tool_input"], check), ({"cmd": command}, ("pytest", True)))

    def test_a_command_whose_quote_never_closes_is_read_at_once(self):
        code = 'await tools.exec_command({cmd: "' + r'\n' * 40
        self.assertEqual(_code_call(code), ("exec_command", {"cmd": code}))

    def test_turn_in_both_history_modes(self):
        for mode in ("legacy", "paginated"):
            with self.subTest(mode=mode):
                log, pairs = run(turn(mode))
                events = [e for e, _ in pairs]
                self.assertEqual([e.kind for e in events], ["prompt_submit", "tool_start", "tool_end", "tool_start",
                                                            "tool_end", "stop"])
                self.assertTrue(all(e.source == "codex" and e.session_id == "thr-1" and e.cwd == "/work"
                                    and e.turn_id == "u1" for e in events))
                bodies = [p for _, p in pairs]
                self.assertEqual(bodies[0]["prompt"], "list the files")
                self.assertEqual(bodies[1]["tool_input"], SHELL_ARGS)
                self.assertEqual(bodies[2]["tool_response"], "a.txt")
                self.assertEqual((bodies[3]["tool_name"], bodies[3]["tool_input"]), ("apply_patch", PATCH))
                self.assertEqual(bodies[5]["last_assistant_message"], "done")
                self.assertEqual(events[0].ts, 1796259605.0)
                self.assertEqual((log.source, log.originator, log.own), ("cli", "codex_cli_rs", False))
                for body in bodies:
                    self.assertLessEqual(set(body), A6)


if __name__ == "__main__":
    unittest.main()
