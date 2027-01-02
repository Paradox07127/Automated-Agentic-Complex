r"""What a caller must know of the functions posix.py and windows.py each implement:

make_private_dir     refuses a symlink; PermissionError when it is not the user's.
open_private_file    follows no symlink; mode 0600 when created; never inherited.
lock_file            BlockingIOError, without blocking, when another open file holds it; closing the file releases it.
track_group          call right after starting a child with new_group_options(); signal_group then ends its whole tree, and the
                     tree ends with agentd, however that ends, until release_group.
start_group          subprocess.Popen of a child that is tracked before it runs.
end_group            ends the whole tree, by force after grace seconds.
watch_parent         calls stop, once, when process pid ends, on Windows also when a pipe on stdin does. A pid that is already gone:
                     on POSIX stop at once, on Windows this process exits 0.
serve_ipc            for the current user only; needs the ProactorEventLoop on Windows.
connect_ipc          one thread may wait in readline while others write.
connect_ipc_until    recv returns b"" once the other end closes; socket.timeout at time.monotonic() == deadline.
lower_priority       of this process, for work that must not slow what the user sees.
own_memory           in bytes, with what the system compressed or moved to disk.
"""
from contextlib import suppress
import ntpath
import os
from pathlib import Path
import platform
import re
import shlex
import shutil
import subprocess
import sys
import time

USER_MACHINE = "the user's computer" if sys.platform == "win32" else "the user's Mac"
OS_NAME = "windows" if sys.platform == "win32" else "macos"
SHORTCUT_MODIFIER = "ctrl" if sys.platform == "win32" else "cmd"
COMPONENT_PLATFORM = {("darwin", "arm64"): "macos-arm64", ("win32", "amd64"): "windows-x64",
                      ("win32", "x86_64"): "windows-x64"}.get((sys.platform, platform.machine().lower()))
_MAC_MAJOR = platform.mac_ver()[0].split(".")[0] if sys.platform == "darwin" else ""
USES_SENSEVOICE = sys.platform != "darwin" or not _MAC_MAJOR.isdigit() or int(_MAC_MAJOR) < 26
CARD_MEMORY = sys.platform == "win32"  # a model runs in the memory of a graphics card, not in the computer's
MODEL_MEMORY = "win_vram_gib" if sys.platform == "win32" else "mac_ram_gib"
NODE_EXE = "node.exe" if sys.platform == "win32" else "bin/node"
PROGRAM_DIR_VARS = ("ProgramFiles", "ProgramFiles(x86)") if sys.platform == "win32" else ()
HOOK_SHELL = "powershell" if sys.platform == "win32" else "sh"
CODEX_SHELL_POSIX = sys.platform != "win32"  # False: PowerShell or cmd, where a backslash is no escape
PIPE_PREFIX = "\\\\.\\pipe\\"


def windows_long_path(path):
    """Extended-length form: past MAX_PATH without the system's long-path switch. A prefixed path stays."""
    text = os.fspath(path)
    if text.startswith(("\\\\?\\", "\\\\.\\")):
        return text
    text = ntpath.abspath(text)
    return "\\\\?\\UNC\\" + text[2:] if text.startswith("\\\\") else "\\\\?\\" + text


def windows_plain_path(path):
    text = os.fspath(path)
    if text.startswith("\\\\?\\UNC\\"):
        return "\\\\" + text[8:]
    return text[4:] if text.startswith("\\\\?\\") else text


LONG_PREFIX = re.compile(r"(\\\\?)\1\?\1(UNC\1)?")


_WINDOWS_ROOT = re.compile(r"[\\/]{1,2}[?.][\\/](?:unc[\\/][^\\/:]*[\\/][^\\/:]*|[a-z]:)?|[\\/]{2}[^\\/:]+[\\/][^\\/:]*|[a-z]:",
                           re.IGNORECASE)


def windows_name_alias(path):
    """Drops the trailing dots and spaces Windows drops; None for an NTFS stream (.env::$DATA is .env itself)."""
    text = os.fspath(path)
    root = _WINDOWS_ROOT.match(text)
    start = root.end() if root else 0
    if ":" in text[start:]:
        return None
    # A name of dots and spaces alone stays: dropping it would let a ".." after it climb out of the folder before it.
    parts = re.split(r"([\\/])", text[start:])
    return text[:start] + "".join(part.rstrip(". ") or part for part in parts)


