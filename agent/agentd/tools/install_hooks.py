#!/usr/bin/env python3
"""Add the agentd approval hook to the user-level Claude Code settings, or take it out.

The one hook is a synchronous Claude Code PermissionRequest hook: Claude waits for the desktop approval card.
Codex gets no hook; it asks for approvals in its own UI. Each run also removes the observe-only hooks earlier
versions of this tool wrote into both files. Only the hook groups this tool owns are added, replaced or removed;
everything else in the files stays.
"""
import argparse
import copy
import difflib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fsutil import atomic_write_json  # noqa: E402
from infra.paths import AGENTD_PORT, CLAUDE_SETTINGS, CODEX_HOME, CODEX_HOOKS, app_state_dir, hook_token  # noqa: E402
from sessions import old_hooks  # noqa: E402

FORWARDER = str(Path(__file__).resolve().parents[1] / "codex_hook_forward.py")
HTTP_TIMEOUT = "62"  # seconds the forwarder waits for agentd, which answers within its 60 s approval wait
HOOK_TIMEOUT = 65  # seconds Claude Code gives the hook, above HTTP_TIMEOUT


class Refused(Exception):
    """A file this tool will not change; then it writes nothing at all."""


def powershell_quote(s):
    return "'" + re.sub(f"([{old_hooks.PS_QUOTES}])", r"\1\1", s) + "'"


def hook_entry(args):
    """The approval hook in the shell Claude Code runs it with: sh -c on macOS. On Windows Claude Code runs Git Bash
    or, without it, PowerShell, so the entry pins PowerShell, where no MSYS path conversion rewrites /hook/claude."""
    quote = powershell_quote if old_hooks.WINDOWS else shlex.quote
    program = [args.hook_script] if args.hook_script else [args.python, args.forwarder]
    words = [*map(quote, program), "--endpoint", "/hook/claude", "--timeout", HTTP_TIMEOUT,
             "--url", quote(args.url), "--token-file", quote(args.token_file)]
    if old_hooks.WINDOWS:
        hook = {"type": "command", "command": " ".join(["&", *words]), "shell": "powershell"}
    else:
        hook = {"type": "command", "command": " ".join(words)}
    # Claude waits for the card; when the hook fails it goes on to its own permission dialog.
    return {**hook, "onFailure": "continue", "timeout": HOOK_TIMEOUT}


def is_ours(event, group, url):
    return old_hooks.is_old(group, url) or old_hooks.is_approval(event, group, url)


def load(path):
    """The file's JSON object, or None when the file is missing."""
    try:
        with open(path, encoding="utf-8") as stream:
            data = json.load(stream)
    except FileNotFoundError:
        return None
    except ValueError as e:
        raise Refused(f"{path}: not valid JSON ({e})")
    if not isinstance(data, dict) or not isinstance(data.get("hooks", {}), dict):
        raise Refused(f"{path}: expected an object with a \"hooks\" object")
    return data


def install(data, hook, url, path):
    """Our approval group on PermissionRequest, replacing ours there in place; our other groups go."""
    old_hooks.remove_groups(data, lambda event, group: old_hooks.is_old(group, url))
    groups = data.setdefault("hooks", {}).setdefault(old_hooks.APPROVAL_EVENT, [])
    if not isinstance(groups, list):
        raise Refused(f"{path}: hooks.{old_hooks.APPROVAL_EVENT} is not a list")
    mine = [i for i, g in enumerate(groups) if old_hooks.is_approval(old_hooks.APPROVAL_EVENT, g, url)]
    if not mine:
        groups.append({"hooks": [hook]})
        return
    groups[mine[0]] = {"hooks": [hook]}
    for i in reversed(mine[1:]):
        del groups[i]


def uninstall(data, url):
    """Removes our groups, then event lists and a hooks object that only became empty by that."""
    old_hooks.remove_groups(data, lambda event, group: is_ours(event, group, url))


def owned(data, url):
    hooks = (data or {}).get("hooks") or {}
    return {event: mine for event, groups in hooks.items() if isinstance(groups, list)
            for mine in [[g for g in groups if is_ours(event, g, url)]] if mine}


