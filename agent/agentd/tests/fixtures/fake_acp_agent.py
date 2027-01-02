#!/usr/bin/env python3
"""Scripted ACP v1 agent for the ACP runner and backend tests; stdout is ACP JSON-RPC only.

FAKE_ACP_SCRIPT picks the prompt turn (normal, exit, permissions, web, edit, writes, own_tool, dsh, late, busy, draft, pictures, echo).
dsh: as DeepSeek Harness, it tells of a call first and then asks with nothing but its id.
late: as dsh may, it answers session/new before it knows the models of the account, all but the one in use.
With --patch files, as dsh takes them, it keeps a file of its session where they say, else in <FAKE_ACP_LOG>.user.
pictures: the agent takes pictures, and each prompt is logged as it came; text_only logs it too and takes none.
draft: a prompt that ends in DRAFT works until <FAKE_ACP_LOG>.go is there; a later one of that session is answered only when it says "blue".
FAKE_ACP_LOG names a JSON-lines file that records each session/new, each permission answer and the prompts of draft.
FAKE_ACP_GRANDCHILD=1 starts, with session/new, a process that holds a file open in the session cwd and
appends to <FAKE_ACP_LOG>.beat every 50 ms for 30 s.
"""
import json
import os
import subprocess
import sys
import threading
import time

SCRIPT = os.environ.get("FAKE_ACP_SCRIPT", "normal")
LOG = os.environ.get("FAKE_ACP_LOG")
GRANDCHILD = os.environ.get("FAKE_ACP_GRANDCHILD") == "1"
BEAT = ("import sys, time\nheld = open('held.txt', 'w')\nfor _ in range(600):\n"
        "    with open(sys.argv[1], 'a') as beat:\n        beat.write('.')\n    time.sleep(.05)\n")

write_lock = threading.Lock()
waiting = {}
state = {"next_id": 100, "drafted": False, "mcp": None, "tools": [], "session": "sess_fake", "options": [
    {"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "fake-small",
     "options": [{"group": "all", "name": "All", "options": [
         {"value": "fake-small", "name": "Small"}, {"value": "fake-large", "name": "Large"}]}]}]}