def windows_batch_line(argv):
    """cmd.exe reads & ^ < > | as text inside quotes; %%cd:~,% expands to nothing and leaves the next % alone."""
    if any(c in arg for arg in argv for c in "\r\n"):
        raise ValueError("a line break in an argument of a command script")

    def quote(arg):
        doubled = re.sub(r'(\\*)("|\Z)', lambda m: m[1] * 2 + m[2] * 2, arg)
        return '"' + doubled.replace("%", "%%cd:~,%") + '"'
    shell = ntpath.join(os.environ["SystemRoot"], "System32", "cmd.exe")
    return f'"{shell}" /e:ON /v:OFF /d /c "{" ".join(map(quote, argv))}"'


if sys.platform == "win32":
    from infra.platform.windows import (acp_search_dirs as _acp_search_dirs, child_environment, clone_file, connect_ipc,
                                        connect_ipc_until, connect_tcp, end_group, font_folders, held_open, interrupt_socket,
                                        launch_desktop_app, lock_file, lower_priority, machine_memory, make_private_dir,
                                        make_private_tree, new_group_options, open_private_file, own_memory,
                                        owned_by_current_user, port_program, private_mode, release_group, secret_store,
                                        serve_ipc, set_private_mode, signal_group, start_group, start_menu_app_ids,
                                        store_app_data_dirs, store_app_folders, sync_directory, track_group, unlock_file,
                                        user_app_dir, watch_parent, windows_desktop_app_dirs)

    long_path, plain_path, name_alias = windows_long_path, windows_plain_path, windows_name_alias

    def plain_text(text): return LONG_PREFIX.sub(lambda m: m.group(1) * 2 if m.group(2) else "", text)

    def cli_command(argv):
        argv = [shutil.which(argv[0]) or argv[0], *argv[1:]]
        return windows_batch_line(argv) if argv[0].lower().endswith((".cmd", ".bat")) else argv

    def shell_quote(arg): return f'"{arg}"' if set(arg) & set(" \t&()^;,=") else arg

    def reread_timezone(): pass

    def private_ipc_endpoint(path):
        name = path[len(PIPE_PREFIX):]
        return (path[:len(PIPE_PREFIX)].lower() == PIPE_PREFIX and bool(name) and "\\" not in name and "\0" not in path
                and len(path) <= 256)

    def agent_cli_dirs():
        home = Path.home()
        appdata, local = Path(os.environ["APPDATA"]), Path(os.environ["LOCALAPPDATA"])
        pnpm = Path(os.environ["PNPM_HOME"]) if os.environ.get("PNPM_HOME") else local / "pnpm"
        volta = Path(os.environ["VOLTA_HOME"]) / "bin" if os.environ.get("VOLTA_HOME") else local / "Volta/bin"
        bun = Path(os.environ["BUN_INSTALL"]) / "bin" if os.environ.get("BUN_INSTALL") else home / ".bun/bin"
        cargo = Path(os.environ["CARGO_HOME"]) / "bin" if os.environ.get("CARGO_HOME") else home / ".cargo/bin"
        scoop = Path(os.environ["SCOOP"]) if os.environ.get("SCOOP") else home / "scoop"
        choco = (Path(os.environ["ChocolateyInstall"]) / "bin" if os.environ.get("ChocolateyInstall")
                 else Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "chocolatey/bin")
        native = [
            (home / ".local/bin", ".exe"),
            (local / "Programs/OpenAI/Codex/bin", ".exe"),
            (local / "Microsoft/WinGet/Links", ".exe"),
            (scoop / "shims", ".exe"),
            (scoop / "shims", ".cmd"),
            (choco, ".exe"),
            (choco, ".cmd"),
            (volta, ".exe"),
            (bun, ".exe"),
            (cargo, ".exe"),
        ]
        managers = [
            (appdata / "npm", ".cmd"),
            (pnpm, ".cmd"),
            (local / "Yarn/bin", ".cmd"),
        ]
        if nvm_symlink := os.environ.get("NVM_SYMLINK"):
            managers.append((Path(nvm_symlink), ".cmd"))
        nvm_home = Path(os.environ["NVM_HOME"]) if os.environ.get("NVM_HOME") else appdata / "nvm"
        with suppress(OSError):
            managers.extend((folder, ".cmd") for folder in sorted(nvm_home.glob("v*"), reverse=True) if folder.is_dir())
        fnm_dir = Path(os.environ["FNM_DIR"]) if os.environ.get("FNM_DIR") else appdata / "fnm"
        with suppress(OSError):
            managers.extend((folder, ".cmd") for folder in sorted(fnm_dir.glob("node-versions/*/installation"), reverse=True)
                            if folder.is_dir())
        return native, managers
