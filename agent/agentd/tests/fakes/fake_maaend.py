#!/usr/bin/env python3
"""MaaEnd as MXU 2.14 behaves from outside: `fake_maaend.py <data dir> --autostart --instance NAME --quit-after-run`.

The test moves it: POST /test/begin (its tasks start), /test/finish?status=S (the task under way ends), /test/refuse (it
cannot start: an error row in its log), /test/crash (it is gone without a word). `fake.json` in the data dir sets it up.
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from fsutil import atomic_write_json  # noqa: E402

data = Path(sys.argv[1])
setup = json.loads((data / "fake.json").read_text(encoding="utf-8"))
parser = argparse.ArgumentParser()
parser.add_argument("--autostart", action="store_true")
parser.add_argument("--instance")
parser.add_argument("--quit-after-run", action="store_true")
parser.add_argument("--elevated", action="store_true")
args = parser.parse_args(sys.argv[2:])
if setup.get("elevates") and not args.elevated:
    subprocess.Popen([sys.executable, *sys.argv, "--elevated"])
    sys.exit(0)
(data / "argv.json").write_text(json.dumps(sys.argv[2:]), encoding="utf-8")

config = json.loads((data / "config/mxu-MaaEnd.json").read_text(encoding="utf-8"))
# An unknown name runs the configuration marked for the start instead, as MXU does.
chosen = next((i for i in config["instances"] if i["name"] == args.instance), config["instances"][0])
tasks = [t for t in chosen["tasks"] if t["enabled"]]
lock = threading.RLock()
run = {"running": False, "at": 0, "ended": False, "refused": False}
statuses = {}
calls = []


def save(result):
    """The run's record, with the log rows a real one has."""
    path = data / "history" / f"{chosen['id']}.json"
    path.parent.mkdir(exist_ok=True)
    records = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    records.append({"id": f"{time.time_ns()}-new", "startedAt": "", "endedAt": "", "result": result,
                    "tasks": [{"maaTaskId": n, "name": t.get("customName") or "✨" + t["taskName"], "status": statuses[t["id"]]}
                              for n, t in enumerate(tasks)],
                    "logs": [{"id": "1", "type": "info", "message": "SECRET-LOG 13800000000"}]})
    path.write_text(json.dumps(records), encoding="utf-8")


def end(result):
    run.update(running=False, ended=True)
    if setup.get("records", True):
        save(result)
    if args.quit_after_run:
        threading.Timer(0.02, lambda: os._exit(0)).start()


def finish(status):
    statuses[tasks[run["at"]]["id"]] = status
    run["at"] += 1
    if run["at"] < len(tasks):
        statuses[tasks[run["at"]]["id"]] = "running"
    else:
        end("succeeded" if set(statuses.values()) == {"succeeded"} else "failed")


def stop():
    for key, status in statuses.items():
        if status in ("pending", "running"):
            statuses[key] = "cancelled" if status == "running" else "pending"
    end("stopped")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, body, code=200):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = urlsplit(self.path).path
        with lock:
            if path == "/api/heartbeat":
                self.reply({"ok": True})
            elif path == "/api/interface":
                self.reply({"interface": {"name": setup.get("name", "MaaEnd"), "task": [
                    {"name": t["taskName"], "label": dict(enumerate(setup.get("labels", []))).get(n, f"$task.{t['taskName']}.label")}
                    for n, t in enumerate(tasks)]},
                    "translations": {"zh_cn": {f"task.{t['taskName']}.label": "🔑" + t["taskName"] + "项" for t in tasks}}})
            elif path == "/api/maa/state":
                self.reply({"instances": {chosen["id"]: {"connected": True, "resource_loaded": True, "tasker_inited": True,
                                                         "is_running": run["running"],
                                                         "task_run_state": {"statuses": statuses, "mappings": {}, "pending_task_ids": [],
                                                                            "current_task_index": run["at"], "overall_status": None}}}})
            elif path == "/api/logs":
                self.reply({chosen["id"]: [{"id": "1", "type": "error" if run["refused"] else "info", "message": "SECRET-LOG"}]})
            elif path == f"/api/history/{chosen['id']}":
                file = data / "history" / f"{chosen['id']}.json"
                self.reply(json.loads(file.read_text(encoding="utf-8")) if file.exists() else [])
            elif path == "/test/calls":
                self.reply(calls)
            else:
                self.reply({"error": "not found"}, 404)

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        url = urlsplit(self.path)
        with lock:
            if url.path == "/test/begin":
                statuses.update({t["id"]: "pending" for t in tasks})
                statuses[tasks[0]["id"]] = "running"
                run["running"] = True
            elif url.path == "/test/finish":
                finish(parse_qs(url.query)["status"][0])
            elif url.path == "/test/refuse":
                run["refused"] = True
            elif url.path == "/test/crash":
                os._exit(1)
            else:
                calls.append([url.path, json.loads(body) if body else None])
                atomic_write_json(data / "calls.json", calls)
                if url.path == f"/api/maa/instances/{chosen['id']}/tasks/stop":
                    if setup.get("stop") == "crash":
                        os._exit(1)
                    if setup.get("stop") == "refuse":
                        return self.reply({"error": "Tasker not created"}, 500)
                    if setup.get("stop") != "ignore":
                        stop()
                elif url.path != f"/api/maa/instances/{chosen['id']}/pretask/stop":
                    return self.reply({"error": "not found"}, 404)
            self.reply({"ok": True})


class Server(ThreadingHTTPServer):
    allow_reuse_address = False


base = config["settings"].get("webServerPort", 12701)
for port in range(base, base + 10):
    try:
        server = Server(("127.0.0.1", port), Handler)
        break
    except OSError:
        continue
threading.Timer(60, lambda: os._exit(2)).start()  # a test that failed leaves none behind
server.serve_forever()
