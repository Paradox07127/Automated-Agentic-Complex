from dataclasses import asdict, dataclass
import hashlib
import json
import re
from pathlib import PurePath, PureWindowsPath
import shlex
import time
from urllib.parse import urlsplit

from infra.numbers import finite_number
from infra.platform import CODEX_SHELL_POSIX


TOOL_CATEGORIES = {
    "read": {"read", "notebookread", "read_file", "view_image", "imageview", "ls"},
    "write": {"write", "edit", "multiedit", "notebookedit", "apply_patch", "write_file", "filechange", "delete", "move"},
    "command": {"bash", "bashoutput", "killshell", "killbash", "powershell", "shell", "local_shell",
                "exec_command", "write_stdin", "unified_exec", "execute"},
    "search": {"grep", "glob", "websearch", "webfetch", "toolsearch", "web_search",
               "grep_files", "list_dir", "file_search", "search", "fetch"},
}

_CODEX_KINDS = {
    "UserPromptSubmit": "prompt_submit", "PreToolUse": "tool_start",
    "PostToolUse": "tool_end", "Stop": "stop", "SubagentStop": "subagent_stop",
    "PostCompact": "compact_end", "Interrupt": "interrupt",
}

_CLAUDE_KINDS = {
    **_CODEX_KINDS, "SessionEnd": "session_end", "PostToolUseFailure": "tool_failure",
    "PermissionRequest": "permission_request", "StopFailure": "stop_failure", "Notification": "notification",
}

_INPUT_NOTIFICATIONS = ("idle_prompt", "elicitation", "agent_needs_input")

TEXT_MAX = 2000
JSON_MAX = 200
DETAIL_MAX = 4000  # characters of a call that the card of a coding session holds; one cut short says so
TARGET_MAX = 40
_FILE_TOOLS = {"edit", "write", "multiedit", "notebookedit", "read"}
_CONTENT_FIELDS = {"Write": "content", "Edit": "new_string", "NotebookEdit": "new_source"}


@dataclass
class AgentEvent:
    source: str
    session_id: str
    agent_id: str | None
    cwd: str | None
    kind: str
    tool_name: str | None
    tool_category: str | None
    ts: float
    request_id: str | None = None
    turn_id: str | None = None
    tool_fp: str | None = None
    digest: str | None = None
    tool_target: str | None = None
    origin: dict | None = None
    content_preview: str | None = None
    content_preview_truncated: bool = False
    content_preview_length: int = 0

    @property
    def key(self):
        return (self.source, self.session_id)

    def to_dict(self):
        return asdict(self)


def tool_category(name):
    if not name:
        return None
    if name.startswith("mcp__"):
        return "mcp"
    lowered = name.lower()
    for category, names in TOOL_CATEGORIES.items():
        if lowered in names:
            return category
    return "other"


def _clip(text, limit):
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _file_path(tool_input):
    return _text(tool_input, "file_path") or _text(tool_input, "notebook_path")


def approval_targets(tool_name, tool_input):
    target = command_text(tool_input, tool_name)
    if target is None and isinstance(tool_input, dict) and tool_name and tool_name.lower() in _FILE_TOOLS:
        target = _file_path(tool_input)
    return [target] if target is not None else None


def command_text(tool_input, tool_name=None, mask=str):
    """The whole command, an argv list joined as the shell would read it. A file tool has none: its path is what it acts
    on, whatever other fields its input carries. mask hides what is secret in the list and in each argument, as a quote of the
    shell's inside a secret would end it."""
    if tool_name and tool_name.lower() in _FILE_TOOLS:
        return None
    value = _command_field(tool_input) if isinstance(tool_input, dict) else None
    if not isinstance(value, list):
        return value
    return shlex.join(_masked_argument(text, mask) for text in json.loads(mask(json.dumps(value, ensure_ascii=False))))


def _masked_argument(text, mask):
    """What follows the = of a secret name is secret to the end of the argument: in a line a space or a quote would end it."""
    name = re.match(r"(?:[\w./:-]+=){1,2}(?=.)", text, re.S)
    if name and not (hidden := mask(name[0] + "x")).endswith("x"):
        return hidden
    return mask(text)


def _command_field(tool_input):
    value = tool_input.get("command", tool_input.get("cmd"))
    if isinstance(value, str) and value:
        return value
    if isinstance(value, list) and value and all(isinstance(v, str) for v in value):
        return value
    return None


def command_output(response):
    streams = [response[k] for k in ("stdout", "stderr") if isinstance(response.get(k), str)]
    return "\n".join(streams) if streams else None


def tool_summary(tool_input, tool_name=None):
    return _clip(*_summary(tool_input, tool_name))


def _summary(tool_input, tool_name):
    if isinstance(tool_input, dict):
        value = command_text(tool_input, tool_name) or _file_path(tool_input)
        if value:
            return value, TEXT_MAX
    return json.dumps(tool_input, ensure_ascii=False), JSON_MAX


def call_text(tool_input, tool_name=None):
    """The whole command, the file it acts on, or its arguments; of an outside tool all of these, as a command says only part of the call."""
    if tool_name and tool_name.startswith("mcp__"):
        return json.dumps(tool_input, ensure_ascii=False)
    return _summary(tool_input, tool_name)[0]


def card_text(text, mask):
    """The fields of a card that tell a call. Masked before the cut: no rule knows a key by the part that a cut leaves."""
    text = mask(text)
    return {"tool_summary": text[:DETAIL_MAX], "summary_truncated": len(text) > DETAIL_MAX, "summary_length": len(text)}


