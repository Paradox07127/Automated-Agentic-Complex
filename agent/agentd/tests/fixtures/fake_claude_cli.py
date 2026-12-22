#!/usr/bin/env python3
"""Scripted stand-in for `claude -p --input-format stream-json --output-format stream-json`; stdout is stream-json only.

It answers control requests; mcp_set_servers starts its agentic_complex server and sends system/init (model
claude-fake-1, the MCP tools, the built-in agents and plugin the real CLI lists) before its reply. Each turn starts with
system/init again, as the real CLI's does, its tools the MCP tools plus FAKE_CLAUDE_EXTRA_TOOLS comma-separated, and the
JSON object FAKE_CLAUDE_INIT_FIELDS over its other fields. FAKE_CLAUDE_SCRIPT picks the turn:
normal  streams "Hello ", calls the first MCP tool as toolu_1, streams "world", then a result with usage and cost;
auth    the CLI's authentication_failed notice and an is_error result;
rate    the CLI's rate_limit notice and an is_error result with api_error_status 429;
permission  asks the --permission-prompt-tool about a Bash call and answers with the behavior it returned;
hook    sends a PostToolUse hook_callback for the first hook initialize registered (or "hook_0") and answers with the
        reply's additionalContext, or "refused" when the reply is an error.
FAKE_CLAUDE_LOG names a JSON-lines file that records argv, cwd and pid, the MCP tool replies and each stdin message.
Without mcp_set_servers it starts no MCP server. The initialize reply lists MODELS and an account whose tokenSource is
FAKE_CLAUDE_TOKEN_SOURCE (unset: none given, as a signed-in CLI answers; "none": signed out).
"""
import json
import os
import queue
import subprocess
import sys
import threading

SCRIPT = os.environ.get("FAKE_CLAUDE_SCRIPT", "normal")
LOG = os.environ.get("FAKE_CLAUDE_LOG")
EXTRA_TOOLS = [name for name in os.environ.get("FAKE_CLAUDE_EXTRA_TOOLS", "").split(",") if name]
INIT_FIELDS = json.loads(os.environ.get("FAKE_CLAUDE_INIT_FIELDS") or "{}")
SESSION = "11111111-2222-3333-4444-555555555555"
write_lock = threading.Lock()
state = {"mcp": None, "tools": [], "costs": 0.0, "hooks": None, "replies": queue.Queue()}
EFFORTS = ["low", "medium", "high", "xhigh", "max"]
MODELS = [{"value": "default", "resolvedModel": "claude-fake-1", "displayName": "Default (recommended)",
           "supportsEffort": True, "supportedEffortLevels": EFFORTS},
          {"value": "opus", "resolvedModel": "claude-fake-2", "displayName": "Opus", "supportsEffort": True,
           "supportedEffortLevels": EFFORTS},
          {"value": "sonnet", "resolvedModel": "claude-fake-1", "displayName": "Sonnet", "supportsEffort": True,
           "supportedEffortLevels": ["low", "medium", "high", "max"]},
          {"value": "claude-fake-1", "resolvedModel": "claude-fake-1", "displayName": "Fake 1", "supportsEffort": None,
           "supportedEffortLevels": None}]


def log(event, **fields):
    if LOG:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps({"event": event, **fields}) + "\n")


def send(message):
    with write_lock:
        sys.stdout.write(json.dumps({**message, "session_id": SESSION}) + "\n")
        sys.stdout.flush()


def stream(event):
    send({"type": "stream_event", "event": event, "parent_tool_use_id": None, "uuid": os.urandom(8).hex()})


def assistant(message_id, content, **extra):
    send({"type": "assistant", "message": {"id": message_id, "type": "message", "role": "assistant",
          "model": extra.pop("model", "claude-fake-1"), "content": content}, "parent_tool_use_id": None, **extra})


