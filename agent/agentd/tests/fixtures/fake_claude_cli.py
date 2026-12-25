#!/usr/bin/env python3
"""Scripted stand-in for `claude -p --input-format stream-json --output-format stream-json`; stdout is stream-json only.

It answers control requests; mcp_set_servers lists the tools of the app's own server and sends system/init (model
claude-fake-1, those tools, the built-in agents and plugin the real CLI lists) before its reply. Each turn starts with
system/init again, as the real CLI's does, and its first message and its result name the user's message it answers. FAKE_CLAUDE_SCRIPT
picks the turn:
told  says what the lines of <FAKE_CLAUDE_LOG>.say hold, where "$1" stands for the uuid of the user's first message, and waits for it;
normal  streams "Hello ", calls the first MCP tool as toolu_1, streams "world", then a result with usage and cost;
own_tools  runs its own Bash, then a Read that fails, and answers;
writes  writes a file, fails to edit another, edits a notebook, and has a subagent write one;
permission  asks about a Bash call and answers with the behavior it was given;
plan, plan-unwritten  leaves plan mode, with a plan or without one, and answers with the behavior it was given;
page, question, form  an MCP server asks the user to open a page, for a yes, or to fill in a field during a call; it answers with
the reply, and logs what it was told meanwhile;
agent-form  an agent beside the first turn has a server ask for a field while no call of the turn itself runs; each later turn says
its message again;
refused  its own check refuses `touch a` three times in one turn; a turn whose words name the call runs it;
unchecked  its own check does not run: auto mode refuses the same Bash call until the app sets another mode, which asks about it;
structured  says a word, then hands the answer for its --json-schema to its own StructuredOutput tool;
works  never ends its turn;
shell  runs its own Bash, one more command and an agent beside its turns, and never ends its first turn: a message sent meanwhile
waits for a turn of its own, unless an interrupt drops it; each later turn says its message again. An interrupt ends the agent; one that
was stopped before it gets a turn of the CLI's own;
shell-old  the same in an older CLI, which knows no such interrupt;
pictures  logs the message it was given, and answers;
offline  ten retries of a request that got no answer, then answers; busy  ten of a 529, then answers.
FAKE_CLAUDE_LOG names a JSON-lines file that records the app's replies.
"""
import json
import os
import re
import sys
import threading
import time

SCRIPT = os.environ.get("FAKE_CLAUDE_SCRIPT", "normal")
LOG = os.environ.get("FAKE_CLAUDE_LOG")
SESSION = "11111111-2222-3333-4444-555555555555"
write_lock = threading.Lock()
given = []  # the uuids of the user's messages
unnamed = []  # that of the turn's own, until a message of the turn has named it
state = {"queued": None, "stopped": False, "agent_stopped": False, "tools": [], "costs": 0.0, "mode": sys.argv[sys.argv.index("--permission-mode") + 1]}
asked = {}


def log(event, **fields):
    if LOG:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps({"event": event, **fields}) + "\n")


def names(ident):
    return {"user_message_uuid": ident, "user_message_uuids": [ident]}


def send(message):
    if unnamed and message["type"] in ("stream_event", "assistant"):
        message = {**message, **names(unnamed.pop())}
    with write_lock:
        sys.stdout.write(json.dumps({**message, "session_id": SESSION}) + "\n")
        sys.stdout.flush()


def stream(event):
    send({"type": "stream_event", "event": event, "parent_tool_use_id": None, "uuid": os.urandom(8).hex()})


def assistant(message_id, content):
    send({"type": "assistant", "message": {"id": message_id, "type": "message", "role": "assistant",
          "model": "claude-fake-1", "content": content}, "parent_tool_use_id": None})