def report(path, before, after, url):
    """Unified diff of only our groups, then `+ <event>` for each group of ours added, `- <event>` for each removed,
    and their counts."""
    old, new = owned(before, url), owned(after, url)
    lines = list(difflib.unified_diff(json.dumps(old, indent=2).splitlines(), json.dumps(new, indent=2).splitlines(),
                                      str(path), str(path), lineterm=""))
    added = removed = 0
    for event in [*old, *(e for e in new if e not in old)]:
        was, now = old.get(event, []), new.get(event, [])
        gone, came = [g for g in was if g not in now], [g for g in now if g not in was]
        lines += [f"- {event}"] * len(gone) + [f"+ {event}"] * len(came)
        removed, added = removed + len(gone), added + len(came)
    print("\n".join([*lines, f"{path}: {added} added, {removed} removed"]) if lines else f"{path}: no change")


def write(path, data):
    """Replace path at once (temp file + rename) keeping its mode; a missing file is created 0600."""
    mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600
    atomic_write_json(path, data, mode, newline=True, indent=2)


def disconnect(path, url):
    """Remove this service's hooks: the approval hook and old observe-only ones.

    The UI supplies only a tool name; the server owns this path. A symlink stays a symlink.
    Return whether the approval hook is installed afterwards, never the file's other settings.
    """
    path = Path(path).expanduser().resolve()
    original = path.read_bytes() if path.exists() else None
    before = load(path)
    after = copy.deepcopy(before or {})
    uninstall(after, url)
    if after == (before or {}):
        return {"installed": False}
    # Refuse to overwrite settings another application edited during preparation.
    if path.read_bytes() != original:
        raise Refused("hook settings changed; retry after refreshing")
    if not after and path.name == "hooks.json":
        path.unlink()
    else:
        write(path, after)
    return {"installed": False}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--claude-settings", default=CLAUDE_SETTINGS)
    parser.add_argument("--codex-home", default=CODEX_HOME)
    parser.add_argument("--url", default=f"http://127.0.0.1:{AGENTD_PORT}")
    parser.add_argument("--token-file", default=str(hook_token(app_state_dir())))
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--forwarder", default=FORWARDER)
    parser.add_argument("--hook-script", help="the hook runs this agentic-complex-hook (.cmd on Windows) in place of "
                                              "--python and --forwarder")
    parser.add_argument("--target", choices=("both", "claude", "codex"), default="both")
    parser.add_argument("--dry-run", action="store_true", help="print what would change, write nothing")
    parser.add_argument("--uninstall", action="store_true", help="remove the hooks this tool added, old ones too")
    args = parser.parse_args(argv)
    # Hooks run in the agent's working directory.
    args.token_file = os.path.abspath(os.path.expanduser(args.token_file))
    args.forwarder = os.path.abspath(os.path.expanduser(args.forwarder))
    if Path(args.forwarder).name != "codex_hook_forward.py":
        parser.error("--forwarder must be a codex_hook_forward.py; ownership is recognised by that name")
    if args.hook_script:
        args.hook_script = os.path.abspath(os.path.expanduser(args.hook_script))
        name = Path(args.hook_script).name
        if (name.casefold() if old_hooks.WINDOWS else name) != old_hooks.hook_script_name():
            parser.error(f"--hook-script must be an {old_hooks.hook_script_name()}; ownership is recognised by that name")

    targets = (("claude", args.claude_settings), ("codex", os.path.join(args.codex_home, CODEX_HOOKS)))
    plans = []
    try:
        for name, path in targets:
            if args.target not in ("both", name):
                continue
            # A symlinked file (dotfiles) is written where it points, so the link stays.
            path = Path(os.path.realpath(os.path.expanduser(path)))
            if not path.parent.is_dir():
                print(f"{path}: {path.parent} does not exist, skipped")
                continue
            before = load(path)
            after = copy.deepcopy(before or {})
            if args.uninstall or name == "codex":
                uninstall(after, args.url)
            else:
                install(after, hook_entry(args), args.url, path)
            plans.append((name, path, before, after))
    except Refused as e:
        print(f"{e}; nothing changed", file=sys.stderr)
        return 2

    for name, path, before, after in plans:
        report(path, before, after, args.url)
        if args.dry_run or after == (before or {}):
            continue
        if name == "codex" and not after:
            path.unlink()
            print(f"removed {path}")
        else:
            write(path, after)
            print(f"wrote {path}")
    if args.dry_run:
        print("dry run: nothing written")
    return 0


if __name__ == "__main__":
    sys.exit(main())
