"""One Codex rollout file's lines (~/.codex/sessions/.../rollout-*.jsonl) as the hook payloads Codex would have sent,
normalized by normalize_codex."""
import datetime
import json

from character_agent.harness.codex_runner import CLIENT_INFO
from character_agent.services.observation import clip
from sessions.events import normalize_codex

# The clientInfo names this app's own app-server clients initialize with; Codex records them as the originator.
OWN_ORIGINATORS = ("agentd",  # sessions/own.py CodexProcess
                   CLIENT_INFO["name"])  # character_agent/harness/codex_runner.py

# Codex adds these user-role messages itself; they are not what the user typed.
_CONTEXT_PREFIXES = ("<environment_context>", "<user_instructions>", "# AGENTS.md instructions",
                     "<user_shell_command>", "<turn_aborted>")


def thread_name(record):
    """(thread id, name) of a session_index.jsonl line, the name /rename gave the thread; None otherwise."""
    if isinstance(record, dict) and all(isinstance(record.get(k), str) and record[k] for k in ("id", "thread_name")):
        return record["id"], record["thread_name"]
    return None


def _started_at(timestamp):
    try:
        return datetime.datetime.fromisoformat(timestamp).timestamp()
    except (TypeError, ValueError):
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
    """The state of one rollout file: its session from session_meta, the running turn and the open tool calls."""

    def __init__(self):
        self.session_id = None
        self.cwd = None
        self.source = None
        self.originator = None
        self.turn_id = None
        self.awaiting_prompt = False  # task_started seen, its user message not yet
        self.calls = {}  # call_id -> (tool_name, tool_input)

    @property
    def own(self):
        """True when this app's own Codex client wrote the file."""
        return self.originator in OWN_ORIGINATORS

    def feed(self, line, now=None):
        """One parsed line as [(AgentEvent, hook payload)]; [] before session_meta and for every other record."""
        payloads = self._payloads(line) if isinstance(line, dict) else []
        return [(normalize_codex(p, now), p) for p in payloads]

    def _payloads(self, line):
        kind, payload = line.get("type"), line.get("payload")
        if not isinstance(payload, dict):
            return []
        if kind == "session_meta":
            self.session_id = payload.get("id") or payload.get("session_id")
            self.cwd, self.source, self.originator = payload.get("cwd"), payload.get("source"), payload.get("originator")
            return []
        if self.session_id is None:
            return []
        base = {"session_id": self.session_id, "cwd": self.cwd, "agentd_started_at": _started_at(line.get("timestamp"))}
        item = payload.get("type")
        if kind == "event_msg" and item == "task_started":
            self.turn_id = payload.get("turn_id")
            self.awaiting_prompt = True
            return []
        if kind == "response_item" and item == "message" and payload.get("role") == "user":
            prompt = _prompt(payload.get("content")) if self.awaiting_prompt else None
            if prompt is None:  # a prompt of only an image has no text: the turn starts without one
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
            self.calls[payload.get("call_id")] = (payload.get("name"), tool_input)
            return self._start(base) + [{**base, "hook_event_name": "PreToolUse", "turn_id": self.turn_id,
                                         "tool_name": payload.get("name"), "tool_input": tool_input}]
        if kind == "response_item" and item in ("function_call_output", "custom_tool_call_output"):
            call = self.calls.pop(payload.get("call_id"), None)
            if call is None:
                return []
            return [{**base, "hook_event_name": "PostToolUse", "turn_id": self.turn_id, "tool_name": call[0],
                     "tool_input": call[1], "tool_response": clip(payload.get("output"))}]
        if kind == "event_msg" and item == "task_complete":
            return self._start(base) + [{**base, "hook_event_name": "Stop", "turn_id": payload.get("turn_id"),
                                         "last_assistant_message": payload.get("last_agent_message")}]
        if kind == "event_msg" and item == "turn_aborted":
            return self._start(base) + [{**base, "hook_event_name": "Interrupt",
                                         "turn_id": payload.get("turn_id") or self.turn_id}]
        if kind == "compacted":
            return [{**base, "hook_event_name": "PostCompact", "turn_id": self.turn_id}]
        return []

    def _start(self, base):
        """The turn's prompt_submit without its prompt when the turn moves on before a user message shows."""
        if not self.awaiting_prompt:
            return []
        self.awaiting_prompt = False
        return [{**base, "hook_event_name": "UserPromptSubmit", "turn_id": self.turn_id}]
