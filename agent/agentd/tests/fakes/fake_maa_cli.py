#!/usr/bin/env python3
"""maa-cli 0.7.9 as it behaves from outside: `fake_maa_cli.py <its config folder> dir|list|run ...`.

`fake.json` in that folder sets a run up: core (false: no MaaCore), connects (false: it finds no game and crashes, as on Windows; "waits": it goes on without one for minutes, as on macOS), ends (how
each task ends, Completed without it), hold (the task it stays in until the file `go` is there), crash (the task it is gone in
without a word), quiet (the task whose end only the summary tells), stop (what a stop does: "ignore", or "silent" for one that leaves no time for the summary), refuses (the
list cannot be read), cut (how many tasks its last summary has). calls.jsonl gets the arguments of each call.
"""
import json
import os
from pathlib import Path
import signal
import sys
import time

folder, args = Path(sys.argv[1]), sys.argv[2:]
setup = json.loads((folder / "fake.json").read_text(encoding="utf-8"))
sys.stdout.reconfigure(encoding="utf-8", newline="\n")
sys.stderr.reconfigure(encoding="utf-8", newline="\n")
with (folder / "calls.jsonl").open("a", encoding="utf-8") as calls:
    calls.write(json.dumps({"args": args, "pid": os.getpid(), "log": [os.environ.get("MAA_LOG"), os.environ.get("MAA_LOG_PREFIX")]}) + "\n")


def fail(message):
    print("Error: " + message, file=sys.stderr)
    sys.exit(1)


def found(path):
    """A list or profile, as maa-cli finds it: a name without its ending."""
    path = Path(str(path) + ".json")
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else fail(f"File not found: {path}")


if args == ["dir", "config"]:
    print(folder)
elif args == ["dir", "library"]:
    print(folder / "lib") if setup.get("core", True) else fail("Library not found")
elif args == ["list"]:
    for file in (folder / "tasks").iterdir() if (folder / "tasks").exists() else ():
        print(file.stem)
if args[0] != "run":
    sys.exit(0)

print("Updating hot update files...\nHot update completed successfully", file=sys.stderr)
if setup.get("refuses"):
    fail("Failed to add task 开始游戏 with params: SECRET 13800000000")
tasks = [[task.get("name", task["type"]), task["type"], None, "Unstarted"] for task in found(folder / "tasks" / args[1])["tasks"]]
if "-p" in args:
    found(args[args.index("-p") + 1])


def summary(most=None):
    if tasks:
        print("Summary")
    for name, kind, began, end in tasks[:most]:
        times = {"Unstarted": "", "Unfinished": f" {began} -"}.get(end, f" {began} - 12:03:10 (1h 3m 9s)")
        print(f"{'-' * 40}\n[{name}]{times} {end}")
        if kind == "Fight" and began:
            print("Fight 1-7 2 times, drops:\n1. 固源岩 × 4\ntotal drops: 固源岩 × 4")
    sys.stdout.flush()


def stopped(*_):
    if setup.get("stop") != "silent":
        print("Error: Interrupted by user!", file=sys.stderr)
        summary()
    os._exit(1)


if "--dry-run" in args:
    summary()
    sys.exit(0)
signal.signal(signal.SIGTERM, signal.SIG_IGN if setup.get("stop") == "ignore" else stopped)
if setup.get("connects", True) is not True:
    print('Failed to connect to android device, Connection command failed to exec, Please check your connect configuration: {\n'
          '  "adb": "adb",\n  "address": "13800000000:16384",\n  "config": "General"\n}\nStartUp Start', file=sys.stderr, flush=True)
    if setup["connects"] is False:
        os._exit(5)
    tasks[0][2:] = "12:00:01", "Unfinished"
    while True:
        print("ScreencapFailed", file=sys.stderr, flush=True)
        time.sleep(0.05)
for at, task in enumerate(tasks):
    task[2], task[3] = "12:00:01", "Unfinished"
    print(f"{task[1]} Start\nSECRET-LOG 13800000000 Completed", file=sys.stderr, flush=True)
    while setup.get("hold") == at and not (folder / "go").exists():
        time.sleep(0.01)
    if setup.get("crash") == at:
        os._exit(5)
    task[3] = setup.get("ends", {}).get(str(at), "Completed")
    if setup.get("quiet") != at:
        print(f"{task[1]} {task[3]}", file=sys.stderr, flush=True)
summary(setup.get("cut"))
if any(task[3] == "Error" for task in tasks):
    fail("Some error occurred during running task!")
