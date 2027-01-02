"""What differs from POSIX:
- lock_file's lock is mandatory: no other handle can read or write the locked byte.
- File modes mean nothing: make_private_dir's DACL, which what is created inside inherits, keeps other users out.
- track_group puts a child in its Job Object right after it starts, so a grandchild it starts before that escapes;
  start_group's child runs nothing before.
- sync_directory does nothing: os.open cannot open a directory, and NTFS journals the rename itself.
- A pipe is opened for overlapped I/O: on a synchronous handle a pending read would block every write.
"""
import _winapi
import asyncio
from asyncio import windows_events, windows_utils
import base64
from contextlib import suppress
import ctypes
from ctypes import wintypes
import errno
import functools
import hashlib
import ipaddress
import logging
import math
import msvcrt
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import subprocess
import sys
import threading
import time
import warnings
import winreg

from infra.platform._common import _declare, _unavailable

_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
_ntdll = ctypes.WinDLL("ntdll")

LOCKFILE_FAIL_IMMEDIATELY, LOCKFILE_EXCLUSIVE_LOCK, ERROR_LOCK_VIOLATION = 0x1, 0x2, 33
ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, FILE_SHARE_ALL = 5, 32, 7
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 0x2000, 9
PROCESS_TERMINATE, PROCESS_SET_QUOTA, SYNCHRONIZE, WAIT_OBJECT_0 = 0x0001, 0x0100, 0x00100000, 0
PROCESS_QUERY_LIMITED_INFORMATION, INFINITE = 0x1000, 0xFFFFFFFF
TOKEN_QUERY, TOKEN_USER = 0x0008, 1
DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, SDDL_REVISION_1 = 0x4, 0x80000000, 1
PIPE_ACCESS_DUPLEX, FILE_FLAG_OVERLAPPED, FILE_FLAG_FIRST_PIPE_INSTANCE = 0x3, 0x40000000, 0x00080000
PIPE_REJECT_REMOTE_CLIENTS, PIPE_UNLIMITED_INSTANCES, PIPE_BUFFER = 0x8, 255, 65536
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
TCP_NOSYNRETRIES = 9  # ws2ipdef.h
CREATE_SUSPENDED = 0x00000004
STDIN_POLL_S = 0.1
PIPE_BUSY_WAIT_S = 30.0
KEEP = ("SystemRoot", "SYSTEMDRIVE", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "COMSPEC")


class _Overlapped(ctypes.Structure):
    _fields_ = [("Internal", ctypes.c_size_t), ("InternalHigh", ctypes.c_size_t), ("Offset", wintypes.DWORD),
                ("OffsetHigh", wintypes.DWORD), ("hEvent", wintypes.HANDLE)]


class _BasicLimit(ctypes.Structure):
    _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]


class _ExtendedLimit(ctypes.Structure):
    _fields_ = [("BasicLimitInformation", _BasicLimit), ("IoInfo", ctypes.c_uint64 * 6),
                ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]


class _SecurityAttributes(ctypes.Structure):
    _fields_ = [("nLength", wintypes.DWORD), ("lpSecurityDescriptor", ctypes.c_void_p),
                ("bInheritHandle", wintypes.BOOL)]


class _MemoryStatus(ctypes.Structure):
    _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD), ("ullTotalPhys", ctypes.c_uint64),
                ("rest", ctypes.c_uint64 * 6)]


class _MemoryCounters(ctypes.Structure):
    # PROCESS_MEMORY_COUNTERS_EX
    _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD), ("sizes", ctypes.c_size_t * 8),
                ("PrivateUsage", ctypes.c_size_t)]


class _Blob(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]


_declare(_kernel32.LockFileEx, wintypes.BOOL, wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
         wintypes.DWORD, ctypes.POINTER(_Overlapped))
_declare(_kernel32.UnlockFileEx, wintypes.BOOL, wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
         ctypes.POINTER(_Overlapped))
