import json
import re

from character_agent.harness.codex_client import CLIENT_INFO
from infra.numbers import finite_number
from sessions.coding_log import clip
from sessions.claude_log import epoch
from sessions.events import _text, normalize_codex

OWN_ORIGINATORS = ("agentd", CLIENT_INFO["name"])

# Codex adds these user-role messages itself; they are not what the user typed.
_CONTEXT_PREFIXES = ("<environment_context>", "<user_instructions>", "# AGENTS.md instructions",
                     "<user_shell_command>", "<turn_aborted>")


_LITERAL = r"""(["'`])((?:\\.|(?!\1)[^\\])*)\1"""
_EXEC_CMD = re.compile(r"\btools\.exec_command\(\s*\{[^{}]*?\bcmd\s*:\s*" + _LITERAL, re.S)
_TEMPLATE = re.compile(r"(`)((?:\\.|[^`\\])*)`", re.S)
_CODE_TOOLS = {"apply_patch": "apply_patch", "web__run": "web_search"}


def _code_call(code):
    """(tool name, tool input) of an `exec` call, whose input is JavaScript that calls the tools."""
    called = set(re.findall(r"\btools\.(\w+)", code))
    if len(called) == 1 and called <= _CODE_TOOLS.keys():
        return _CODE_TOOLS[called.pop()], code
    literal = _EXEC_CMD.search(code) or _TEMPLATE.search(code)
    command = code if literal is None else re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t"}.get(m[1], m[1]), literal[2],
                                                  flags=re.S)
    return "exec_command", {"cmd": command}


def _output(output):
    if not isinstance(output, list):
        return output
    return "\n".join(part["text"] for part in output if isinstance(part, dict) and isinstance(part.get("text"), str))


def thread_name(record):
    if isinstance(record, dict) and all(isinstance(record.get(k), str) and record[k] for k in ("id", "thread_name")):
        return record["id"], record["thread_name"]
    return None


def _prompt(content):
    texts = [c.get("text") for c in content if isinstance(c, dict) and c.get("type") == "input_text"] \
        if isinstance(content, list) else []
    texts = [t for t in texts if isinstance(t, str)]
    if not texts or texts[0].startswith(_CONTEXT_PREFIXES):
        return None
    return "\n".join(texts)


def _image(content):
    return isinstance(content, list) and any(isinstance(c, dict) and c.get("type") == "input_image" for c in content)


class CodexLog:

    def __init__(self):
        self.session_id = None
        self.agent_id = None
        self.cwd = None
        self.began = 0  # whole epoch seconds, as a turn's started_at
        self.copied = False
        self.originator = None
        self.turn_id = None
        self.awaiting_prompt = False
        self.calls = {}

    @property
    def own(self):
        return self.originator in OWN_ORIGINATORS

    def feed(self, line, now=None):
        payloads = self._payloads(line) if isinstance(line, dict) else []
        return [(normalize_codex(p, now), p) for p in payloads]

    def _payloads(self, line):
        kind, payload = line.get("type"), line.get("payload")
        if not isinstance(payload, dict):
            return []
        if kind == "session_meta":
            if self.session_id is not None:  # a fork's log goes on with a copy of its parent's, from the first line
                self.copied = True
                return []
            source = payload.get("source")
            if isinstance(source, dict) and "subagent" in source:
                self.session_id, self.agent_id = payload.get("session_id"), payload.get("id")
            else:
                self.session_id = payload.get("id") or payload.get("session_id")
            self.cwd, self.originator = payload.get("cwd"), payload.get("originator")
            self.began = int(epoch(payload.get("timestamp")) or 0)
            return []
        if self.session_id is None:
            return []
        item = payload.get("type")
        if self.copied:
            # The lines carry the time of the copy; only a turn's own start tells whose it is.
            started = payload.get("started_at")
            if kind != "event_msg" or item != "task_started" or not finite_number(started) or started < self.began:
                return []
            self.copied = False
        if kind == "turn_context":
            self.cwd = _text(payload, "cwd") or self.cwd
            return []
        if kind == "event_msg" and item == "task_started":
            self.turn_id = payload.get("turn_id")
            self.awaiting_prompt = True
            return []
        base = {"session_id": self.session_id, "cwd": self.cwd, "agentd_started_at": epoch(line.get("timestamp"))}
        if self.agent_id is not None:
            base["agent_id"] = self.agent_id
        if kind == "response_item" and item == "message" and payload.get("role") == "user":
            prompt = _prompt(payload.get("content")) if self.awaiting_prompt else None
            if prompt is None:
                return self._start(base) if self.awaiting_prompt and _image(payload.get("content")) else []
            self.awaiting_prompt = False
            return [{**base, "hook_event_name": "UserPromptSubmit", "turn_id": self.turn_id, "prompt": prompt}]
        if kind == "response_item" and item in ("function_call", "custom_tool_call"):
            tool_input = payload.get("input") if item == "custom_tool_call" else payload.get("arguments")
            if item == "function_call":
                try:
                    tool_input = json.loads(tool_input)
                except (TypeError, ValueError):
                    pass
            tool_name = payload.get("name")
            if tool_name == "exec" and isinstance(tool_input, str):
                tool_name, tool_input = _code_call(tool_input)
            self.calls[payload.get("call_id")] = (tool_name, tool_input)
            return self._start(base) + [{**base, "hook_event_name": "PreToolUse", "turn_id": self.turn_id,
                                         "tool_name": tool_name, "tool_input": tool_input}]
        if kind == "response_item" and item in ("function_call_output", "custom_tool_call_output"):
            call = self.calls.pop(payload.get("call_id"), None)
            if call is None:
                return []
            return [{**base, "hook_event_name": "PostToolUse", "turn_id": self.turn_id, "tool_name": call[0],
                     "tool_input": call[1], "tool_response": clip(_output(payload.get("output")))}]
        if kind == "event_msg" and item == "task_complete":
            return self._start(base) + [{**base, "hook_event_name": "SubagentStop" if self.agent_id else "Stop",
                                         "turn_id": payload.get("turn_id"),
                                         "last_assistant_message": payload.get("last_agent_message")}]
        if kind == "event_msg" and item == "turn_aborted":
            return self._start(base) + [{**base, "hook_event_name": "SubagentStop" if self.agent_id else "Interrupt",
                                         "turn_id": payload.get("turn_id") or self.turn_id}]
        if kind == "compacted":
            return [{**base, "hook_event_name": "PostCompact", "turn_id": self.turn_id}]
        return []

    def _start(self, base):
        if not self.awaiting_prompt:
            return []
        self.awaiting_prompt = False
        return [{**base, "hook_event_name": "UserPromptSubmit", "turn_id": self.turn_id}]