else:
    from infra.platform.posix import (acp_search_dirs as _acp_search_dirs, child_environment, clone_file, connect_ipc,
                                      connect_ipc_until, connect_tcp, end_group, font_folders, held_open, interrupt_socket,
                                      launch_desktop_app, lock_file, lower_priority, machine_memory, make_private_dir,
                                      make_private_tree, new_group_options, open_private_file, own_memory,
                                      owned_by_current_user, port_program, private_ipc_endpoint, private_mode, release_group,
                                      secret_store, serve_ipc, set_private_mode, signal_group, start_group, start_menu_app_ids,
                                      store_app_data_dirs, store_app_folders, sync_directory, track_group, unlock_file,
                                      user_app_dir, watch_parent, windows_desktop_app_dirs)

    long_path = plain_path = name_alias = os.fspath
    shell_quote, reread_timezone = shlex.quote, time.tzset

    def plain_text(text): return text

    def cli_command(argv): return argv

    def agent_cli_dirs():
        return [(Path.home() / ".local/bin", "")], [(Path("/opt/homebrew/bin"), ""), (Path("/usr/local/bin"), "")]


def acp_search_dirs():
    native, managers = agent_cli_dirs()
    return _acp_search_dirs([directory for directory, _ in managers + native])


def desktop_agent_clis():
    """Only the command-line engines shipped by desktop apps, never their GUI launchers."""
    claude_roots = [user_app_dir("~/Library/Application Support/Claude", "Claude")]
    if OS_NAME == "windows":
        for root in store_app_folders("OpenAI.Codex_"):
            yield "codex", Path(root) / "app/resources/codex.exe"
        for root in windows_desktop_app_dirs(display_names=("Codex",), exe_name="Codex.exe",
                                             default_relpaths=(Path("Programs/Codex"),)):
            yield "codex", root / "resources/codex.exe"
            yield "codex", root / "app/resources/codex.exe"
        claude_roots.extend(store_app_data_dirs(("Claude_", "Anthropic.Claude_"), Path("LocalCache/Roaming/Claude")))
        patterns = ("claude-code/*/*/claude.exe", "claude-code/*/claude.exe")
    else:
        for directory in (Path("/Applications"), Path.home() / "Applications"):
            yield "codex", directory / "Codex.app/Contents/Resources/codex"
            yield "codex", directory / "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
        patterns = ("claude-code-fixed/*/claude.app/Contents/MacOS/claude",
                    "claude-code/*/claude.app/Contents/MacOS/claude", "claude-code/*/claude")
    # Desktop can leave previous builds in place. Probe only the most recently updated executable.
    builds = {}
    for claude in claude_roots:
        for pattern in patterns:
            with suppress(OSError):
                for path in claude.glob(pattern):
                    with suppress(OSError):
                        if path.is_file() and os.access(path, os.X_OK):
                            builds[path] = path.stat().st_mtime_ns
    if builds:
        yield "claude", max(builds, key=builds.get)


def run_tree(argv, timeout, **options):
    """subprocess.run whose timeout ends the child's whole tree: an npm shim's node keeps the pipes open."""
    with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **options,
                          **new_group_options()) as proc:
        try:
            track_group(proc)
            out, err = proc.communicate(timeout=timeout)
        except BaseException:
            # Leaving the with block waits for the child, so it ends first.
            with suppress(OSError):
                signal_group(proc, force=True)
            proc.kill()
            raise
        finally:
            release_group(proc)
    return subprocess.CompletedProcess(argv, proc.returncode, out, err)
