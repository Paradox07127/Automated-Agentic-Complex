"""Standard library and infra.platform only: tools/install_hooks.py runs it with the user's Python."""
import re
import shlex

from infra.platform import HOOK_SHELL

WINDOWS = HOOK_SHELL == "powershell"
PS_QUOTES = "'‘’‚‛"  # PowerShell ends a single-quoted string at any of these
APPROVAL_EVENT = "PermissionRequest"
ENDPOINT = "/hook/claude"
FORWARDER_NAME = "codex_hook_forward.py"


def hook_script_name():
    return "agentic-complex-hook.cmd" if WINDOWS else "agentic-complex-hook"


def windows_words(command):
    words = []
    for m in re.finditer(f"""[{PS_QUOTES}]((?:[^{PS_QUOTES}]|[{PS_QUOTES}]{{2}})*)[{PS_QUOTES}]|"([^"]*)"|(\\S+)""",
                         command):
        single, double, bare = m.groups()
        words.append(re.sub(f"([{PS_QUOTES}])[{PS_QUOTES}]", r"\1", single) if single is not None
                     else double if double is not None else bare)
    return words


def is_approval(group, url):
    hooks = group.get("hooks") if isinstance(group, dict) else None
    if not isinstance(hooks, list) or len(hooks) != 1 or not isinstance(hooks[0], dict):
        return False
    command = hooks[0].get("command")
    if hooks[0].get("type") != "command" or not isinstance(command, str):
        return False
    if WINDOWS:
        words = windows_words(command)
        paths = [word.replace("\\", "/").casefold() for word in words]
        program = paths[1:2] if paths[:1] == ["&"] else paths[:1]
    else:
        try:
            words = shlex.split(command)
        except ValueError:
            return False
        paths, program = words, words[:1]
    forwards = any(path.endswith("/" + FORWARDER_NAME) for path in paths) or (
        bool(program) and program[0].endswith("/" + hook_script_name()))
    pairs = [words[i:i + 2] for i in range(len(words) - 1)]
    return forwards and ["--url", url] in pairs and ["--endpoint", ENDPOINT] in pairs


def groups(data):
    value = (data or {}).get("hooks", {}).get(APPROVAL_EVENT)
    return value if isinstance(value, list) else []


def remove_groups(data, url):
    before = groups(data)
    kept = [g for g in before if not is_approval(g, url)]
    if len(kept) == len(before):
        return
    if kept:
        data["hooks"][APPROVAL_EVENT] = kept
    else:
        del data["hooks"][APPROVAL_EVENT]
        if not data["hooks"]:
            del data["hooks"]


def approval_installed(data, url):
    return any(is_approval(g, url) for g in groups(data))

