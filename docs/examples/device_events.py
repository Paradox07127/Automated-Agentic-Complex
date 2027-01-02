"""Pipe one trusted producer's events into the desktop CLI. Preview unless given a launcher."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

NOTICES = {"done": "A device reports its job finished.",
           "failed": "A device reports its job failed.",
           "attention": "A device needs attention."}


def notify(launcher, text):
    if launcher is None:
        return {"status": "preview", "text": text}
    try:
        # Only fixed strings reach the launcher, including on Windows where it is a batch file.
        result = subprocess.run([str(launcher), "--source", "device", "character-notify", text],
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=20)
        answer = json.loads(result.stdout)
    except OSError:
        return {"status": "unavailable"}
    except (ValueError, subprocess.TimeoutExpired):
        return {"status": "unknown"}
    if isinstance(answer, dict):
        if answer.get("error") == "external_access_off":
            return {"status": "disabled"}
        if answer.get("error") == "agentd_unavailable":
            return {"status": "unavailable"}
        if result.returncode == 0 and answer.get("delivered") in ("card", "inbox", "voice"):
            return {"status": "accepted", "channel": answer["delivered"]}
    return {"status": "unknown"}


def forward(line, launcher, recent):
    try:
        item = json.loads(line)
    except ValueError:
        return {"status": "invalid"}
    if not isinstance(item, dict) or item.keys() != {"id", "event"}:
        return {"status": "invalid"}
    key, event = item["id"], item["event"]
    if type(key) is not int or not 0 < key < 2**31 or not isinstance(event, str) or event not in NOTICES:
        return {"status": "invalid"}
    if key in recent:
        return {"id": key, "status": "duplicate" if recent[key] == event else "conflict"}
    reply = notify(launcher, NOTICES[event])
    # A lost answer does not mean the notice was lost. Do not replay it automatically.
    if reply["status"] in ("accepted", "unknown", "preview"):
        recent[key] = event
        if len(recent) > 128:
            del recent[next(iter(recent))]
    return {"id": key, **reply}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--launcher", type=Path, help="absolute path to the trusted local Agentic Complex launcher")
    launcher = parser.parse_args().launcher
    if launcher is not None and not launcher.is_absolute():
        parser.error("expected an absolute launcher path")
    recent = {}
    while line := sys.stdin.buffer.readline(257):
        if len(line) > 256 or not line.endswith(b"\n"):
            print('{"status":"invalid"}', flush=True)
            return 1  # never process the tail of a broken frame as a new event
        print(json.dumps(forward(line, launcher, recent)), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