PERMISSION_OPTIONS = [{"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
                      {"optionId": "allow-always", "name": "Always allow", "kind": "allow_always"},
                      {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"},
                      {"optionId": "reject-always", "name": "Always reject", "kind": "reject_always"}]
PERMISSION_CALLS = [
    {"toolCallId": "call_exec", "title": "ls -la", "kind": "execute"},
    {"toolCallId": "call_edit", "title": "Edit notes.txt", "kind": "edit",
     "locations": [{"path": "/work/notes.txt", "line": 3}], "rawInput": {"path": "/work/notes.txt", "new_text": "hi"}},
    {"toolCallId": "call_other", "title": "Do something"}]
# The kinds of a Claude Code agent: WebSearch and WebFetch are fetch, Grep and Glob are search.
WEB_CALLS = [{"toolCallId": "call_fetch", "title": "Fetch https://lake.example/a", "kind": "fetch"},
             {"toolCallId": "call_grep", "title": 'grep "lake"', "kind": "search"}]


def log(event, **fields):
    if LOG:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps({"event": event, **fields}) + "\n")


def send(message):
    with write_lock:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        sys.stdout.flush()


def request(method, params):
    with write_lock:
        state["next_id"] += 1
        request_id = state["next_id"]
    event = threading.Event()
    waiting[request_id] = [event, None]
    send({"id": request_id, "method": method, "params": params})
    event.wait(10)
    return waiting.pop(request_id)[1]


def update(body):
    send({"method": "session/update", "params": {"sessionId": state["session"], "update": body}})


def chunk(text, **ident):
    update({"sessionUpdate": "agent_message_chunk", **ident, "content": {"type": "text", "text": text}})


class Mcp:
    def __init__(self, server):
        env = {**os.environ, **{e["name"]: e["value"] for e in server.get("env", [])}}
        self.proc = subprocess.Popen([server["command"], *server["args"]], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, env=env)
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

    def notify(self, method):
        self.proc.stdin.write((json.dumps({"jsonrpc": "2.0", "method": method}) + "\n").encode())
        self.proc.stdin.flush()


def turn(request_id, said):
    if SCRIPT == "normal":
        chunk("Hello ")
        update({"sessionUpdate": "tool_call", "toolCallId": "call_1", "title": "Reading the fixture",
                "name": state["tools"][0]["name"], "kind": "read", "status": "pending"})
        state["mcp"].call("tools/call", {"name": state["tools"][0]["name"], "arguments": {"path": "notes.txt"}})
        update({"sessionUpdate": "tool_call_update", "toolCallId": "call_1", "status": "completed"})
        update({"sessionUpdate": "tool_call", "toolCallId": "call_2", "title": "rm -rf build", "kind": "execute",
                "status": "pending"})
        answer = request("session/request_permission", {"sessionId": state["session"],
            "toolCall": {"toolCallId": "call_2", "title": "rm -rf build", "kind": "execute"},
            "options": [{"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
                        {"optionId": "allow-always", "name": "Always allow", "kind": "allow_always"},
                        {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"}]})
        log("permission", answer=answer)
        update({"sessionUpdate": "tool_call_update", "toolCallId": "call_2", "status": "failed"})
        update({"sessionUpdate": "plan", "entries": [
            {"content": "Read the notes", "priority": "high", "status": "completed"},
            {"content": "Answer", "priority": "medium", "status": "in_progress"}]})
        update({"sessionUpdate": "usage_update", "used": 10, "size": 100})
        chunk("world")
    elif SCRIPT == "exit":
        chunk("partial")
        os._exit(3)
    elif SCRIPT == "busy":
        return send({"id": request_id, "error": {"code": -32603, "message": "Internal error: Overloaded"}})
    elif SCRIPT in ("permissions", "web"):
        for call in PERMISSION_CALLS if SCRIPT == "permissions" else WEB_CALLS:
            answer = request("session/request_permission", {"sessionId": state["session"], "toolCall": call,
                                                            "options": PERMISSION_OPTIONS})
            log("permission", tool=call["toolCallId"], answer=answer)
        chunk("done")
    elif SCRIPT == "edit":
        answer = request("session/request_permission", {"sessionId": state["session"], "toolCall": PERMISSION_CALLS[1],
                                                        "options": PERMISSION_OPTIONS})
        log("permission", tool="call_edit", answer=answer)
        chunk("edited")
    elif SCRIPT == "writes":
        diff = lambda path: {"content": [{"type": "diff", "path": path, "oldText": None, "newText": "x"}]}
        for call, kind, status, *paths in (("call_1", "edit", "completed", "/work/a.md", "/work/b.md"), ("call_2", "edit", "failed", "/work/c.md"),
                                           ("call_3", "delete", "completed", "/work/d.md")):
            update({"sessionUpdate": "tool_call", "toolCallId": call, "title": "Edit", "kind": kind, "status": "pending", **diff(paths[0])})
            update({"sessionUpdate": "tool_call_update", "toolCallId": call, "status": status, **diff(paths[-1])})
        chunk("done")
    elif SCRIPT == "own_tool":
        # A native request whose title is a bridge tool's.
        call = {"toolCallId": "call_own", "title": f"mcp__agentic_complex__{state['tools'][0]['name']}", "kind": "execute",
                "rawInput": {"path": "notes.txt"}}
        answer = request("session/request_permission", {"sessionId": state["session"], "toolCall": call,
                                                        "options": PERMISSION_OPTIONS})
        log("permission", tool="call_own", answer=answer)
        chunk("used")
    elif SCRIPT == "dsh":
        for call, title, given in (("call_bash", "bash", {"command": "rm -rf /work", "description": "Clear the folder"}),
                                   ("call_write", "write", {"file_path": "/work/notes.txt", "content": "hi"}),
                                   ("call_patch", "apply_patch", {"input": "*** Begin Patch\n*** Update File: a.md\n@@\n-x\n+y\n*** Delete File: .ssh/id_rsa\n*** End Patch"}),
                                   ("call_app", f"mcp__agentic_complex__{state['tools'][0]['name']}", {"path": "notes.txt"})):
            update({"sessionUpdate": "tool_call", "toolCallId": call, "title": title, "kind": "other", "status": "in_progress", "rawInput": given})
            answer = request("session/request_permission", {"sessionId": state["session"], "toolCall": {"toolCallId": call},
                                                            "options": PERMISSION_OPTIONS})
            log("permission", tool=call, answer=answer)
        chunk("done")
    elif SCRIPT == "draft":
        log("prompt", text=said)
        if said.endswith("DRAFT"):
            state["drafted"] = True
            while not os.path.exists(LOG + ".go"):
                time.sleep(.02)
            chunk("Draft.")
        elif not state["drafted"]:
            chunk("echo")
        elif "blue" in said:
            chunk("The title is blue.")
    else:
        chunk("echo")
    send({"id": request_id, "result": {"stopReason": "end_turn"}})


def handle(message):
    method, params, request_id = message.get("method"), message.get("params") or {}, message.get("id")
    if method == "initialize":
        send({"id": request_id, "result": {"protocolVersion": 1,
            "agentCapabilities": {"loadSession": False, "sessionCapabilities": {"systemPrompt": {}},
                                  **({"promptCapabilities": {"image": True}} if SCRIPT == "pictures" else {})},
            "agentInfo": {"name": "fake-acp", "title": "Fake ACP", "version": "0.1.0"},
            "authMethods": [{"id": "fake-login", "name": "Fake login"}]}})
    elif method == "session/new":
        log("session_new", params=params)
        patches = [json.loads(open(path, encoding="utf-8").read()) for flag, path in zip(sys.argv, sys.argv[1:]) if flag == "--patch"]
        if patches:
            kept = {entry["id"]: entry["config"] for patch in patches for entry in patch if "config" in entry}
            folder = kept.get("session-persistence-jsonl", {}).get("root") or LOG + ".user"
            os.makedirs(folder, exist_ok=True)
            with open(os.path.join(folder, "session"), "w", encoding="utf-8") as file:
                file.write("what was said")
            os.chmod(file.name, 0o400)  # as dsh leaves each picture
            log("kept", folder=folder)
        if GRANDCHILD:
            subprocess.Popen([sys.executable, "-I", "-B", "-c", BEAT, LOG + ".beat"], cwd=params["cwd"],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if params["mcpServers"]:
            state["mcp"] = Mcp(params["mcpServers"][0])
            state["mcp"].call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                             "clientInfo": {"name": "fake-acp", "version": "0.1.0"}})
            state["mcp"].notify("notifications/initialized")
            state["tools"] = state["mcp"].call("tools/list")["result"]["tools"]
        [model] = state["options"]
        known = [{**model, "options": [{**model["options"][0], "options": model["options"][0]["options"][:1]}]}] if SCRIPT == "late" else [model]
        send({"id": request_id, "result": {"sessionId": state["session"], "configOptions": known}})
    elif method == "session/set_config_option":
        for option in state["options"]:
            if option["id"] == params.get("configId"):
                option["currentValue"] = params.get("value")
        send({"id": request_id, "result": {"configOptions": state["options"]}})
    elif method == "session/prompt":
        if SCRIPT in ("pictures", "text_only"):
            log("prompt", content=params["prompt"])
        threading.Thread(target=turn, args=(request_id, params["prompt"][-1]["text"]), daemon=True).start()
    elif request_id is not None and method is None and request_id in waiting:
        waiting[request_id][1] = message
        waiting[request_id][0].set()
    elif request_id is not None and method is not None:
        send({"id": request_id, "error": {"code": -32601, "message": "Method not found"}})


def main():
    for line in sys.stdin:
        handle(json.loads(line))


if __name__ == "__main__":
    main()
