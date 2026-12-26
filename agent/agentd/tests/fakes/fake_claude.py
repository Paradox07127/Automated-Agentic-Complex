"""Stand-in for `claude -p --input-format stream-json --output-format stream-json` in tests.

"写文件" asks agentd's PermissionRequest hook from --settings first."""
import json
import queue
import sys
import threading
import time
import urllib.request

args = sys.argv[1:]
session = args[args.index("--resume") + 1] if "--resume" in args else f"fake-{int(time.time() * 1000)}"
settings = json.load(open(args[args.index("--settings") + 1], encoding="utf-8")) if "--settings" in args else {}
inbox = queue.Queue()


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def read():
    for line in sys.stdin:
        inbox.put(json.loads(line))
    inbox.put(None)


def ask_permission():
    hook = settings["hooks"]["PermissionRequest"][0]["hooks"][0]
    body = json.dumps({"hook_event_name": "PermissionRequest", "session_id": session, "cwd": ".",
                       "tool_name": "Write", "tool_input": {"file_path": "x.txt", "content": "hi"}}).encode()
    request = urllib.request.Request(hook["url"], data=body, headers={**hook["headers"],
                                                                      "Content-Type": "application/json"})
    longest = (2**31 - 1) // 1000  # Python on Windows refuses a socket timeout of more milliseconds than an int holds
    with urllib.request.urlopen(request, timeout=min(hook["timeout"], longest)) as response:
        decision = json.loads(response.read() or b"{}")
    return decision.get("hookSpecificOutput", {}).get("decision", {}).get("behavior", "deny")


def result(text):
    emit({"type": "result", "subtype": "success", "is_error": False, "result": text,
          "session_id": session, "terminal_reason": "completed"})


threading.Thread(target=read, daemon=True).start()
while True:
    message = inbox.get()
    if message is None:
        break
    if message.get("type") != "user":
        continue
    text = message["message"]["content"].split("\n\n")[0]  # without what a session that only looks is told
    emit({"type": "system", "subtype": "init", "session_id": session})
    emit({**message, "isReplay": True})
    if "写文件" in text:
        emit({"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "toolu_1", "name": "Write", "input": {"file_path": "x.txt", "content": "hi"}}]}})
        behavior = ask_permission()
        result("已写入 x.txt" if behavior == "allow" else "没有写：被拒绝了")
    else:
        emit({"type": "assistant", "message": {"content": [{"type": "text", "text": f"答：{text}"}]}})
        result(f"答：{text}")
