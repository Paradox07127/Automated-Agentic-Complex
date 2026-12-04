"""Our hook groups in the Claude Code settings and Codex hooks.json: the observe-only groups earlier versions of
tools/install_hooks.py wrote on many events, and the approval group it writes now on PermissionRequest.

Standard library and fsutil only: tools/install_hooks.py runs it with the user's Python.
"""
import json
import os
from pathlib import Path
import re
import shlex
import stat
import sys

from fsutil import atomic_write_json

WINDOWS = sys.platform == "win32"
PS_QUOTES = "'‘’‚‛"  # PowerShell ends a single-quoted string at any of these
APPROVAL_EVENT = "PermissionRequest"


def hook_script_name():
    return "agentic-complex-hook.cmd" if WINDOWS else "agentic-complex-hook"


def windows_words(command):
    """The words of a command the installer writes on Windows: "…" for cmd, '…' with doubled quotes for PowerShell."""
    words = []
    for m in re.finditer(f"""[{PS_QUOTES}]((?:[^{PS_QUOTES}]|[{PS_QUOTES}]{{2}})*)[{PS_QUOTES}]|"([^"]*)"|(\\S+)""",
                         command):
        single, double, bare = m.groups()
        words.append(re.sub(f"([{PS_QUOTES}])[{PS_QUOTES}]", r"\1", single) if single is not None
                     else double if double is not None else bare)
    return words


def _words(group, url):
    """The words of the group's single command hook when it runs the forwarder, or the Companion's
    agentic-complex-hook script that runs it, against this agentd URL; None otherwise. On Windows paths match in
    either separator and any case."""
    hooks = group.get("hooks") if isinstance(group, dict) else None
    if not isinstance(hooks, list) or len(hooks) != 1 or not isinstance(hooks[0], dict):
        return None
    command = hooks[0].get("command")
    if hooks[0].get("type") != "command" or not isinstance(command, str):
        return None
    if WINDOWS:
        words = windows_words(command)
        paths = [word.replace("\\", "/").casefold() for word in words]
        program = paths[1:2] if paths[:1] == ["&"] else paths[:1]
    else:
        try:
            words = shlex.split(command)
        except ValueError:
            return None
        paths, program = words, words[:1]
    # by path, as the installer writes them: a bare name is some other program's argument
    forwards = any(path.endswith("/codex_hook_forward.py") for path in paths) or (
        bool(program) and program[0].endswith("/" + hook_script_name()))
    pairs = [words[i:i + 2] for i in range(len(words) - 1)]
    return words if forwards and ["--url", url] in pairs else None


def is_old(group, url):
    """An observe-only group of ours, on any event."""
    words = _words(group, url)
    return words is not None and "--observe" in words


def is_approval(event, group, url):
    """Our approval group: on PermissionRequest, posting to /hook/claude, without --observe."""
    words = _words(group, url)
    return (event == APPROVAL_EVENT and words is not None and "--observe" not in words
            and ["--endpoint", "/hook/claude"] in [words[i:i + 2] for i in range(len(words) - 1)])


def remove_groups(data, which):
    """Removes the groups for which which(event, group) holds, then event lists and a hooks object that only became
    empty by that; the number removed."""
    hooks, removed = data.get("hooks") or {}, 0
    for event, groups in list(hooks.items()):
        if not isinstance(groups, list):
            continue
        kept = [g for g in groups if not which(event, g)]
        if len(kept) == len(groups):
            continue
        removed += len(groups) - len(kept)
        if kept:
            hooks[event] = kept
        else:
            del hooks[event]
    if removed and not hooks:
        del data["hooks"]
    return removed


def remove_old(data, url):
    return remove_groups(data, lambda event, group: is_old(group, url))


def approval_installed(data, url):
    hooks = (data or {}).get("hooks") or {}
    return any(is_approval(event, g, url) for event, groups in hooks.items() if isinstance(groups, list)
               for g in groups)


def remove_old_from_file(path, url):
    """Removes our old observe-only groups from the hook file at path in place, keeping its mode and every other key
    and hook; one line saying what it did. Never creates, deletes or backs up a file."""
    # A symlinked file (dotfiles) is written where it points, so the link stays.
    path = Path(os.path.realpath(os.path.expanduser(path)))
    try:
        data = json.loads(path.read_bytes())
    except FileNotFoundError:
        return f"{path}: missing, unchanged"
    except ValueError:
        return f"{path}: not valid JSON, unchanged"
    if not isinstance(data, dict) or not isinstance(data.get("hooks", {}), dict):
        return f"{path}: no \"hooks\" object, unchanged"
    removed = remove_old(data, url)
    if not removed:
        return f"{path}: no old hooks, unchanged"
    atomic_write_json(path, data, stat.S_IMODE(path.stat().st_mode), newline=True, indent=2)
    return f"{path}: removed {removed} old observe-only hook groups"