_declare(_kernel32.CreateJobObjectW, wintypes.HANDLE, ctypes.c_void_p, wintypes.LPCWSTR)
_declare(_kernel32.SetInformationJobObject, wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
_declare(_kernel32.OpenProcess, wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
_declare(_kernel32.QueryFullProcessImageNameW, wintypes.BOOL, wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
         ctypes.POINTER(wintypes.DWORD))
_declare(_kernel32.AssignProcessToJobObject, wintypes.BOOL, wintypes.HANDLE, wintypes.HANDLE)
_declare(_kernel32.TerminateJobObject, wintypes.BOOL, wintypes.HANDLE, wintypes.UINT)
_declare(_kernel32.WaitForSingleObject, wintypes.DWORD, wintypes.HANDLE, wintypes.DWORD)
_declare(_kernel32.CloseHandle, wintypes.BOOL, wintypes.HANDLE)
_declare(_kernel32.GetCurrentProcess, wintypes.HANDLE)
_declare(_kernel32.GetProcessTimes, wintypes.BOOL, wintypes.HANDLE, *[ctypes.POINTER(wintypes.FILETIME)] * 4)
_declare(_ntdll.NtResumeProcess, wintypes.LONG, wintypes.HANDLE)
_declare(_kernel32.CreateNamedPipeW, wintypes.HANDLE, wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
         wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(_SecurityAttributes))
_declare(_kernel32.LocalFree, ctypes.c_void_p, ctypes.c_void_p)
_declare(_kernel32.GlobalMemoryStatusEx, wintypes.BOOL, ctypes.POINTER(_MemoryStatus))
_declare(_kernel32.K32GetProcessMemoryInfo, wintypes.BOOL, wintypes.HANDLE, ctypes.POINTER(_MemoryCounters), wintypes.DWORD)
_declare(_advapi32.OpenProcessToken, wintypes.BOOL, wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE))
_declare(_advapi32.GetTokenInformation, wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
         ctypes.POINTER(wintypes.DWORD))
_declare(_advapi32.ConvertSidToStringSidW, wintypes.BOOL, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))
_declare(_advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW, wintypes.BOOL, wintypes.LPCWSTR, wintypes.DWORD,
         ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p)
_declare(_advapi32.SetFileSecurityW, wintypes.BOOL, wintypes.LPCWSTR, wintypes.DWORD, ctypes.c_void_p)

_jobs = {}
_jobs_lock = threading.Lock()


def _check(ok):
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())


def _handle(file):
    return msvcrt.get_osfhandle(file if isinstance(file, int) else file.fileno())


def lock_file(file, blocking=True):
    flags = LOCKFILE_EXCLUSIVE_LOCK if blocking else LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY
    if not _kernel32.LockFileEx(_handle(file), flags, 0, 1, 0, ctypes.byref(_Overlapped())):
        code = ctypes.get_last_error()
        if code == ERROR_LOCK_VIOLATION:
            raise BlockingIOError(errno.EAGAIN, "the file is locked by another open file")
        raise ctypes.WinError(code)


def unlock_file(file):
    _check(_kernel32.UnlockFileEx(_handle(file), 0, 1, 0, ctypes.byref(_Overlapped())))


@functools.cache
def _user_sid():
    token = wintypes.HANDLE()
    _check(_advapi32.OpenProcessToken(_kernel32.GetCurrentProcess(), TOKEN_QUERY, ctypes.byref(token)))
    try:
        size = wintypes.DWORD()
        _advapi32.GetTokenInformation(token, TOKEN_USER, None, 0, ctypes.byref(size))
        buffer = ctypes.create_string_buffer(size.value)
        _check(_advapi32.GetTokenInformation(token, TOKEN_USER, buffer, size, ctypes.byref(size)))
        text = ctypes.c_void_p()
        # TOKEN_USER starts with the PSID.
        _check(_advapi32.ConvertSidToStringSidW(ctypes.c_void_p.from_buffer(buffer).value, ctypes.byref(text)))
        try:
            return ctypes.wstring_at(text.value)
        finally:
            _kernel32.LocalFree(text)
    finally:
        _kernel32.CloseHandle(token)


def _refuse_reparse_point(path):
    if os.lstat(path).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise OSError(errno.ELOOP, "a symlink or junction", str(path))


def _restrict(path, inherit):
    descriptor = ctypes.c_void_p()
    _check(_advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        f"D:P(A;{'OICI' if inherit else ''};FA;;;{_user_sid()})", SDDL_REVISION_1, ctypes.byref(descriptor), None))
    try:
        _check(_advapi32.SetFileSecurityW(str(path), DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                                          descriptor))
    finally:
        _kernel32.LocalFree(descriptor)


def make_private_dir(path):
    os.makedirs(path, exist_ok=True)
    _refuse_reparse_point(path)
    _restrict(path, True)


def make_private_tree(path):
    _refuse_reparse_point(path)
    _restrict(path, True)
    for root, directories, files in os.walk(path, followlinks=False):
        for name in directories + files:
            child = os.path.join(root, name)
            attributes = os.lstat(child).st_file_attributes
            if not attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                _restrict(child, bool(attributes & stat.FILE_ATTRIBUTE_DIRECTORY))
            elif name in directories:
                directories.remove(name)  # os.walk goes into a junction even with followlinks=False


