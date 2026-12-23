"""Only names and numbers, never a command, a target or a title."""
import datetime
import functools
import os
from pathlib import Path
import subprocess

from sessions import git_state
from character.proactive import WAITING
from sessions.registry import own_app_wait


@functools.lru_cache(maxsize=64)
def project_root(cwd):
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


def summarize(day, registry_snapshot, own_sessions):
    waiting = [{"name": os.path.basename(s["cwd"] or "") or s["display_session"], "state": s["effective_state"],
                **({"word": word} if (word := own_app_wait(s)) else {})}
               for s in registry_snapshot["sessions"] if s["effective_state"] in WAITING]
    waiting += [{"name": os.path.basename(s["cwd"]) or s["session_id"], "state": s["state"]}
                for s in own_sessions if s["state"] in WAITING]
    return {"own_sessions": sum(datetime.date.fromtimestamp(s["started_at"]).isoformat() == day for s in own_sessions),
            "waiting": waiting}
