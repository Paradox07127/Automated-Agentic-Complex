"""Claude Code transcript lines as the hook payloads Claude Code would have sent for them.

The transcript format has no public spec: only the record and block types below are read, every other type
(attachments, thinking, toolUseResult, the internal records) is dropped, and a payload carries only A6 fields."""
from collections import OrderedDict
from datetime import datetime
from pathlib import PurePath

from character_agent.services.observation import clip
from sessions.events import normalize_claude
from sessions.titles import INTERRUPTED

# Per file: tool_use ids and emitted payload keys remembered for tool results and deduplication.
MEMORY = 256


def agent_id_of(path):
    """The sub-agent id of a `subagents/agent-<id>.jsonl` transcript; None for a session's own file."""
    path = PurePath(path)
    if path.parent.name == "subagents" and path.name.startswith("agent-") and path.suffix == ".jsonl":
        return path.name[len("agent-"):-len(".jsonl")] or None
    return None


def _text(value):
    return value if isinstance(value, str) and value else None


def custom_title(record):
    """(session id, name) of a custom-title record, the name /rename gave the session; None for any other record."""
    if isinstance(record, dict) and record.get("type") == "custom-title" \
            and _text(record.get("sessionId")) and _text(record.get("customTitle")):
        return record["sessionId"], record["customTitle"]
    return None


def _epoch(stamp):
    try:
        return datetime.fromisoformat(stamp).timestamp()
    except (TypeError, ValueError):
        return None


def _texts(blocks):
    return "\n".join(b["text"] for b in blocks if b.get("type") == "text" and isinstance(b.get("text"), str))


class ClaudeLog:
    """One transcript file. agent_id: the file's sub-agent (agent_id_of), else None."""

    def __init__(self, agent_id=None):
        self.agent_id = agent_id
        self._tools = OrderedDict()  # tool_use id -> (name, input)
        self._seen = OrderedDict()

    def events(self, record, now=None):
        return [normalize_claude(p, now) for p in self.payloads(record)]

    def payloads(self, record):
        """Zero or more hook-shaped payloads for one parsed transcript line."""
        if not isinstance(record, dict) or _text(record.get("sessionId")) is None:
            return []
        kind = record.get("type")
        message = record.get("message")
        base = {"session_id": record["sessionId"]}
        if _text(record.get("cwd")):
            base["cwd"] = record["cwd"]
        agent_id = self.agent_id or (_text(record.get("agentId")) if record.get("isSidechain") is True else None)
        if agent_id:
            base["agent_id"] = agent_id
        started = _epoch(record.get("timestamp"))
        if started is not None:
            base["agentd_started_at"] = started
        if kind == "system":
            return [{"hook_event_name": "PostCompact", **base}] if record.get("subtype") == "compact_boundary" else []
        if not isinstance(message, dict):
            return []
        if kind == "user":
            return self._user(record, message.get("content"), base)
        if kind == "assistant":
            return self._assistant(record, message, base)
        return []

    def _user(self, record, content, base):
        blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
        results = [b for b in blocks if b.get("type") == "tool_result" and _text(b.get("tool_use_id"))]
        if results:
            out = []
            for block in results:
                if not self._first(("result", block["tool_use_id"])):
                    continue
                name, tool_input = self._tools.get(block["tool_use_id"], (None, None))
                body = block.get("content")
                response = body if isinstance(body, str) else _texts(x for x in body if isinstance(x, dict)) \
                    if isinstance(body, list) else None
                payload = {"hook_event_name": "PostToolUseFailure" if block.get("is_error") is True else "PostToolUse",
                           **base}
                if name is not None:
                    payload.update(tool_name=name, tool_input=tool_input)
                if response is not None:
                    payload["tool_response"] = clip(response)
                out.append(payload)
            return out
        if record.get("isMeta") is True or record.get("isCompactSummary") is True:
            return []
        prompt = content if isinstance(content, str) else _texts(blocks)
        if not prompt:
            return []
        if INTERRUPTED.fullmatch(prompt.strip()):
            return [{"hook_event_name": "Interrupt", **base}]
        payload = {"hook_event_name": "UserPromptSubmit", **base, "prompt": prompt}
        if _text(record.get("promptId")):
            payload["prompt_id"] = record["promptId"]
        return [payload]

    def _assistant(self, record, message, base):
        blocks = [b for b in message.get("content") or [] if isinstance(b, dict)] \
            if isinstance(message.get("content"), list) else []
        turn = (message.get("id"), record.get("requestId"))
        out = []
        for block in blocks:
            if block.get("type") != "tool_use" or _text(block.get("id")) is None or _text(block.get("name")) is None:
                continue
            self._remember(self._tools, block["id"], (block["name"], block.get("input")))
            if self._first((*turn, block["id"])):
                out.append({"hook_event_name": "PreToolUse", **base,
                            "tool_name": block["name"], "tool_input": block.get("input")})
        # Claude Code writes a failed API call as an assistant record of its own; no end_turn follows it.
        if record.get("isApiErrorMessage") is True and self._first((*turn, "api_error")):
            out.append({"hook_event_name": "StopFailure", **base})
        if message.get("stop_reason") == "end_turn" and self._first((*turn, "end_turn")):
            # Claude Code sends SubagentStop, not Stop, when a sub-agent's turn ends.
            payload = {"hook_event_name": "SubagentStop" if "agent_id" in base else "Stop", **base}
            text = _texts(blocks)
            if text:
                payload["last_assistant_message"] = text
            out.append(payload)
        return out

    def _first(self, key):
        """True the first time key is seen within the memory."""
        if key in self._seen:
            return False
        self._remember(self._seen, key, None)
        return True

    @staticmethod
    def _remember(memory, key, value):
        memory[key] = value
        memory.move_to_end(key)
        if len(memory) > MEMORY:
            memory.popitem(last=False)