def open_private_file(path, flags):
    try:
        _refuse_reparse_point(path)
    except FileNotFoundError:
        pass
    return os.open(path, flags | os.O_NOINHERIT | os.O_BINARY, 0o600)


def owned_by_current_user(info):
    return True


def private_mode(info):
    return True


def set_private_mode(fd, mode):
    pass


def sync_directory(path):
    pass


def held_open(error):
    """Whether the PermissionError came of a file another process has open, not of rights the user lacks."""
    if error.winerror is not None:
        # A folder with an open file in it does not move: ERROR_ACCESS_DENIED, of a move alone.
        return error.winerror in (ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION) or error.winerror == ERROR_ACCESS_DENIED and error.filename2 is not None
    if error.filename is None:
        return False
    # open() gives the same errno for both, and does not say whether it was to read or to write.
    for access in (_winapi.GENERIC_READ, _winapi.GENERIC_WRITE):
        try:
            _winapi.CloseHandle(_winapi.CreateFile(os.fspath(error.filename), access, FILE_SHARE_ALL, 0, _winapi.OPEN_EXISTING, 0, 0))
        except OSError as refused:
            if refused.winerror == ERROR_SHARING_VIOLATION:
                return True
    return False


def new_group_options():
    return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW}


def track_group(proc):
    if proc in _jobs:  # by start_group
        return
    job = _kernel32.CreateJobObjectW(None, None)
    _check(job)
    try:
        info = _ExtendedLimit()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        _check(_kernel32.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ctypes.byref(info),
                                                 ctypes.sizeof(info)))
        process = _kernel32.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA | SYNCHRONIZE, False, proc.pid)
        _check(process)
        try:
            if not _kernel32.AssignProcessToJobObject(job, process):
                error = ctypes.WinError(ctypes.get_last_error())
                if _kernel32.WaitForSingleObject(process, 0) == WAIT_OBJECT_0:
                    _kernel32.CloseHandle(job)
                    return
                raise error
        finally:
            _kernel32.CloseHandle(process)
    except BaseException:
        _kernel32.CloseHandle(job)
        raise
    with _jobs_lock:
        _jobs[proc] = job


def signal_group(proc, force=False):
    with _jobs_lock:
        job = _jobs.get(proc)
        if job is None:
            raise ProcessLookupError(errno.ESRCH, "no tracked process tree")
        _check(_kernel32.TerminateJobObject(job, 1))  # under the lock, or the handle can be closed and another object's by now


def release_group(proc):
    with _jobs_lock:
        job = _jobs.pop(proc, None)
    if job is not None:
        _kernel32.CloseHandle(job)


def start_group(command, **options):
    # CREATE_NEW_PROCESS_GROUP disables Ctrl+C. The job already owns the tree.
    proc = subprocess.Popen(command, **options, creationflags=subprocess.CREATE_NO_WINDOW | CREATE_SUSPENDED)
    try:
        track_group(proc)
        if status := _ntdll.NtResumeProcess(int(proc._handle)):
            raise OSError(f"NtResumeProcess failed: {status & 0xFFFFFFFF:#x}")
    except BaseException:
        proc.kill()
        release_group(proc)
        raise
    return proc


# Ctrl+C goes to the entire console. Only the sender leaves its console and joins the child's.
_CTRL_C = """import os, signal, sys, win32api, win32console
win32console.FreeConsole()
win32console.AttachConsole(int(sys.argv[1]))
win32api.SetConsoleCtrlHandler(None, True)
job = set(map(int, sys.argv[2:]))
if set(win32console.GetConsoleProcessList()) - {os.getpid()} - job:
    sys.exit(1)
win32api.GenerateConsoleCtrlEvent(signal.CTRL_C_EVENT, 0)
"""


def end_group(proc, grace):
    import win32job

    def members():
        with _jobs_lock:
            job = _jobs.get(proc)
            if job is None:  # the watcher released it
                return ()
            return win32job.QueryInformationJobObject(job, win32job.JobObjectBasicProcessIdList)

    deadline = time.monotonic() + grace
    pids = members()
    if proc.pid in pids:
        try:
            subprocess.run([sys.executable, "-I", "-B", "-c", _CTRL_C, str(proc.pid), *map(str, pids)],
                           creationflags=subprocess.CREATE_NO_WINDOW, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=deadline - time.monotonic(), check=True)
        except (OSError, subprocess.SubprocessError) as error:
            logging.getLogger(__name__).debug("Could not send Ctrl+C to %s: %s", proc.pid, error)
    while members():
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            signal_group(proc, force=True)
            return
        time.sleep(min(0.05, remaining))