def text_message(message_id, text, stop=True):
    stream({"type": "message_start", "message": {"id": message_id, "model": "claude-fake-1", "content": []}})
    stream({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
    stream({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}})
    stream({"type": "content_block_stop", "index": 0})
    assistant(message_id, [{"type": "text", "text": text}])
    if stop:
        stream({"type": "message_delta", "delta": {"stop_reason": "end_turn"}})
        stream({"type": "message_stop"})


def ask(request):
    """The app's answer to a control request of the CLI's own."""
    ident, slot = os.urandom(8).hex(), [threading.Event(), None]
    asked[ident] = slot
    send({"type": "control_request", "request_id": ident, "request": request})
    slot[0].wait()
    return slot[1]


def mcp(method, params=None, **meta):
    message = {"jsonrpc": "2.0", "id": len(asked), "method": method, "params": {**(params or {}), **meta}}
    return ask({"subtype": "mcp_message", "server_name": "agentic_complex", "message": message})["response"]["mcp_response"]


def set_server(request_id):
    mcp("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "fake-claude", "version": "0.1.0"}})
    state["tools"] = mcp("tools/list")["result"]["tools"]
    log("tools", always={t["name"]: t.get("_meta", {}).get("anthropic/alwaysLoad", False) for t in state["tools"]})
    init()
    answer(request_id, {"added": ["agentic_complex"], "removed": [], "errors": {}})


def answer(request_id, response):
    send({"type": "control_response", "response": {"subtype": "success", "request_id": request_id, "response": response}})


def result(**fields):
    state["costs"] += 0.002
    send({"type": "result", **(names(state["said"]) if state.get("said") else {}), "subtype": "success", "is_error": False, "duration_ms": 10, "num_turns": 2,
          "stop_reason": "end_turn", "total_cost_usd": state["costs"],
          "usage": {"input_tokens": 12, "output_tokens": 8, "cache_read_input_tokens": 7,
                    "cache_creation_input_tokens": 3, "service_tier": "standard"},
          "modelUsage": {"claude-fake-1": {"inputTokens": 12, "outputTokens": 8}}, **fields})


def init():
    send({"type": "system", "subtype": "init", "cwd": os.getcwd(), "model": "claude-fake-1", "permissionMode": state["mode"],
          "tools": ["mcp__agentic_complex__" + t["name"] for t in state["tools"]] + ["StructuredOutput"] * ("--json-schema" in sys.argv),
          "mcp_servers": [{"name": "agentic_complex", "status": "connected"}], "apiKeySource": "none",
          "capabilities": [] if SCRIPT == "shell-old" else ["interrupt_cancel_queued_v1", "msg_lifecycle_v1"], "slash_commands": [], "skills": [], "agents": ["general-purpose", "Explore"],
          "plugins": [{"name": "cc-plugin-agents-md", "path": "builtin", "source": "cc-plugin-agents-md@builtin"}]})


def tell():
    """The turns of the script "told"."""
    at = 0
    while True:
        time.sleep(0.01)
        try:
            with open(LOG + ".say", encoding="utf-8") as lines:
                lines = lines.read().splitlines()
        except FileNotFoundError:
            continue
        for line in lines[at:]:
            while len(given) < max(map(int, re.findall(r'"\$(\d)"', line)), default=0):
                time.sleep(0.01)
            send(json.loads(re.sub(r"\$(\d)", lambda place: given[int(place[1]) - 1], line)))
        at = len(lines)


def turn(said, ident=None):
    init()
    if SCRIPT != "shell-old":  # which names no message
        state["said"] = ident
        unnamed[:] = [ident]
        stream({"type": "message_start", "message": {"id": "msg_0", "model": "claude-fake-1", "content": []}})
    if SCRIPT == "normal":
        text_message("msg_1", "Hello ", stop=False)
        name = state["tools"][0]["name"]
        call = {"type": "tool_use", "id": "toolu_1", "name": "mcp__agentic_complex__" + name, "input": {"path": "notes.txt"}}
        stream({"type": "content_block_start", "index": 1, "content_block": {**call, "input": {}}})
        stream({"type": "content_block_delta", "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": json.dumps(call["input"])}})
        stream({"type": "content_block_stop", "index": 1})
        assistant("msg_1", [call])
        stream({"type": "message_delta", "delta": {"stop_reason": "tool_use"}})
        stream({"type": "message_stop"})
        reply = mcp("tools/call", {"name": name, "arguments": call["input"]}, _meta={"claudecode/toolUseId": call["id"]})
        send({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_1", "content": reply["result"]["content"]}]},
            "parent_tool_use_id": None})
        text_message("msg_2", "world")
        result(result="world")
    elif SCRIPT == "own_tools":
        for ident, name, args, failed in (("toolu_1", "Bash", {"command": "sleep 300"}, False),
                                          ("toolu_2", "Read", {"file_path": "/missing"}, True)):
            assistant("msg_1", [{"type": "tool_use", "id": ident, "name": name, "input": args}])
            send({"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": ident, "content": "output", "is_error": failed}]},
                "parent_tool_use_id": None})
        text_message("msg_2", "Done")
        result(result="Done")
    elif SCRIPT == "writes":
        for ident, name, args, failed, parent in (
                ("toolu_1", "Write", {"file_path": "list.md", "content": "x"}, False, None),
                ("toolu_2", "Edit", {"file_path": "missing.md", "old_string": "x", "new_string": "y"}, True, None),
                ("toolu_3", "NotebookEdit", {"notebook_path": "a.ipynb", "new_source": "x"}, False, None),
                ("toolu_4", "Write", {"file_path": "sub.md", "content": "x"}, False, "toolu_agent")):
            send({"type": "assistant", "message": {"id": "msg_" + ident, "role": "assistant", "model": "claude-fake",
                  "content": [{"type": "tool_use", "id": ident, "name": name, "input": args}]}, "parent_tool_use_id": parent})
            send({"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": ident, "content": "output", "is_error": failed}]}, "parent_tool_use_id": parent})
        text_message("msg_2", "Done")
        result(result="Done")
    elif SCRIPT == "pictures":
        log("turn", said=said)
        text_message("msg_1", "Seen")
        result(result="Seen")
    elif SCRIPT == "refused":
        log("turn", said=said)
        named = "touch a" in said
        text_message("msg_" + os.urandom(4).hex(), "done" if named else "refused")
        result(result="done" if named else "refused", permission_denials=[] if named else [
            {"tool_name": "Bash", "tool_use_id": f"toolu_{i}", "tool_input": {"command": "touch a"}} for i in range(3)])
    elif SCRIPT == "unchecked" and state["mode"] == "auto":
        text_message("msg_1", "refused ")
        result(is_error=True, result="refused", permission_denials=[
            {"tool_name": "Bash", "tool_use_id": "toolu_1", "tool_input": {"command": "ls"}, "auto_mode_unchecked": "no_check_in_session"}])
    elif SCRIPT.startswith("plan"):
        assert "ExitPlanMode" not in sys.argv[sys.argv.index("--disallowedTools") + 1].split(",")
        reply = ask({"subtype": "can_use_tool", "tool_name": "ExitPlanMode", "tool_use_id": "toolu_p",
                     "input": {"plan": "1. Write it", "planFilePath": "/plan.md"} if SCRIPT == "plan" else {}})
        text_message("msg_p", reply["response"]["behavior"])
        result(result=reply["response"]["behavior"])
    elif SCRIPT in ("page", "question", "form"):
        state["queued"] = []
        assistant("msg_1", [{"type": "tool_use", "id": "toolu_1", "name": "mcp__notes__pick", "input": {}}])
        reply = ask({"subtype": "elicitation", "mcp_server_name": "notes", "message": "Which one?", **(
            {"mode": "url", "url": "https://example.com/x", "elicitation_id": "e"} if SCRIPT == "page" else
            {"mode": "form", "requested_schema": {"type": "object", "properties": {"name": {"type": "string"}} if SCRIPT == "form" else {}}})})
        for told in state["queued"]:
            log("told", said=told)
            send({"type": "command_lifecycle", "command_uuid": given[-1], "state": "completed"})
        text_message("msg_2", json.dumps(reply.get("response")))
        result(result=json.dumps(reply.get("response")))
    elif SCRIPT == "agent-form":
        first, state["formed"] = "formed" not in state, True
        if first:
            ask({"subtype": "elicitation", "mcp_server_name": "notes", "message": "Which one?", "mode": "form",
                 "requested_schema": {"type": "object", "properties": {"name": {"type": "string"}}}})
        text_message("msg_" + os.urandom(4).hex(), "Started" if first else said)
        result(result="Started" if first else said)
    elif SCRIPT == "structured":
        schema = json.loads(sys.argv[sys.argv.index("--json-schema") + 1])
        text_message("msg_1", "Here it is.")
        answer = {key: "x" for key in schema["required"]}
        assistant("msg_2", [{"type": "tool_use", "id": "toolu_1", "name": "StructuredOutput", "input": answer}])
        result(result=json.dumps(answer), structured_output=answer, stop_reason="tool_use")
    elif SCRIPT in ("permission", "unchecked"):
        assert sys.argv[sys.argv.index("--permission-prompt-tool") + 1] == "stdio"
        reply = ask({"subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "ls"}, "tool_use_id": "toolu_p"})
        log("permission_reply", reply=reply["response"])
        behavior = reply["response"]["behavior"]
        text_message("msg_p", behavior)
        result(result=behavior)
    elif SCRIPT.startswith("shell"):
        if state["queued"] is None:
            state["queued"] = []
            send({"type": "system", "subtype": "background_tasks_changed", "tasks": [
                {"task_id": "task-1", "task_type": "local_bash"}, {"task_id": "agent-1", "task_type": "local_agent"}]})
            assistant("msg_1", [{"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "sleep 300"}}])
        else:
            text_message("msg_" + os.urandom(4).hex(), said)
            result(result=said)
    elif SCRIPT != "works":
        for attempt in range(1, 11):
            send({"type": "system", "subtype": "api_retry", "attempt": attempt, "max_retries": 10, "retry_delay_ms": 10,
                  "error_status": 529 if SCRIPT == "busy" else None, "error": "unknown"})
        text_message("msg_1", "Hello")
        result(result="Hello")


def main():
    if SCRIPT == "told":
        threading.Thread(target=tell, daemon=True).start()
    for line in sys.stdin:
        message = json.loads(line)
        if message.get("type") == "user":
            given.append(message["uuid"])
        if message.get("type") == "control_request":
            if message["request"]["subtype"] == "mcp_set_servers":
                threading.Thread(target=set_server, args=(message["request_id"],), daemon=True).start()
            elif message["request"]["subtype"] == "interrupt" and SCRIPT.startswith("shell"):
                if SCRIPT == "shell" and message["request"].get("cancel_queued"):
                    state["queued"].clear()
                    for ident in given:
                        send({"type": "command_lifecycle", "command_uuid": ident, "state": "cancelled"})
                state["stopped"] = True
                send({"type": "system", "subtype": "background_tasks_changed", "tasks": [{"task_id": "task-1", "task_type": "local_bash"}]})
                answer(message["request_id"], {})
                result(subtype="error_during_execution", is_error=True)
                if state["agent_stopped"]:
                    state["said"] = None
                    init()
                    text_message("msg_own", "The agent was stopped")
                    result(result="The agent was stopped", origin={"kind": "task-notification"})
            else:
                log("control", request=message["request"])
                state["mode"] = message["request"].get("mode", state["mode"])
                state["agent_stopped"] |= message["request"].get("task_id") == "agent-1" and not state["stopped"]
                answer(message["request_id"], {"claude_code_version": "2.1.327-fake"})
        elif message.get("type") == "control_response":
            if message["response"]["request_id"] not in asked:
                log("answered", response=message["response"])
                continue
            slot = asked[message["response"]["request_id"]]
            slot[1] = message["response"]
            slot[0].set()
        elif message.get("type") == "user" and SCRIPT == "told":
            log("said", text=message["message"]["content"])
        elif message.get("type") == "user" and state["queued"] is not None and not state["stopped"]:
            state["queued"].append(message["message"]["content"])
        elif message.get("type") == "user":
            for said in (*(state["queued"] or ()), message["message"]["content"]):
                threading.Thread(target=turn, args=(said, message["uuid"]), daemon=True).start()


if __name__ == "__main__":
    main()
