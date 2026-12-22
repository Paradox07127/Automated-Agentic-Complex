#!/usr/bin/env python3
"""Command hook handler for Claude Code: forward the hook JSON on stdin to agentd.

It adds `agentd_origin` (where the session runs, for the jump to it) from this process's env and tty, and
`agentd_started_at`, the time it started: hooks can arrive out of order.
It prints agentd's reply, which holds the approval card's decision, and exits 0; when agentd cannot be reached
it prints nothing, so the agent goes on as without the hook.
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request


def _tty():
    """The terminal device the agent runs in, e.g. /dev/ttys004, or None. Not for Windows, which has no tty devices,
    os.ttyname or ps: origin does not call it there."""
    # Hooks get the JSON on a pipe, so the std fds are usually not the terminal; the agent's
    # controlling tty comes from ps. ttyname of /dev/tty itself only returns "/dev/tty".
    for fd in (0, 1, 2):
        try:
            if os.isatty(fd):
                return _device(os.ttyname(fd))
        except OSError:
            pass
    try:
        name = subprocess.run(["ps", "-o", "tty=", "-p", str(os.getppid())], capture_output=True, text=True,
                              timeout=0.2, encoding="utf-8").stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return _device("/dev/" + name) if name and name.strip("?") else None


def _device(path):
    return None if path == "/dev/tty" else path


# origin field <- environment variable; bundle_id tells apart apps that all report TERM_PROGRAM=vscode.
ENV_FIELDS = (("entrypoint", "CLAUDE_CODE_ENTRYPOINT"), ("bundle_id", "__CFBundleIdentifier"),
              ("wezterm_pane", "WEZTERM_PANE"), ("kitty_window_id", "KITTY_WINDOW_ID"),
              ("kitty_listen_on", "KITTY_LISTEN_ON"))


# What the agent runs a hook command through on Windows; they exit with the hook, before any jump.
WINDOWS_SHELLS = frozenset(("cmd.exe", "conhost.exe", "powershell.exe", "pwsh.exe"))


def _windows_processes():
    """{pid: (parent pid, lower-case exe name)} of every process, from a Toolhelp32 snapshot."""
    import ctypes
    from ctypes import wintypes

    class Entry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", wintypes.LONG), ("dwFlags", wintypes.DWORD),
                    ("szExeFile", wintypes.WCHAR * 260)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.CreateToolhelp32Snapshot.argtypes = (wintypes.DWORD, wintypes.DWORD)
    for name in ("Process32FirstW", "Process32NextW"):
        getattr(kernel32, name).argtypes = (wintypes.HANDLE, ctypes.POINTER(Entry))
        getattr(kernel32, name).restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)  # TH32CS_SNAPPROCESS
    if snapshot in (None, ctypes.c_void_p(-1).value):
        raise OSError(ctypes.get_last_error(), "CreateToolhelp32Snapshot failed")
    processes, entry = {}, Entry()
    entry.dwSize = ctypes.sizeof(Entry)
    try:
        more = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while more:
            processes[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile.lower())
            more = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return processes


def _agent_pid(processes=None):
    """The pid the jump starts from: the parent, on Windows its first ancestor that is none of WINDOWS_SHELLS (the agent
    CLI); the parent when the walk finds none."""
    parent = os.getppid()
    if os.name != "nt":
        return parent
    try:
        processes = _windows_processes() if processes is None else processes
    except OSError:
        return parent
    pid = parent
    for _ in range(64):  # a reused pid can make the parent links a loop
        if pid not in processes:
            break
        up, exe = processes[pid]
        if exe not in WINDOWS_SHELLS:
            return pid
        pid = up
    return parent


# Apps a Windows session's window belongs to, by exe name; the session's term_program names the one it runs in.
WINDOWS_HOSTS = frozenset(("code.exe", "code - insiders.exe", "cursor.exe", "windowsterminal.exe"))


def _windows_started(pid):
    """When process pid started, in FILETIME units, or None when it cannot be opened."""
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel32.GetProcessTimes.argtypes = (wintypes.HANDLE,) + (ctypes.POINTER(wintypes.FILETIME),) * 4
    kernel32.GetProcessTimes.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    times = [wintypes.FILETIME() for _ in range(4)]
    try:
        if not kernel32.GetProcessTimes(handle, *(ctypes.byref(t) for t in times)):
            return None
    finally:
        kernel32.CloseHandle(handle)
    return times[0].dwHighDateTime << 32 | times[0].dwLowDateTime


def _windows_host(pid, processes=None, started=_windows_started):
    """The WINDOWS_HOSTS exe the agent pid runs in: its nearest ancestor past WINDOWS_SHELLS, else None. A parent that
    started after its child holds a reused pid, so the walk ends there without a host."""
    try:
        processes = _windows_processes() if processes is None else processes
    except OSError:
        return None
    born = started(pid)
    for _ in range(64):
        if pid not in processes or born is None:
            return None
        up = processes[pid][0]
        up_born = started(up) if up in processes else None
        if up_born is None or up_born > born:
            return None
        exe = processes[up][1]
        if exe not in WINDOWS_SHELLS:
            return exe if exe in WINDOWS_HOSTS else None
        pid, born = up, up_born
    return None


def origin(env=None):
    env = os.environ if env is None else env
    # This hook script runs without agentd's imports, so it tests the OS itself instead of asking infra.platform.
    windows = os.name == "nt"
    tty, tmux, pid = None if windows else _tty(), env.get("TMUX") or None, _agent_pid()
    # TERM_PROGRAM is "vscode" in VS Code and Cursor alike and unset in Windows Terminal; the process tree tells them apart.
    host = _windows_host(pid) if windows else None
    if tmux:
        kind = "tmux"
    elif env.get("CLAUDE_CODE_ENTRYPOINT") == "claude-desktop":
        kind = "desktop"
    else:
        kind = "terminal" if tty or host else "unknown"
    # Inside tmux TERM_PROGRAM is "tmux"; finding the outer terminal is left to the shell.
    return {"kind": kind, "term_program": host or env.get("TERM_PROGRAM") or None, "tty": tty,
            "tmux_pane": env.get("TMUX_PANE") or None, "tmux_socket": tmux.split(",")[0] if tmux else None,
            "pid": pid, **{field: env.get(var) or None for field, var in ENV_FIELDS}}


def with_origin(raw, started):
    try:
        payload = json.loads(raw)
    except ValueError:
        return raw
    if not isinstance(payload, dict):
        return raw
    return json.dumps({**payload, "agentd_origin": origin(), "agentd_started_at": started}).encode()


def forward(raw, url, token, timeout, endpoint="/hook/claude"):
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {token}"}
    request = urllib.request.Request(url.rstrip("/") + endpoint, data=raw, method="POST", headers=headers)
    # agentd is on this machine: a proxy of the environment must never see the hook's payload.
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout) as response:
        return response.read()


def main(argv=None, stdin=None, stdout=None):
    started = time.time()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:48800")
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--endpoint", default="/hook/claude", choices=("/hook/claude",))
    parser.add_argument("--timeout", type=float, default=3.0,
                        help="HTTP wait; keep below the hook's timeout in the Claude settings")
    args = parser.parse_args(argv)
    stdin = stdin or sys.stdin.buffer
    stdout = stdout or sys.stdout.buffer
    try:
        raw = stdin.read()
        with open(args.token_file, encoding="utf-8") as stream:
            token = stream.read().strip()
        stdout.write(forward(with_origin(raw, started), args.url, token, args.timeout, args.endpoint))
        stdout.flush()
    except Exception:  # any failure leaves the agent as without the hook
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