class _PipeServer(windows_events.PipeServer):
    def _server_pipe_handle(self, first):
        if self.closed():
            return None
        descriptor = ctypes.c_void_p()
        # NULL attributes would give the default DACL, which lets Everyone and Anonymous read.
        _check(_advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            f"D:P(A;;GA;;;{_user_sid()})", SDDL_REVISION_1, ctypes.byref(descriptor), None))
        try:
            attributes = _SecurityAttributes(ctypes.sizeof(_SecurityAttributes), descriptor, False)
            flags = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (FILE_FLAG_FIRST_PIPE_INSTANCE if first else 0)
            handle = _kernel32.CreateNamedPipeW(self._address, flags, PIPE_REJECT_REMOTE_CLIENTS,
                                                PIPE_UNLIMITED_INSTANCES, PIPE_BUFFER, PIPE_BUFFER, 0,
                                                ctypes.byref(attributes))
            if handle in (None, INVALID_HANDLE_VALUE):
                raise ctypes.WinError(ctypes.get_last_error())  # LocalFree would replace the error
        finally:
            _kernel32.LocalFree(descriptor)
        pipe = windows_utils.PipeHandle(handle)
        self._free_instances.add(pipe)
        return pipe


async def serve_ipc(handle_connection, prefix, limit=2 ** 16):
    loop = asyncio.get_running_loop()
    address = rf"\\.\pipe\{prefix}{secrets.token_hex(16)}"
    server = _PipeServer(address)

    def accept(future=None):
        pipe = None
        try:
            if future is not None:
                pipe = future.result()
                server._free_instances.discard(pipe)
                if server.closed():
                    pipe.close()
                    return
                reader = asyncio.StreamReader(limit=limit, loop=loop)
                protocol = asyncio.StreamReaderProtocol(reader, handle_connection, loop=loop)
                loop._make_duplex_pipe_transport(pipe, protocol, extra={"addr": address})
            pipe = server._get_unconnected_pipe()
            if pipe is None:
                return
            future = loop._proactor.accept_pipe(pipe)
        except BrokenPipeError:
            if pipe is not None:
                pipe.close()
            loop.call_soon(accept)
        except asyncio.CancelledError:
            pass
        else:
            server._accept_pipe_future = future
            future.add_done_callback(accept)

    accept()
    return server, address


class _PipeConnection:
    def __init__(self, handle):
        self.handle, self.buffer = handle, bytearray()

    def write(self, data):
        overlapped, _ = _winapi.WriteFile(self.handle, data, overlapped=True)
        overlapped.GetOverlappedResult(True)

    def readline(self, limit):
        end = self.buffer.find(b"\n") + 1
        while not end and len(self.buffer) < limit:
            try:
                overlapped, _ = _winapi.ReadFile(self.handle, PIPE_BUFFER, overlapped=True)
                overlapped.GetOverlappedResult(True)
            except BrokenPipeError:
                break
            chunk = overlapped.getbuffer()
            if not chunk:
                break
            searched = len(self.buffer)
            self.buffer += chunk
            end = self.buffer.find(b"\n", searched) + 1
        end = min(end or len(self.buffer), limit)
        line, self.buffer = bytes(self.buffer[:end]), self.buffer[end:]
        return line

    def close(self):
        _winapi.CloseHandle(self.handle)


def connect_tcp(address, timeout, source_address=None):
    """After a refusal Windows sends its SYN twice more, 2 s an address: a loopback address is tried once."""
    host, port = address
    error = OSError(f"no address for {host}")
    for family, kind, proto, _, sockaddr in socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM):
        sock = None
        try:
            sock = socket.socket(family, kind, proto)
            if ipaddress.ip_address(sockaddr[0].partition("%")[0]).is_loopback:
                sock.setsockopt(socket.IPPROTO_TCP, TCP_NOSYNRETRIES, 1)
            sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(sockaddr)
            return sock
        except OSError as caught:
            if sock is not None:
                sock.close()
            error = caught
    raise error


def interrupt_socket(sock):
    socket.close(sock.detach())


