from pathlib import Path
import json
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.check_result import parse  # noqa: E402
from sessions.codex_log import CodexLog, _code_call  # noqa: E402
from sessions.registry import Registry  # noqa: E402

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
    def test_resumed_work_uses_the_folder_of_the_turn(self):
        log, _ = run(turn("legacy"))
        resumed = turn("legacy")[2:]
        resumed[1]["payload"]["cwd"] = "/work/payroll"
        resumed.insert(2, {"type": "turn_context", "payload": {"cwd": ""}})
        _, pairs = run(resumed, log)
        self.assertEqual({(event.cwd, body["cwd"]) for event, body in pairs}, {("/work/payroll", "/work/payroll")})

    def test_a_fork_skips_copied_turns_without_start_times(self):
        fork = meta("paginated")
        fork["payload"].update(id="fork", cwd="/fork", timestamp="2026-12-03T01:00:20.000Z")
        start = {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "new", "started_at": 1796259620}}
        _, pairs = run([fork, *turn("legacy"), start, turn("paginated")[5]])
        self.assertEqual([(event.turn_id, event.kind, event.cwd) for event, _ in pairs], [("new", "prompt_submit", "/fork")])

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
                    self.assertEqual(body["tool_input"], {"cmd": command})
                    self.assertEqual(check, None if code == 'text(load("pytest"))' else ("pytest", True))

    def test_a_command_whose_quote_never_closes_is_read_at_once(self):
        code = 'await tools.exec_command({cmd: "' + r'\n' * 40
        self.assertEqual(_code_call(code), ("exec_command", {"cmd": code}))

    def test_a_sub_agent_is_part_of_its_parent_session_and_the_history_it_copied_is_not_its_work(self):
        def at(second, kind, **payload):
            return {"type": kind, "timestamp": f"2026-12-03T01:00:{second:02d}.500Z", "payload": payload}

        def start(second, turn_id):
            return at(second, "event_msg", type="task_started", turn_id=turn_id, started_at=1796259600 + second)

        def user(second, text):
            return at(second, "response_item", type="message", role="user", content=[{"type": "input_text", "text": text}])

        def call(second, command):
            return [at(second, "response_item", type="function_call", name="exec_command", call_id=command,
                       arguments=json.dumps({"cmd": command})),
                    at(second, "response_item", type="function_call_output", call_id=command, output="ok")]

        parent = [at(0, "session_meta", id="thr-1", session_id="thr-1", cwd="/work", source="cli", originator="codex_cli_rs",
                     timestamp="2026-12-03T01:00:00.400Z"),
                  start(1, "u1"), user(1, "fix the parser"), *call(2, "pytest")]
        spawned = {"subagent": {"thread_spawn": {"parent_thread_id": "thr-1", "depth": 1}}}
        # The copy is written as the sub-agent starts; a turn's own start time stays the parent's.
        copied = [{**line, "timestamp": "2026-12-03T01:00:10.600Z"} for line in parent]
        first = at(10, "session_meta", id="thr-2", session_id="thr-1", parent_thread_id="thr-1", cwd="/work", source=spawned,
                   originator="codex_cli_rs", timestamp="2026-12-03T01:00:10.400Z")
        work = [start(10, "u2"), at(11, "response_item", type="agent_message", content=[]), *call(12, "rg parse")]
        end = [at(13, "event_msg", type="task_complete", turn_id="u2", last_agent_message="found it")]
        order = [start(10, "u2"), user(11, "read the grammar"), *call(12, "rg parse")]
        kinds = ["prompt_submit", "tool_start", "tool_end", "subagent_stop"]
        for name, lines, expected in (("forked", [first, *copied, *work, *end], kinds), ("fresh", [first, *order, *end], kinds),
                                      ("joined late", [first, *work[2:], *end], kinds[1:]),
                                      ("aborted", [first, *work, at(13, "event_msg", type="turn_aborted", turn_id="u2")], kinds)):
            with self.subTest(name):
                reg = Registry()
                for event, _ in run(parent)[1]:
                    reg.ingest(event)
                pairs = run(lines)[1]
                self.assertEqual([(e.kind, e.session_id, e.agent_id) for e, _ in pairs], [(kind, "thr-1", "thr-2") for kind in expected])
                self.assertEqual({p["tool_input"]["cmd"] for _, p in pairs if "tool_input" in p}, {"rg parse"})
                for event, _ in pairs[:-1]:
                    reg.ingest(event)
                self.assertEqual([len(s.subagents) for s in reg.sessions.values()], [1])
                reg.ingest(pairs[-1][0])
                self.assertEqual([(s.state, s.subagents) for s in reg.sessions.values()], [("thinking", {})])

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
                self.assertEqual((log.originator, log.own), ("codex_cli_rs", False))
                for body in bodies:
                    self.assertLessEqual(set(body), A6)
