"""One day of agent work for the evening report: only names and numbers, never a command, a target or a title."""
import datetime
import functools
import json
import os
from pathlib import Path
import subprocess

from sessions import git_state
from character.proactive import WAITING
from sessions.registry import own_app_wait


# Harness event ledger: <root>/<project key>/<local date>/<session>[.<writer>].jsonl.
def parse(raw):
    try:
        record = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(record, dict) or not isinstance(record.get("event_name"), str):
        return None
    attributes = record.get("attributes")
    try:
        stamp = str(record.get("timestamp", "")).replace("Z", "+00:00")
        ts = datetime.datetime.fromisoformat(stamp).timestamp()
    except ValueError:
        ts = None
    return {"ts": ts, "event_name": record["event_name"],
            "attributes": attributes if isinstance(attributes, dict) else {}}


@functools.lru_cache(maxsize=64)
def project_root(cwd):
    """The directory the harness names cwd's ledger folder after: a git worktree's main tree root, else cwd itself."""
    probe = Path(cwd)
    while not probe.is_dir() and probe != probe.parent:
        probe = probe.parent
    try:
        found = git_state.run(str(probe), ("rev-parse", "--path-format=absolute", "--git-common-dir"), 5,
                              text=True, encoding="utf-8")
    except (OSError, subprocess.SubprocessError):
        return cwd
    if found is None:
        return cwd
    common = found.stdout.strip()
    return os.path.dirname(common) if found.returncode == 0 and os.path.basename(common) == ".git" else cwd


def _entries(ledger_root, day):
    n = 0
    for path in () if ledger_root is None else sorted(Path(ledger_root).glob(f"*/{day}/*.jsonl")):
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for entry in filter(None, map(parse, lines)):
            n += 1
            yield path.parent.parent.name, entry, n


def summarize(ledger_root, day, registry_snapshot, own_sessions):
    starts, gates = set(), {}  # (project, session id) started; (project, session id) -> (ts, n, passed) of its last gate
    done = failed = blocks = 0
    for project, entry, n in _entries(ledger_root, day):
        name, attrs = entry["event_name"], entry["attributes"]
        sid = attrs.get("session.id")
        session = (project, sid if isinstance(sid, str) else None)
        if name == "session.start":
            starts.add(session)
        elif name == "agent.end":
            done, failed = (done + 1, failed) if attrs.get("state") == "done" else (done, failed + 1)
        elif name == "gate.result":
            # A session may write several files; the latest timestamp wins, then the later line.
            last = (entry["ts"] or 0, n, attrs.get("outcome") != "fail")
            gates[session] = max(gates.get(session, last), last)
        elif name == "guard.block":
            blocks += 1
    gates = [passed for _, _, passed in gates.values()]
    waiting = [{"name": os.path.basename(s["cwd"] or "") or s["display_session"], "state": s["effective_state"],
                **({"word": word} if (word := own_app_wait(s)) else {})}
               for s in registry_snapshot["sessions"] if s["effective_state"] in WAITING]
    own_today = [s for s in own_sessions
                 if datetime.date.fromtimestamp(s["started_at"]).isoformat() == day]
    waiting += [{"name": os.path.basename(s["cwd"]) or s["session_id"], "state": s["state"]}
                for s in own_sessions if s["state"] in WAITING]
    return {"sessions": len(starts), "agents_done": done, "agents_failed": failed,
            "gates_green": sum(gates), "gates_red": len(gates) - sum(gates),
            "guard_blocks": blocks, "own_sessions": len(own_today), "waiting": waiting}