def _program(command, posix):
    try:
        # PowerShell and cmd keep a backslash, which a POSIX shell reads as an escape
        words = shlex.split(command, posix=posix)
    except ValueError:
        words = command.split()
    for word in words:
        if not re.match(r"[A-Za-z_][A-Za-z0-9_]*=|&$", word):  # & is PowerShell's call operator
            return (PurePath(word) if posix else PureWindowsPath(word.strip("\"'"))).name or None
    return None


def tool_target(tool_name, tool_input):
    """Short enough for a card line; never a whole command, path, pattern or file body."""
    if not tool_name or not isinstance(tool_input, dict):
        return None
    if tool_name.startswith("mcp__"):
        server, _, tool = tool_name[5:].partition("__")
        if server.startswith("ccd_") or server == "agentic_complex":
            return None
        return _clip(f"{server} · {tool}" if tool else server, TARGET_MAX) or None
    lowered = tool_name.lower()
    description = _text(tool_input, "description")
    if lowered in TOOL_CATEGORIES["command"]:
        if description:
            return _clip(description, TARGET_MAX)
        command = _command_field(tool_input)
        # An argv list runs its first item as is; a string goes through a shell, Claude Code's Bash a POSIX one.
        posix = lowered == "bash" or CODEX_SHELL_POSIX
        program = (PurePath(command[0]).name if isinstance(command, list)
                   else _program(command, posix=posix) if command else None)
        return _clip(program, TARGET_MAX) if program else None
    if lowered in _FILE_TOOLS:
        path = _file_path(tool_input)
        return (_clip(PurePath(path).name, TARGET_MAX) or None) if path else None
    if lowered == "webfetch":
        url = _text(tool_input, "url")
        try:
            host = urlsplit(url).hostname if url else None
        except ValueError:
            return None
        return _clip(host, TARGET_MAX) if host else None
    if lowered in ("task", "agent"):
        return _clip(description, TARGET_MAX) if description else None
    return None


COMPUTER_USE_TOOLS = "mcp__computer-use__"


def computer_use_app(tool_name, tool_input):
    if not tool_name or not tool_name.startswith(COMPUTER_USE_TOOLS) or not isinstance(tool_input, dict):
        return None
    app = _text(tool_input, "app")
    return app.strip() or None if app else None


def _text(payload, field):
    value = payload.get(field)
    return value if isinstance(value, str) and value else None


def _blocks(content):
    return [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []


def fingerprint(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    # JSON escapes can decode to lone surrogates, which strict UTF-8 refuses.
    return hashlib.sha256(raw.encode("utf-8", "surrogatepass")).hexdigest()[:16]



def _build(source, payload, kind, now):
    if not isinstance(payload, dict):
        raise ValueError("payload_not_object")
    session_id = _text(payload, "session_id")
    if session_id is None:
        raise ValueError("missing_session_id")
    agent_id = _text(payload, "agent_id")
    tool_name = _text(payload, "tool_name")
    tool_input = payload.get("tool_input")
    content, suffix = None, ""
    if isinstance(tool_input, dict):
        content = tool_input.get(_CONTENT_FIELDS.get(tool_name))
        edits = tool_input.get("edits") if tool_name == "MultiEdit" else None
        if isinstance(edits, list) and edits and all(
                isinstance(e, dict) and isinstance(e.get("new_string"), str) for e in edits):
            content = "\n---\n".join(e["new_string"] for e in edits)
            suffix = f"\n({len(edits)} edits)"
    content = content if isinstance(content, str) else None
    preview = content[:400] + suffix if content is not None else None
    if content is not None:
        content += suffix
    # Async hooks can arrive out of order: the forwarder's start time orders them, unless it is after the arrival.
    arrived, started = time.time() if now is None else now, payload.get("agentd_started_at")
    return AgentEvent(
        source=source, session_id=session_id, agent_id=agent_id,
        cwd=_text(payload, "cwd"), kind=kind, tool_name=tool_name,
        tool_category=tool_category(tool_name),
        ts=min(started, arrived) if finite_number(started) else arrived,
        turn_id=_text(payload, "turn_id") or _text(payload, "prompt_id"),
        tool_fp=fingerprint(payload["tool_input"]) if "tool_input" in payload else None,
        digest=fingerprint(payload),
        tool_target=tool_target(tool_name, tool_input),
        content_preview=preview,
        content_preview_truncated=content is not None and len(content) > len(preview),
        content_preview_length=len(content) if content is not None else 0,
        origin=_origin(payload.get("agentd_origin")))


ORIGIN_KINDS = ("terminal", "desktop", "unknown")
ORIGIN_TEXT_MAX = 256


def _origin(raw):
    if not isinstance(raw, dict):
        return None
    text = lambda k: raw[k] if isinstance(raw.get(k), str) and 0 < len(raw[k]) <= ORIGIN_TEXT_MAX else None
    pid = raw.get("pid")
    return {"kind": raw.get("kind") if raw.get("kind") in ORIGIN_KINDS else "unknown",
            "term_program": text("term_program"),
            "pid": pid if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0 else None,
            "entrypoint": text("entrypoint"), "bundle_id": text("bundle_id")}


def normalize_claude(payload, now=None):
    name = payload.get("hook_event_name") if isinstance(payload, dict) else None
    kind = _CLAUDE_KINDS.get(name, "other")
    if kind == "notification":
        ntype = payload.get("notification_type") or ""
        if ntype.startswith(_INPUT_NOTIFICATIONS):
            kind = "awaiting_input"
    if kind == "tool_start" and payload.get("tool_name") == "AskUserQuestion":
        kind = "awaiting_input"
    return _build("claude", payload, kind, now)


def normalize_codex(payload, now=None):
    name = payload.get("hook_event_name") if isinstance(payload, dict) else None
    return _build("codex", payload, _CODEX_KINDS.get(name, "other"), now)
