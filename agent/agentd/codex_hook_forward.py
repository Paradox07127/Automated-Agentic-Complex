#!/usr/bin/env python3
"""Command hook handler for Claude Code: forward the hook JSON on stdin to agentd.

It adds `agentd_origin`, where the session runs, for the jump to it, and `agentd_started_at`, the time it started: hooks
can arrive out of order. It prints agentd's reply, which holds the approval card's decision, and exits 0; when agentd
cannot be reached it prints nothing, so the agent goes on as without the hook.
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request


def _tty():
    """The terminal device the agent runs in, e.g. /dev/ttys004, or None; not for Windows."""
    for fd in (0, 1, 2):
        try:
            path = os.ttyname(fd)
        except OSError:
            continue
        return None if path == "/dev/tty" else path
    # A hook's std fds are usually pipes; ps knows the agent's controlling tty.
    try:
        name = subprocess.run(["ps", "-o", "tty=", "-p", str(os.getppid())], capture_output=True, text=True,
                              timeout=0.2, encoding="utf-8").stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return "/dev/" + name if name.strip("?") else None


# origin field <- environment variable; bundle_id tells apart apps that all report TERM_PROGRAM=vscode.
ENV_FIELDS = (("entrypoint", "CLAUDE_CODE_ENTRYPOINT"), ("bundle_id", "__CFBundleIdentifier"),
              ("wezterm_pane", "WEZTERM_PANE"), ("kitty_window_id", "KITTY_WINDOW_ID"),
              ("kitty_listen_on", "KITTY_LISTEN_ON"))

# What the agent runs a hook command through on Windows; they exit with the hook, before any jump.
WINDOWS_SHELLS = frozenset(("cmd.exe", "conhost.exe", "powershell.exe", "pwsh.exe"))
# Apps a Windows session's window belongs to; the session's term_program names the one it runs in.
WINDOWS_HOSTS = frozenset(("code.exe", "code - insiders.exe", "cursor.exe", "windowsterminal.exe"))


def _windows_processes():
    """{pid: (parent pid, lower-case exe name)} of every process."""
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


def _windows_origin(parent):
    """(the pid the jump starts from, the WINDOWS_HOSTS exe it runs in or None). The pid is the agent CLI's: the first
    from parent up that is none of WINDOWS_SHELLS, parent when the walk finds none."""
    try:
        processes = _windows_processes()
    except OSError:
        return parent, None
    agent = parent
    for _ in range(64):  # a reused pid can make the parent links a loop
        if agent not in processes or processes[agent][1] not in WINDOWS_SHELLS:
            break
        agent = processes[agent][0]
    if agent not in processes or processes[agent][1] in WINDOWS_SHELLS:
        agent = parent
    pid, born = agent, _windows_started(agent)
    for _ in range(64):
        up = processes[pid][0] if pid in processes else None
        up_born = _windows_started(up) if up in processes else None
        # A parent that started after its child holds a reused pid.
        if born is None or up_born is None or up_born > born:
            break
        exe = processes[up][1]
        if exe not in WINDOWS_SHELLS:
            return agent, exe if exe in WINDOWS_HOSTS else None
        pid, born = up, up_born
    return agent, None


def origin():
    env, tmux = os.environ, os.environ.get("TMUX")
    # This hook script runs without agentd's imports, so it tests the OS itself instead of asking infra.platform.
    if os.name == "nt":
        tty, (pid, host) = None, _windows_origin(os.getppid())
    else:
        tty, pid, host = _tty(), os.getppid(), None
    if tmux:
        kind = "tmux"
    elif env.get("CLAUDE_CODE_ENTRYPOINT") == "claude-desktop":
        kind = "desktop"
    else:
        kind = "terminal" if tty or host else "unknown"
    # TERM_PROGRAM is "vscode" in VS Code and Cursor alike, unset in Windows Terminal and "tmux" inside tmux.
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


def forward(raw, url, token, timeout):
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {token}"}
    request = urllib.request.Request(url.rstrip("/") + "/hook/claude", data=raw, method="POST", headers=headers)
    # agentd is on this machine: a proxy of the environment must never see the hook's payload.
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout) as response:
        return response.read()


def main(argv=None, stdin=None, stdout=None):
    started = time.time()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:48800")
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--endpoint", choices=("/hook/claude",))  # every installed hook command carries it
    parser.add_argument("--timeout", type=float, default=3.0,
                        help="HTTP wait; keep below the hook's timeout in the Claude settings")
    args = parser.parse_args(argv)
    stdin = stdin or sys.stdin.buffer
    stdout = stdout or sys.stdout.buffer
    try:
        raw = stdin.read()
        with open(args.token_file, encoding="utf-8") as stream:
            token = stream.read().strip()
        stdout.write(forward(with_origin(raw, started), args.url, token, args.timeout))
        stdout.flush()
    except Exception:  # any failure leaves the agent as without the hook
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
