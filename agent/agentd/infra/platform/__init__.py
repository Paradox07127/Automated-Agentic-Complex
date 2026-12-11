"""Operating-system specific operations; posix.py and windows.py each implement every name below.

lock_file(file, blocking=True)     exclusive lock on an open file (descriptor or object with fileno()); without blocking,
                                   BlockingIOError when another open file holds it. Closing the file releases it.
unlock_file(file)
make_private_dir(path)             creates path (and parents) readable by the current user only; refuses a symlink or
                                   reparse point; PermissionError when it is not the current user's.
make_private_tree(path)            makes path and every directory and regular file under it private to the current user;
                                   symlinks are left alone.
open_private_file(path, flags)     os.open without following a symlink, mode 0600 when created; never inherited.
owned_by_current_user(info)        an os.fstat result belongs to the current user.
private_mode(info)                 an os.fstat result grants nobody else access.
set_private_mode(fd, mode)         applies POSIX mode bits to an open file.
sync_directory(path)               flushes a directory, so a rename inside it survives a crash.
new_group_options()                Popen / create_subprocess_exec keyword arguments for a child that heads its own tree.
track_group(proc)                  call right after starting such a child (proc has .pid).
signal_group(proc, force=False)    ends the child's tree: SIGTERM, or SIGKILL with force.
release_group(proc)                forgets a tracked tree once the child is done.
stop_own_group()                   from a runner that heads its own tree: ends that tree.
on_stop_signals(loop, callback, *args)  runs callback on the asyncio loop when the process is asked to stop.
await serve_ipc(handle_connection, prefix, limit=65536)
                                   listens where only the current user can connect: a unix socket in a new 0700
                                   directory under /tmp, or a named pipe whose DACL has one ACE, the current user.
                                   Returns (server, address); handle_connection(reader, writer) runs per connection as
                                   with asyncio.start_server, and server.close() stops listening and removes the
                                   endpoint. On Windows it needs the ProactorEventLoop.
connect_tcp(address, timeout, source_address=None)
                                   socket.create_connection; on Windows a loopback address is tried without the SYN
                                   retries that make a refused connect take 2 s.
interrupt_socket(sock)             makes a recv waiting on sock in another thread return: shutdown on POSIX; on
                                   Windows, where shutdown leaves such a recv waiting, closing the handle, after which
                                   that recv raises OSError.
connect_ipc(address)               a blocking connection to that address with write(data), readline(limit) and close();
                                   one thread may wait in readline while others write. On Windows, TimeoutError when
                                   every pipe instance stays busy for PIPE_BUSY_WAIT_S.
secret_store(directory)            the current user's credential store with put(name, value), get(name) and
                                   delete(name), failing with ModelError("secret_store_unavailable"): the login keychain
                                   on macOS, DPAPI-protected files under directory on Windows; elsewhere that error.
child_environment(tmp)             the platform part of a runner's allowlisted environment, its temporary dir set to tmp.
watch_parent(pid, stop)            for a process whose parent pid supervises it: when pid has already exited, stop() at
                                   once on POSIX, os._exit(0) on Windows. Later, from a daemon thread, stop() once pid
                                   exits; on Windows, which has no SIGTERM, also when stdin reaches EOF, the parent's
                                   stop request.
store_app_folders(prefix)          the install folders of the current user's Microsoft Store packages whose full name starts
                                   with prefix, from the registry; [] on POSIX.
THIS_MACHINE, USER_MACHINE         how prompts name the machine she runs on: 这台 Mac / the user's Mac on macOS,
                                   这台电脑 / the user's computer on Windows.
FBX_TOOL                           the file name of the packaged fbx-motion program the FBX importer runs: fbx-motion.exe
                                   on Windows, fbx-motion on macOS.
MUSIC_TOOL                         the file name of the program the motion importer decodes imported music with, shipped
                                   beside fbx-motion: music-decode.exe (Media Foundation) on Windows; None on macOS,
                                   where it runs the system's afconvert.
LZFSE_LIB                          the file name of the LZFSE decoder library keys_v2 reads codec 1 action keys with,
                                   shipped beside fbx-motion: lzfse-decode.dll on Windows, liblzfse-decode.dylib on macOS.
COMPONENT_PLATFORM                 the C11 platform of components this machine runs: macos-arm64, windows-x64, or None.
long_path(path)                    the str to open path's files by: on Windows windows_long_path(path), which opens
                                   past MAX_PATH without the system's long-path switch; elsewhere path unchanged.
plain_path(path)                   the str of path without that prefix, for what leaves agentd (another process's
                                   argument, a log line, a response).
command_line(cmd)                  what Popen starts for a stored command line: on Windows the line whole, which
                                   CreateProcess splits as Windows programs expect, backslashes included; elsewhere
                                   shlex.split(cmd), which raises ValueError when it cannot be split.
read_ac_power()                    whether the machine runs on AC power, read now: `pmset -g batt` on macOS (a Mac without
                                   a battery reports AC), GetSystemPowerStatus on Windows; None when unknown.
on_ac_power()                      read_ac_power's answer, read again at most every AC_POWER_TTL seconds.
"""
import ntpath
import os
import platform
import shlex
import sys
import time

