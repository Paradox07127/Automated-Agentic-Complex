#!/usr/bin/env -S python3 -I
"""Headless stand-in for the avatar host that speaks C3 over --agentic-complex-host-socket.

It lists `heartbeat` and `ack`, as both renderers do, and acks every command with a `req`.
Its C3 traffic, heartbeats left out, goes to <support>/run/e2e-host-<pid>.jsonl.
"""
import argparse
import json
import os
from pathlib import Path
import select
import socket
import threading
import time


def watch_parent(pid):
    if os.getppid() != pid:
        os._exit(0)
    kq = select.kqueue()
    event = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                          flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT, fflags=select.KQ_NOTE_EXIT)
    try:
        kq.control([event], 0, 0)
    except ProcessLookupError:
        os._exit(0)
    # The parent may have exited between the getppid check and registration.
    if os.getppid() != pid:
        os._exit(0)
    threading.Thread(target=lambda: (kq.control(None, 1, None), os._exit(0)), daemon=True).start()


def write_status(path, character, stage):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps({"schema": "endfield-startup/v1", "pid": os.getpid(), "character": character, "stage": stage}))
    os.replace(tmp, path)


def connect(path):
    # C3: retry every 0.5 s, give up after 10 s.
    deadline = time.monotonic() + 10
    while True:
        s = socket.socket(socket.AF_UNIX)
        try:
            s.connect(path)
            return s
        except OSError:
            s.close()
            if time.monotonic() >= deadline:
                return None
            time.sleep(0.5)


class Host:
    def __init__(self, sock, character, transcript):
        self.sock, self.character = sock, character
        self.transcript = open(transcript, "a", buffering=1)
        self.lock = threading.Lock()

    def record(self, direction, message):
        if message.get("type") != "heartbeat":
            self.transcript.write(json.dumps({"t": time.time(), "dir": direction, "msg": message}) + "\n")

    def send(self, message):
        message = {"v": 1, **message}
        with self.lock:
            self.record("a2c", message)
            try:
                self.sock.sendall((json.dumps(message) + "\n").encode())
            except OSError:
                os._exit(0)

    def heartbeats(self):
        seq = 0
        while True:
            self.send({"type": "heartbeat", "seq": seq, "click_through": True})
            seq += 1
            time.sleep(0.1)

    def run(self):
        self.send({"type": "hello", "role": "avatar", "pid": os.getpid(), "protocol": 1, "character": self.character,
                   "capabilities": ["heartbeat", "ack"]})
        threading.Thread(target=self.heartbeats, daemon=True).start()
        handshaken = False
        for line in self.sock.makefile("rb"):
            try:
                m = json.loads(line)
            except ValueError:
                continue
            self.record("c2a", m)
            kind = m.get("type")
            if kind == "hello":
                handshaken = True
            elif not handshaken:
                continue
            elif kind == "quit":
                break
            elif kind == "set_character":
                ms = 0 if m["id"] == self.character else 100
                self.character = m["id"]
                self.send({"type": "character_changed", "id": m["id"], "ms": ms})
            elif "req" in m:
                self.send({"type": "ack", "req": m["req"], "ok": True})
        # C3: EOF counts as quit.
        os._exit(0)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--agentic-complex-parent-pid", type=int)
    parser.add_argument("--agentic-complex-character", default="aster")
    parser.add_argument("--agentic-complex-startup-status", required=True)
    parser.add_argument("--agentic-complex-host-socket")
    args, _ = parser.parse_known_args()
    if args.agentic_complex_parent_pid is not None:
        watch_parent(args.agentic_complex_parent_pid)
    status = Path(args.agentic_complex_startup_status)
    run = status.parent
    write_status(status, args.agentic_complex_character, "loading_character")
    write_status(status, args.agentic_complex_character, "ready")
    sock = connect(args.agentic_complex_host_socket) if args.agentic_complex_host_socket else None
    if sock is None:
        threading.Event().wait()
    Host(sock, args.agentic_complex_character, run / f"e2e-host-{os.getpid()}.jsonl").run()


if __name__ == "__main__":
    main()
