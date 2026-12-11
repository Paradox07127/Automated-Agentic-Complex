"""Our approval hook group in the Claude Code settings: the one tools/install_hooks.py writes on PermissionRequest.

Standard library and infra.platform only: tools/install_hooks.py runs it with the user's Python.
"""
import re
import shlex

from infra.platform import HOOK_SHELL

WINDOWS = HOOK_SHELL == "powershell"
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


def is_approval(event, group, url):
    """Our approval group: on PermissionRequest, posting to /hook/claude."""
    words = _words(group, url)
    return (event == APPROVAL_EVENT and words is not None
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


def approval_installed(data, url):
    hooks = (data or {}).get("hooks") or {}
    return any(is_approval(event, g, url) for event, groups in hooks.items() if isinstance(groups, list)
               for g in groups)