def text_message(message_id, text, stop=True):
    stream({"type": "message_start", "message": {"id": message_id, "model": "claude-fake-1", "content": []}})
    stream({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
    stream({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}})
    stream({"type": "content_block_stop", "index": 0})
    assistant(message_id, [{"type": "text", "text": text}])
    if stop:
        stream({"type": "message_delta", "delta": {"stop_reason": "end_turn"}})
        stream({"type": "message_stop"})


class Mcp:
    def __init__(self, server):
        self.proc = subprocess.Popen([server["command"], *server["args"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     env={**os.environ, **server.get("env", {})})
        self.next_id = 0

    def call(self, method, params=None):
        self.next_id += 1
        self.proc.stdin.write((json.dumps({"jsonrpc": "2.0", "id": self.next_id, "method": method,
                                           "params": params or {}}) + "\n").encode())
        self.proc.stdin.flush()
        while True:
            line = self.proc.stdout.readline()
            if not line:
                return None
            message = json.loads(line)
            if message.get("id") == self.next_id:
                return message


def result(**fields):
    state["costs"] += 0.002
    send({"type": "result", "subtype": "success", "is_error": False, "duration_ms": 10, "num_turns": 2,
          "stop_reason": "end_turn", "total_cost_usd": state["costs"],
          "usage": {"input_tokens": 12, "output_tokens": 8, "cache_read_input_tokens": 7,
                    "cache_creation_input_tokens": 3, "service_tier": "standard"},
          "modelUsage": {"claude-fake-1": {"inputTokens": 12, "outputTokens": 8}}, **fields})


def init(extra=(), **fields):
    send({"type": "system", "subtype": "init", "cwd": os.getcwd(), "model": "claude-fake-1", "permissionMode": "dontAsk",
          "tools": ["mcp__agentic_complex__" + t["name"] for t in state["tools"]] + list(extra),
          "mcp_servers": [{"name": "agentic_complex", "status": "connected"}], "apiKeySource": "none",
          "slash_commands": [], "skills": [], "agents": ["general-purpose", "Explore"],
          "plugins": [{"name": "cc-plugin-agents-md", "path": "builtin", "source": "cc-plugin-agents-md@builtin"}], **fields})


def turn(prompt):
    init(EXTRA_TOOLS, **INIT_FIELDS)
    if SCRIPT == "normal":
        text_message("msg_1", "Hello ", stop=False)
        name = state["tools"][0]["name"] if state["tools"] else "missing"
        call = {"type": "tool_use", "id": "toolu_1", "name": "mcp__agentic_complex__" + name, "input": {"path": "notes.txt"}}
        stream({"type": "content_block_start", "index": 1, "content_block": {**call, "input": {}}})
        stream({"type": "content_block_delta", "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": json.dumps(call["input"])}})
        stream({"type": "content_block_stop", "index": 1})
        assistant("msg_1", [call])
        stream({"type": "message_delta", "delta": {"stop_reason": "tool_use"}})
        stream({"type": "message_stop"})
        reply = state["mcp"].call("tools/call", {"name": name, "arguments": call["input"]})
        log("tool_result", reply=reply)
        send({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_1", "content": (reply or {}).get("result", {}).get("content")}]},
            "parent_tool_use_id": None})
        text_message("msg_2", "world")
        result(result="world")
    elif SCRIPT == "auth":
        notice = "Invalid API key · Please run /login"
        assistant("msg_err", [{"type": "text", "text": notice}], model="<synthetic>", error="authentication_failed")
        result(is_error=True, result=notice, stop_reason="stop_sequence")
    elif SCRIPT == "rate":
        notice = "API Error: Request rejected (429) · you have been rate limited"
        assistant("msg_err", [{"type": "text", "text": notice}], model="<synthetic>", error="rate_limit")
        result(is_error=True, result=notice, api_error_status=429)
    elif SCRIPT == "permission":
        argv = state["argv"]
        tool = argv[argv.index("--permission-prompt-tool") + 1].removeprefix("mcp__agentic_complex__")
        reply = state["mcp"].call("tools/call", {"name": tool, "arguments": {
            "tool_name": "Bash", "input": {"command": "ls"}, "tool_use_id": "toolu_p"}})
        log("permission_reply", reply=reply)
        behavior = json.loads(reply["result"]["content"][0]["text"])["behavior"]
        text_message("msg_1", behavior)
        result(result=behavior)
    elif SCRIPT == "hook":
        ids = [i for matcher in (state["hooks"] or {}).get("PostToolUse", []) for i in matcher["hookCallbackIds"]]
        send({"type": "control_request", "request_id": "cli_1", "request": {
            "subtype": "hook_callback", "callback_id": ids[0] if ids else "hook_0", "tool_use_id": "toolu_1",
            "input": {"hook_event_name": "PostToolUse", "tool_name": "Read", "tool_input": {"file_path": "notes.txt"},
                      "tool_response": "fixture", "tool_use_id": "toolu_1"}}})
        reply = state["replies"].get(timeout=10)
        log("hook_reply", reply=reply)
        text = reply["response"]["hookSpecificOutput"]["additionalContext"] if reply["subtype"] == "success" else "refused"
        text_message("msg_1", text)
        result(result=text)


def main():
    argv = state["argv"] = sys.argv[1:]
    log("argv", argv=argv, cwd=os.getcwd(), pid=os.getpid())
    for line in sys.stdin:
        message = json.loads(line)
        log("stdin", message=message)
        if message.get("type") == "control_response":
            state["replies"].put(message["response"])
        elif message.get("type") == "control_request":
            subtype = message["request"].get("subtype")
            if subtype == "initialize":
                state["hooks"] = message["request"].get("hooks")
            account = {"apiProvider": "firstParty", "tokenSource": os.environ.get("FAKE_CLAUDE_TOKEN_SOURCE")}
            response = {"commands": [], "models": MODELS, "account": account, "pid": os.getpid(),
                        "claude_code_version": "2.1.327-fake"} if subtype == "initialize" else {}
            if subtype == "mcp_set_servers":
                state["mcp"] = Mcp(message["request"]["servers"]["agentic_complex"])
                state["mcp"].call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                                 "clientInfo": {"name": "fake-claude", "version": "0.1.0"}})
                state["tools"] = state["mcp"].call("tools/list")["result"]["tools"]
                init()
                response = {"added": ["agentic_complex"], "removed": [], "errors": {}}
            send({"type": "control_response", "response": {"subtype": "success", "request_id": message["request_id"],
                                                           "response": response}})
        elif message.get("type") == "user":
            threading.Thread(target=turn, args=(message["message"]["content"],), daemon=True).start()


if __name__ == "__main__":
    main()
