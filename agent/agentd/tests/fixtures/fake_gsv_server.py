"""Stands in for gsv.cpp's gsv_server and tools/text_sidecar.py: the same flags, /health and --parent-pid watchdog.

The first argument picks the program: "server" or "sidecar". Environment:
FAKE_GSV_RECORD     a file that gets one JSON line per start: {"who", "pid", "argv"}
FAKE_GSV_DEVICES    what --list-devices prints
FAKE_GSV_SERVER_EXIT  set: the server prints a load error and exits 1, as when the default voice fails to load
FAKE_GSV_SIDECAR_NEVER_READY  set: the sidecar's /health keeps saying ready: false"""
import argparse
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import sys
import threading
import time


def record(who):
    path = os.environ.get("FAKE_GSV_RECORD")
    if path:
        with open(path, "a", encoding="utf-8") as file:
            file.write(json.dumps({"who": who, "pid": os.getpid(), "argv": sys.argv[2:]}) + "\n")


def watch_parent(pid):
    def gone():
        if os.name == "nt":
            import ctypes
            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
            if not handle:
                return True
            ended = kernel32.WaitForSingleObject(handle, 0) == 0
            kernel32.CloseHandle(handle)
            return ended
        try:
            os.kill(pid, 0)
        except OSError:
            return True
        return False

    def loop():
        while not gone():
            time.sleep(0.2)
        os._exit(0)
    if pid:
        threading.Thread(target=loop, daemon=True).start()


def serve(port, health):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            body = json.dumps(health()).encode() if self.path == "/health" else b"{}"
            self.send_response(200 if self.path == "/health" else 404)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


def sidecar(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9882)
    parser.add_argument("--parent-pid", type=int, default=0)
    args = parser.parse_args(argv)
    record("sidecar")
    watch_parent(args.parent_pid)
    ready = not os.environ.get("FAKE_GSV_SIDECAR_NEVER_READY")
    serve(args.port, lambda: {"ok": True, "ready": ready, "warm_ms": 0.0})


def server(argv):
    values = {"--models": None, "--device": None, "--host": "127.0.0.1", "--port": "9880", "--sidecar": None,
              "--log-dir": None, "--token": None, "--parent-pid": "0"}
    allow, list_devices = [], False
    i = 0
    while i < len(argv):
        flag = argv[i]
        if flag == "--list-devices":
            list_devices = True
        elif flag == "--allow-path":
            i += 1
            allow.append(argv[i])
        elif flag in values:
            i += 1
            values[flag] = argv[i]
        else:
            print(f"unknown option {flag}", file=sys.stderr)
            sys.exit(2)
        i += 1
    if list_devices:
        record("list-devices")
        print(os.environ.get("FAKE_GSV_DEVICES", "ggml devices (0):"))
        return
    record("server")
    watch_parent(int(values["--parent-pid"]))
    if os.environ.get("FAKE_GSV_SERVER_EXIT"):
        print("[gsv_server] voice load failed", file=sys.stderr, flush=True)
        sys.exit(1)
    side_host, side_port = values["--sidecar"].rsplit(":", 1)

    def sidecar_alive():
        conn = http.client.HTTPConnection(side_host, int(side_port), timeout=1)
        try:
            conn.request("GET", "/health")
            return conn.getresponse().status == 200
        except OSError:
            return False
        finally:
            conn.close()
    serve(int(values["--port"]), lambda: {"ok": True, "engine": "ready", "voice": "default",
                                          "sidecar": sidecar_alive(), "queue": 0})


if __name__ == "__main__":
    {"server": server, "sidecar": sidecar}[sys.argv[1]](sys.argv[2:])