def _open_pipe(address, deadline):
    while True:
        try:
            return _winapi.CreateFile(address, _winapi.GENERIC_READ | _winapi.GENERIC_WRITE, 0, _winapi.NULL,
                                      _winapi.OPEN_EXISTING, _winapi.FILE_FLAG_OVERLAPPED, _winapi.NULL)
        except OSError as error:
            if error.winerror != _winapi.ERROR_PIPE_BUSY:
                raise
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"every instance of {address} stayed busy")
        try:
            _winapi.WaitNamedPipe(address, math.ceil(min(remaining, 1) * 1000))
        except OSError:
            pass


def connect_ipc(address):
    return _PipeConnection(_open_pipe(address, time.monotonic() + PIPE_BUSY_WAIT_S))


class _DeadlinePipe:
    def __init__(self, handle, deadline):
        self.handle, self.deadline = handle, deadline

    def _finish(self, overlapped):
        remaining = self.deadline - time.monotonic()
        if remaining > 0 and _winapi.WaitForMultipleObjects([overlapped.event], False, math.ceil(remaining * 1000)) \
                == _winapi.WAIT_OBJECT_0:
            overlapped.GetOverlappedResult(True)
            return
        overlapped.cancel()
        overlapped.GetOverlappedResult(True)
        raise socket.timeout()

    def send(self, data):
        if time.monotonic() >= self.deadline:  # a write that is cancelled can have arrived
            raise socket.timeout()
        self._finish(_winapi.WriteFile(self.handle, data, overlapped=True)[0])

    def recv(self, size):
        try:
            overlapped, _ = _winapi.ReadFile(self.handle, size, overlapped=True)
            self._finish(overlapped)
        except BrokenPipeError:
            return b""
        return overlapped.getbuffer()

    def close(self):
        _winapi.CloseHandle(self.handle)


def connect_ipc_until(address, deadline):
    return _DeadlinePipe(_open_pipe(address, deadline), deadline)


def lower_priority():
    _check(_kernel32.SetPriorityClass(wintypes.HANDLE(-1), 0x4000))  # this process, BELOW_NORMAL_PRIORITY_CLASS


def clone_file(source, destination):
    return False


def user_app_dir(mac_dir, windows_name, local=False):
    if local:
        return Path(os.environ["LOCALAPPDATA"]) / windows_name
    return Path(os.environ["APPDATA"]) / windows_name


def child_environment(tmp):
    env = {key: os.environ[key] for key in KEEP if key in os.environ}
    root = os.environ.get("SystemRoot", r"C:\Windows")
    env.update(PATH=";".join((root + r"\System32", root, root + r"\System32\Wbem")), TEMP=str(tmp), TMP=str(tmp))
    return env


def _created(process):
    times = [wintypes.FILETIME() for _ in range(4)]
    _check(_kernel32.GetProcessTimes(process, *map(ctypes.byref, times)))
    return times[0].dwHighDateTime << 32 | times[0].dwLowDateTime


def store_app_folders(prefix):
    packages = r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages"
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, packages) as key:
            folders = []
            for name in [winreg.EnumKey(key, i) for i in range(winreg.QueryInfoKey(key)[0])]:
                if name.startswith(prefix):
                    with suppress(OSError), winreg.OpenKey(key, name) as package:
                        folders.append(winreg.QueryValueEx(package, "PackageRootFolder")[0])
            return folders
    except OSError:
        return []


def _clean_reg_path(raw, *, strip_icon_index=False):
    if not isinstance(raw, str):
        return None
    text = os.path.expandvars(raw.strip())
    if not text:
        return None
    if text.startswith('"'):
        end = text.find('"', 1)
        text = text[1:end] if end != -1 else text[1:]
    elif strip_icon_index:
        text = re.sub(r",\s*-?\d+$", "", text)
    elif matched := re.match(r"^(.*?\.exe)(?:\s|$)", text, re.IGNORECASE):
        text = matched.group(1)
    text = text.strip().strip('"')
    return Path(text) if text else None