THIS_MACHINE, USER_MACHINE = ("这台电脑", "the user's computer") if sys.platform == "win32" else ("这台 Mac", "the user's Mac")
FBX_TOOL = "fbx-motion.exe" if sys.platform == "win32" else "fbx-motion"
MUSIC_TOOL = "music-decode.exe" if sys.platform == "win32" else None
LZFSE_LIB = "lzfse-decode.dll" if sys.platform == "win32" else "liblzfse-decode.dylib"
AC_POWER_TTL = 60.0  # seconds
COMPONENT_PLATFORM = {("darwin", "arm64"): "macos-arm64", ("win32", "amd64"): "windows-x64",
                      ("win32", "x86_64"): "windows-x64"}.get((sys.platform, platform.machine().lower()))


def windows_long_path(path):
    r"""path absolute, normalized (no / or ..) and with the extended-length prefix \\?\ (\\?\UNC\ for a share);
    a path that already has a \\?\ or \\.\ prefix unchanged. String work only, so it runs on every platform."""
    text = os.fspath(path)
    if text.startswith(("\\\\?\\", "\\\\.\\")):
        return text
    text = ntpath.abspath(text)
    return "\\\\?\\UNC\\" + text[2:] if text.startswith("\\\\") else "\\\\?\\" + text


def windows_plain_path(path):
    r"""path without the \\?\ (or \\?\UNC\) prefix windows_long_path adds."""
    text = os.fspath(path)
    if text.startswith("\\\\?\\UNC\\"):
        return "\\\\" + text[8:]
    return text[4:] if text.startswith("\\\\?\\") else text


if sys.platform == "win32":
    long_path, plain_path = windows_long_path, windows_plain_path
    def command_line(cmd): return cmd
else:
    def long_path(path): return os.fspath(path)
    def plain_path(path): return os.fspath(path)
    def command_line(cmd): return shlex.split(cmd)

if sys.platform == "win32":
    from infra.platform.windows import (child_environment, connect_ipc, connect_tcp, interrupt_socket,
                                        launch_desktop_app, lock_file, make_private_dir, make_private_tree,
                                        new_group_options, on_stop_signals, open_private_file, owned_by_current_user,
                                        private_mode, read_ac_power, release_group, secret_store, serve_ipc,
                                        set_private_mode, signal_group, stop_own_group, store_app_folders,
                                        sync_directory, track_group, unlock_file, watch_parent)
else:
    from infra.platform.posix import (child_environment, connect_ipc, connect_tcp, interrupt_socket, launch_desktop_app,
                                      lock_file, make_private_dir, make_private_tree, new_group_options,
                                      on_stop_signals, open_private_file, owned_by_current_user, private_mode,
                                      read_ac_power, release_group, secret_store, serve_ipc, set_private_mode,
                                      signal_group, stop_own_group, store_app_folders, sync_directory, track_group,
                                      unlock_file, watch_parent)

_ac_power = [None, None]  # [read_ac_power's last answer, clock time it was read or None]


def on_ac_power(clock=time.monotonic):
    now = clock()
    if _ac_power[1] is None or now - _ac_power[1] >= AC_POWER_TTL:
        _ac_power[:] = [read_ac_power(), now]
    return _ac_power[0]


__all__ = ["child_environment", "command_line", "connect_ipc", "connect_tcp", "interrupt_socket", "launch_desktop_app",
           "lock_file", "long_path", "make_private_dir", "make_private_tree", "new_group_options", "on_ac_power",
           "on_stop_signals", "open_private_file", "owned_by_current_user", "plain_path", "private_mode", "read_ac_power",
           "release_group", "secret_store", "serve_ipc", "set_private_mode", "signal_group", "stop_own_group", "store_app_folders",
           "sync_directory", "track_group", "unlock_file", "watch_parent"]
