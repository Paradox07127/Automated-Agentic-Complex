#!/usr/bin/env python3
"""Command hook handler for Claude Code: forward the hook JSON on stdin to agentd.

It adds `agentd_origin`, where the session runs, for the jump to it, and `agentd_started_at`, the time it started: hooks
can arrive out of order. It prints agentd's reply, which holds the approval card's decision, and exits 0; when agentd
cannot be reached it prints nothing, so the agent goes on as without the hook.
"""
import argparse
import http.client
import json
import os
import sys
import time
from urllib.parse import urlsplit


WINDOWS_SHELLS = frozenset(("cmd.exe", "conhost.exe", "powershell.exe", "pwsh.exe"))
WINDOWS_HOSTS = frozenset(("code.exe", "code - insiders.exe", "cursor.exe", "windowsterminal.exe"))


def _windows_processes():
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
    """FILETIME units; None when the process cannot be opened."""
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
    # This hook script runs without agentd's imports, so it tests the OS itself instead of asking infra.platform.
    pid, host = _windows_origin(os.getppid()) if os.name == "nt" else (os.getppid(), None)
    entrypoint, bundle_id = (os.environ.get(name) or None for name in ("CLAUDE_CODE_ENTRYPOINT", "__CFBundleIdentifier"))
    # TERM_PROGRAM is "vscode" in VS Code and Cursor alike, unset in Windows Terminal and "tmux" inside tmux.
    program = host or os.environ.get("TERM_PROGRAM") or None
    kind = "desktop" if entrypoint == "claude-desktop" else "terminal" if program or bundle_id else "unknown"
    return {"kind": kind, "term_program": program, "pid": pid, "entrypoint": entrypoint, "bundle_id": bundle_id}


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
    # Connect directly to agentd. Its local HTTP requests need neither an environment proxy nor a
    # new TLS context, which reads the Windows certificate store on every hook invocation.
    target = urlsplit(url)
    connect = {"http": http.client.HTTPConnection, "https": http.client.HTTPSConnection}[target.scheme]
    connection = connect(target.hostname, target.port, timeout=timeout)
    try:
        connection.request("POST", target.path.rstrip("/") + "/hook/claude", raw, headers)
        with connection.getresponse() as response:
            return response.read() if 200 <= response.status < 300 else b""
    finally:
        connection.close()


def main(argv=None, stdin=None, stdout=None):
    if "AGENTIC_COMPLEX_OWN_RUN" in os.environ:  # of her chat or task, whose requests agentd asks about itself
        return 0
    started = time.time()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:48800")
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--endpoint", choices=("/hook/claude",))
    parser.add_argument("--timeout", type=float, default=3.0,
                        help="HTTP wait; keep below the hook's timeout in the Claude settings")
    stdin = stdin or sys.stdin.buffer
    stdout = stdout or sys.stdout.buffer
    try:
        args = parser.parse_args(argv)
        raw = stdin.read()
        with open(args.token_file, encoding="utf-8") as stream:
            token = stream.read().strip()
        stdout.write(forward(with_origin(raw, started), args.url, token, args.timeout))
        stdout.flush()
    # Any failure leaves the agent as without the hook. argparse exits with 2, which Claude Code takes as a refusal.
    except (Exception, SystemExit):
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