def _registry_uninstall_dirs(display_names=(), exe_name=None):
    wanted_names = {name.casefold() for name in display_names}
    wanted_exe = exe_name.casefold() if exe_name else None
    roots = (
        (winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
    )
    found, seen = [], set()
    for hive, subkey in roots:
        with suppress(OSError), winreg.OpenKey(hive, subkey) as uninstall:
            count = winreg.QueryInfoKey(uninstall)[0]
            for i in range(count):
                with suppress(OSError):
                    name = winreg.EnumKey(uninstall, i)
                    with winreg.OpenKey(uninstall, name) as entry:
                        values = {}
                        for field in ("DisplayName", "InstallLocation", "DisplayIcon", "UninstallString", "QuietUninstallString"):
                            with suppress(OSError):
                                value, _ = winreg.QueryValueEx(entry, field)
                                if isinstance(value, str):
                                    values[field] = value
                        dn = values.get("DisplayName", "").strip().casefold()
                        matched = any(dn == target or dn.startswith(target + " ") for target in wanted_names)
                        icon = _clean_reg_path(values.get("DisplayIcon"), strip_icon_index=True)
                        uninstaller = _clean_reg_path(values.get("UninstallString"))
                        quiet_uninstaller = _clean_reg_path(values.get("QuietUninstallString"))
                        if not matched and wanted_exe:
                            matched = any(p is not None and p.name.casefold() == wanted_exe for p in (icon, uninstaller))
                        if not matched:
                            continue
                        candidates = [_clean_reg_path(values.get("InstallLocation"))]
                        candidates.extend(p.parent for p in (icon, uninstaller, quiet_uninstaller)
                                          if p is not None and p.suffix.lower() == ".exe")
                        for folder in candidates:
                            if folder is None:
                                continue
                            norm = os.path.normcase(os.path.normpath(str(folder)))
                            if norm not in seen:
                                seen.add(norm)
                                found.append(folder)
    return found


def _app_paths_exe(exe_name):
    if not exe_name:
        return []
    found, seen = [], set()
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        with suppress(OSError), winreg.OpenKey(hive, rf"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}") as key:
            candidates = []
            with suppress(OSError):
                default_val, _ = winreg.QueryValueEx(key, "")
                candidates.append(_clean_reg_path(default_val))
            with suppress(OSError):
                path_val, _ = winreg.QueryValueEx(key, "Path")
                folder = _clean_reg_path(path_val)
                if folder is not None:
                    candidates.append(folder / exe_name)
            for candidate in candidates:
                if candidate is None:
                    continue
                norm = os.path.normcase(os.path.normpath(str(candidate)))
                if norm not in seen:
                    seen.add(norm)
                    found.append(candidate)
    return found


def windows_desktop_app_dirs(*, display_names=(), exe_name=None, default_relpaths=(), store_prefixes=()):
    candidates = list(_registry_uninstall_dirs(display_names, exe_name))
    candidates.extend(exe.parent for exe in _app_paths_exe(exe_name))
    local = Path(os.environ["LOCALAPPDATA"])
    for rel in default_relpaths:
        rel_path = Path(rel)
        candidates.append(local / rel_path)
        for var in ("ProgramFiles", "ProgramFiles(x86)"):
            if base := os.environ.get(var):
                candidates.append(Path(base) / rel_path.name)
    for prefix in store_prefixes:
        candidates.extend(Path(root) for root in store_app_folders(prefix))
    found, seen = [], set()
    for folder in candidates:
        norm = os.path.normcase(os.path.normpath(str(folder)))
        if norm in seen:
            continue
        with suppress(OSError):
            if folder.is_dir():
                seen.add(norm)
                found.append(folder)
    return found


def store_app_data_dirs(prefixes, subpath):
    local = Path(os.environ["LOCALAPPDATA"])
    packages_dir = local / "Packages"
    packages_key = r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages"
    families, seen = [], set()

    def add_family(family):
        key = family.casefold()
        if key not in seen:
            seen.add(key)
            families.append(family)

    with suppress(OSError), winreg.OpenKey(winreg.HKEY_CURRENT_USER, packages_key) as key:
        for i in range(winreg.QueryInfoKey(key)[0]):
            with suppress(OSError):
                full_name = winreg.EnumKey(key, i)
                if any(full_name.startswith(prefix) for prefix in prefixes):
                    parts = full_name.split("_")
                    if len(parts) >= 2:
                        add_family(f"{parts[0]}_{parts[-1]}")
    with suppress(OSError):
        for entry in packages_dir.iterdir():
            if any(entry.name.startswith(prefix) for prefix in prefixes):
                add_family(entry.name)
    found = []
    for family in families:
        target = packages_dir / family / subpath
        with suppress(OSError):
            if target.is_dir():
                found.append(target)
    return found


def acp_search_dirs(cli_dirs):
    home, local = Path.home(), Path(os.environ["LOCALAPPDATA"])
    candidates = [Path(d) for d in cli_dirs]
    candidates.extend((
        home / ".opencode/bin",
        local / "opencode",
        local / "agy/bin",
        local / "cursor-agent",
    ))
    for root in windows_desktop_app_dirs(
        display_names=("DeepSeek Harness",),
        exe_name="DeepSeek Harness.exe",
        default_relpaths=(Path("Programs/DeepSeek Harness"),),
        store_prefixes=("DeepSeek.", "com.deepseek.dsh"),
    ):
        candidates.extend((root / "resources/runtime/cli/bin", root / "app/resources/runtime/cli/bin"))
    for root in windows_desktop_app_dirs(
        display_names=("Antigravity", "Google Antigravity"),
        exe_name="Antigravity.exe",
        default_relpaths=(Path("Programs/Antigravity"),),
    ):
        candidates.extend((root / "bin", root / "resources/app/bin"))
    result, seen = [], set()
    for folder in candidates:
        norm = os.path.normcase(os.path.normpath(str(folder)))
        if norm not in seen:
            seen.add(norm)
            result.append(str(folder))
    return result


def _file_description(path):
    """As the helper reads an app's name (app/helpers/windows/src/win32.h file_description)."""
    import win32api
    try:
        [(language, code_page), *_] = win32api.GetFileVersionInfo(path, r"\VarFileInfo\Translation")
        return (win32api.GetFileVersionInfo(path, rf"\StringFileInfo\{language:04x}{code_page:04x}\FileDescription") or "").rstrip()
    except (win32api.error, ValueError):
        return ""


def start_menu_app_ids(name):
    import pythoncom
    with warnings.catch_warnings():
        # Its first import writes the gen_py cache under %TEMP% with open() and no encoding.
        warnings.simplefilter("ignore", EncodingWarning)
        from win32com.client import Dispatch
    pythoncom.CoInitialize()
    try:
        items = [item for item in Dispatch("Shell.Application").NameSpace("shell:AppsFolder").Items()
                 if item.Name.casefold() == name.casefold()]
        # A shortcut with arguments (a web app, a launcher's entry) starts a program that other windows share.
        paths = [os.path.join(os.environ["SystemRoot"], "explorer.exe") if item.Path == "Microsoft.Windows.Explorer"
                 else item.ExtendedProperty("System.Link.TargetParsingPath") or ""
                 for item in items if not item.ExtendedProperty("System.Link.Arguments")]
        return sorted({item.Path for item in items if "!" in item.Path}
                      | {os.path.basename(path).lower() for path in paths if path.lower().endswith(".exe")
                         and _file_description(path).casefold() != name.casefold()})
    finally:
        pythoncom.CoUninitialize()


def own_memory():
    counters = _MemoryCounters(cb=ctypes.sizeof(_MemoryCounters))
    _check(_kernel32.K32GetProcessMemoryInfo(_kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb))
    return counters.PrivateUsage


def font_folders():
    return [Path(os.environ["SystemRoot"]) / "Fonts", Path(os.environ["LOCALAPPDATA"]) / "Microsoft/Windows/Fonts"]


def machine_memory():
    status = _MemoryStatus(dwLength=ctypes.sizeof(_MemoryStatus))
    _check(_kernel32.GlobalMemoryStatusEx(ctypes.byref(status)))
    return status.ullTotalPhys


def port_program(port):
    """The file name, in lower case, of the program that answers on 127.0.0.1:port; None when it cannot be read."""
    size = wintypes.DWORD(1 << 18)
    table = (wintypes.DWORD * (size.value // 4))()
    if ctypes.WinDLL("iphlpapi").GetExtendedTcpTable(table, ctypes.byref(size), False, socket.AF_INET, 3, 0):  # listeners
        return None
    rows = [table[at:at + 6] for at in range(1, 1 + 6 * table[0], 6)]  # state, address, port, two of the peer, pid
    owners = {row[1]: row[5] for row in rows if socket.ntohs(row[2] & 0xFFFF) == port}
    pid = owners.get(int.from_bytes(socket.inet_aton("127.0.0.1"), "little"), owners.get(0))
    process = pid and _kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not process:
        return None
    name = ctypes.create_unicode_buffer(32768)
    read = _kernel32.QueryFullProcessImageNameW(process, 0, name, ctypes.byref(wintypes.DWORD(len(name))))
    _kernel32.CloseHandle(process)
    return os.path.basename(name.value).lower() if read else None


def _start_menu_launch_target(display_names):
    import pythoncom
    import pywintypes
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", EncodingWarning)
        from win32com.client import Dispatch
    wanted = {name.casefold() for name in display_names}
    pythoncom.CoInitialize()
    try:
        items = Dispatch("Shell.Application").NameSpace("shell:AppsFolder").Items()
        for item in items:
            if item.Name.casefold() not in wanted:
                continue
            if "!" in item.Path:
                return "shell:AppsFolder\\" + item.Path
            if not item.ExtendedProperty("System.Link.Arguments"):
                target = item.ExtendedProperty("System.Link.TargetParsingPath") or ""
                if target.lower().endswith(".exe"):
                    with suppress(OSError):
                        if Path(target).is_file():
                            return target
        return None
    except (OSError, ImportError, pywintypes.com_error):
        return None
    finally:
        pythoncom.CoUninitialize()


def launch_desktop_app(bundle_id, windows_relpath, *, display_names=(), store_prefixes=()):
    rel = Path(windows_relpath)
    exe_name, app_folder = rel.name, rel.parent.name
    candidates = [user_app_dir(None, rel, local=True)]
    for var in ("ProgramFiles", "ProgramFiles(x86)"):
        if base := os.environ.get(var):
            candidates.append(Path(base) / app_folder / exe_name)
    candidates.extend(folder / exe_name for folder in _registry_uninstall_dirs(display_names, exe_name))
    candidates.extend(_app_paths_exe(exe_name))
    for client in candidates:
        with suppress(OSError):
            if client.is_file():
                os.startfile(client)
                return True
    if display_names:
        with suppress(OSError, ImportError):
            if target := _start_menu_launch_target(display_names):
                os.startfile(target)
                return True
    return False


def watch_parent(pid, stop):
    process = _kernel32.OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    # The pid may have been reused: a process created after this one is not the parent.
    if not process or _kernel32.WaitForSingleObject(process, 0) == WAIT_OBJECT_0 or \
            _created(process) > _created(_kernel32.GetCurrentProcess()):
        os._exit(0)
    once = threading.Lock()

    def end():
        if once.acquire(blocking=False):
            stop()

    def parent_exit():
        _kernel32.WaitForSingleObject(process, INFINITE)
        end()

    def stdin_eof():
        # A read waiting on a synchronous pipe blocks every other call on it, such as numpy's GetFileType: peek.
        try:
            while True:
                available = _winapi.PeekNamedPipe(stdin)[0]
                if available:
                    os.read(0, available)
                else:
                    time.sleep(STDIN_POLL_S)
        except BrokenPipeError:
            pass
        end()

    threading.Thread(target=parent_exit, daemon=True).start()
    stdin = msvcrt.get_osfhandle(0)
    if _winapi.GetFileType(stdin) == _winapi.FILE_TYPE_PIPE:
        threading.Thread(target=stdin_eof, daemon=True).start()


class DPAPI:
    def __init__(self, directory):
        self.directory = Path(directory) / "credentials"
        crypt = ctypes.WinDLL("crypt32", use_last_error=True)
        self.protect, self.unprotect = crypt.CryptProtectData, crypt.CryptUnprotectData
        for function in (self.protect, self.unprotect):
            _declare(function, ctypes.c_int, ctypes.POINTER(_Blob), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
                     ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(_Blob))

    def _crypt(self, function, value):
        buffer = ctypes.create_string_buffer(value)
        source = _Blob(len(value), ctypes.cast(buffer, ctypes.c_void_p))
        result = _Blob()
        # 1: CRYPTPROTECT_UI_FORBIDDEN; for the current user, not the machine.
        if not function(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
            raise _unavailable() from ctypes.WinError(ctypes.get_last_error())
        try:
            return ctypes.string_at(result.data, result.size)
        finally:
            _kernel32.LocalFree(result.data)

    def _path(self, name):
        return self.directory / hashlib.sha256(name.encode()).hexdigest()

    def put(self, name, value):
        from infra.tokens import write_secret  # infra.tokens imports infra.platform
        protected = self._crypt(self.protect, value)
        try:
            make_private_dir(self.directory)
            write_secret(self._path(name), base64.b64encode(protected).decode("ascii"))
        except OSError as error:
            raise _unavailable() from error

    def get(self, name):
        from infra.tokens import read_token
        try:
            protected = base64.b64decode(read_token(self._path(name)), validate=True)
        except FileNotFoundError:
            return None
        except (OSError, ValueError) as error:
            raise _unavailable() from error
        return self._crypt(self.unprotect, protected)

    def delete(self, name):
        try:
            self._path(name).unlink(missing_ok=True)
        except OSError as error:
            raise _unavailable() from error


def secret_store(directory):
    return DPAPI(directory)
