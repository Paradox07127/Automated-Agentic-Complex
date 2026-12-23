r"""Operating-system specific operations; posix.py and windows.py each implement every name below.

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
connect_ipc_until(address, deadline)
                                   a connection to a unix socket path, or on Windows a named pipe name, with send(data),
                                   recv(size) and close(); recv returns b"" when the other end closes. Connecting and
                                   each call raise socket.timeout once time.monotonic() reaches deadline.
private_ipc_endpoint(path)         whether path is an IPC endpoint only the current user serves: a unix socket the
                                   current user owns (os.lstat's errors pass through); on Windows windows_pipe_name(path),
                                   a pipe's own DACL being what keeps other users out.
dir_lock_path(directory)           the file lock_dir locks directory with: .session.lock inside it on POSIX; on Windows a
                                   delete-on-close sibling .<name>.lock, which stays locked while the directory is removed.
lock_dir(root, directory)          locks directory, below root, without blocking: (lock fd, directory's os.stat result,
                                   dir fds); BlockingIOError when another open file holds the lock. On POSIX it opens
                                   each directory from root down without following a symlink, and the dir fds are those
                                   of directory's parent and directory; none on Windows. Closing the fds releases it.
dir_may_be_locked(directory)       whether another process can hold directory's lock: on POSIX when dir_lock_path(directory)
                                   exists; always on Windows, whose lock file exists only while it is held.
clone_file(source, destination)    makes the new destination an APFS clone of source, sharing its data extents: True when
                                   done, False when the file system cannot clone (always off macOS); OSError otherwise.
user_app_dir(mac_dir, windows_name, local=False)
                                   an app's per-user folder: mac_dir, ~ expanded, on macOS; on Windows windows_name under
                                   %APPDATA%, or with local under %LOCALAPPDATA%, which does not roam with the profile.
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
start_menu_programs(name)          on Windows the .exe names, lower case, of the programs the Start menu lists as name (any
                                   case) while their file calls itself something else, as File Explorer, whose explorer.exe
                                   is "Windows Explorer"; [] elsewhere.
USER_MACHINE                       how prompts name the machine she runs on: the user's Mac on macOS, the user's
                                   computer on Windows.
FBX_TOOL                           the file name of the packaged fbx-motion program the FBX importer runs: fbx-motion.exe
                                   on Windows, fbx-motion on macOS.
MUSIC_TOOL                         the file name of the program the motion importer decodes imported music with, shipped
                                   beside fbx-motion: music-decode.exe (Media Foundation) on Windows; None on macOS,
                                   where it runs the system's afconvert.
LZFSE_LIB                          the file name of the LZFSE decoder library keys_v2 reads codec 1 action keys with,
                                   shipped beside fbx-motion: lzfse-decode.dll on Windows, liblzfse-decode.dylib on macOS.
COMPONENT_PLATFORM                 the C11 platform of components this machine runs: macos-arm64, windows-x64, or None.
MODEL_MEMORY                       the key of a speech model's estimated memory cost on this machine: win_vram_gib, graphics
                                   memory, on Windows; mac_ram_gib, memory, on macOS.
NODE_EXE                           where an official Node.js distribution keeps its executable, relative to its root:
                                   node.exe on Windows, whose zip keeps it at the root; bin/node elsewhere.
PROGRAM_DIR_VARS                   the environment variables naming where programs are installed: ProgramFiles and
                                   ProgramFiles(x86) on Windows; none elsewhere.
HOOK_SHELL                         the shell agentd's Claude Code hook command is written for: powershell on Windows, where
                                   its paths match in any case and either separator; sh elsewhere.
PIPE_PREFIX                        \\.\pipe\, how a local named pipe's name starts.
windows_pipe_name(path)            whether path is a local named pipe name \\.\pipe\<name>; string work, on every platform.
long_path(path)                    the str to open path's files by: on Windows windows_long_path(path), which opens
                                   past MAX_PATH without the system's long-path switch; elsewhere path unchanged.
plain_path(path)                   the str of path without that prefix, for what leaves agentd (another process's
                                   argument, a log line, a response).
plain_text(text)                   text with every \\?\ (and \\?\UNC\) prefix taken out of the paths in it, for an error
                                   message the user reads; on other platforms text unchanged.
name_alias(path)                   the str to match file names of path on: on Windows windows_name_alias(path), each name
                                   without the trailing dots and spaces Windows drops, or None for an NTFS stream or
                                   attribute (.env::$DATA is .env itself); elsewhere path unchanged.
command_line(cmd)                  what Popen starts for a stored command line: on Windows the line whole, which
                                   CreateProcess splits as Windows programs expect, backslashes included; elsewhere
                                   shlex.split(cmd), which raises ValueError when it cannot be split.
cli_command(argv)                  what Popen starts for argv, whose program may be a bare name: on Windows the program found
                                   on PATH, and for an npm shim (.cmd) windows_batch_line's command line, since Popen
                                   finds only an .exe there and cmd.exe would read & ^ % in an argument; elsewhere argv.
shell_quote(arg)                   arg as one word of a command line the user runs in a terminal: shlex.quote on POSIX;
                                   windows_shell_quote(arg), subprocess.list2cmdline's quoting that cmd.exe reads, on
                                   Windows, where single quotes quote nothing; string work, on every platform.
reread_timezone()                  makes localtime follow a time zone changed since start: tzset on POSIX, where a process
                                   keeps the zone it read until then; nothing on Windows, whose C runtime rereads it.
agent_cli_dirs()                   (native, managers): lists of (directory, suffix) where an agent CLI named name is
                                   installed as directory / (name + suffix), besides PATH: posix_cli_dirs(Path.home())
                                   or windows_cli_dirs(Path.home(), os.environ); string work, on every platform.
read_ac_power()                    whether the machine runs on AC power, read now: `pmset -g batt` on macOS (a Mac without
                                   a battery reports AC), GetSystemPowerStatus on Windows; None when unknown.
on_ac_power()                      read_ac_power's answer, read again at most every AC_POWER_TTL seconds.
own_memory()                       the bytes of memory this process holds, also what the system compressed or moved to disk:
                                   its physical footprint on macOS, its private bytes on Windows, its resident set on Linux.
machine_memory()                   the bytes of physical memory of this machine.
run_tree(argv, timeout, **options) subprocess.run with captured output, whose timeout ends the child's whole tree.
"""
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
OS_NAME = "windows" if sys.platform == "win32" else ("macos" if sys.platform == "darwin" else sys.platform)
SHORTCUT_MODIFIER = "ctrl" if sys.platform == "win32" else "cmd"
FBX_TOOL = "fbx-motion.exe" if sys.platform == "win32" else "fbx-motion"
MUSIC_TOOL = "music-decode.exe" if sys.platform == "win32" else None
LZFSE_LIB = "lzfse-decode.dll" if sys.platform == "win32" else "liblzfse-decode.dylib"
AC_POWER_TTL = 60.0  # seconds
COMPONENT_PLATFORM = {("darwin", "arm64"): "macos-arm64", ("win32", "amd64"): "windows-x64",
                      ("win32", "x86_64"): "windows-x64"}.get((sys.platform, platform.machine().lower()))
MODEL_MEMORY = "win_vram_gib" if sys.platform == "win32" else "mac_ram_gib"
NODE_EXE = "node.exe" if sys.platform == "win32" else "bin/node"
PROGRAM_DIR_VARS = ("ProgramFiles", "ProgramFiles(x86)") if sys.platform == "win32" else ()
HOOK_SHELL = "powershell" if sys.platform == "win32" else "sh"
CODEX_SHELL_POSIX = sys.platform != "win32"  # False: Codex runs commands in PowerShell or cmd, where a backslash is no escape
PIPE_PREFIX = "\\\\.\\pipe\\"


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


# The \\?\ (or \\?\UNC\) prefix written with single backslashes, or doubled as repr() writes them in an OSError's text.
LONG_PREFIX = re.compile(r"(\\\\?)\1\?\1(UNC\1)?")


def windows_plain_text(text):
    r"""text with the \\?\ prefixes of the paths in it taken out, as windows_plain_path does for one path."""
    return LONG_PREFIX.sub(lambda m: m.group(1) * 2 if m.group(2) else "", text)


def windows_pipe_name(path):
    name = path[len(PIPE_PREFIX):]
    return (path[:len(PIPE_PREFIX)].lower() == PIPE_PREFIX and bool(name) and "\\" not in name and "\0" not in path
            and len(path) <= 256)


# A \\?\ or \\.\ prefix with its drive or UNC\server\share, a \\server\share, or a drive; a prefix may come with its
# doubled slashes joined into one.
_WINDOWS_ROOT = re.compile(r"[\\/]{1,2}[?.][\\/](?:unc[\\/][^\\/:]*[\\/][^\\/:]*|[a-z]:)?|[\\/]{2}[^\\/:]+[\\/][^\\/:]*|[a-z]:",
                           re.IGNORECASE)


def windows_name_alias(path):
    r"""path with each name past its root (_WINDOWS_ROOT) without the trailing dots and spaces Windows drops when it
    opens it; None when such a name holds a colon, which no file name can: a stream or attribute of a file or folder,
    .env::$DATA being .env itself. String work only, so it runs on every platform."""
    text = os.fspath(path)
    root = _WINDOWS_ROOT.match(text)
    start = root.end() if root else 0
    if ":" in text[start:]:
        return None
    # A name of dots and spaces alone ("...", " .") is kept as it is: dropping it would let a ".." after it climb
    # out of the folder before it, so C:/Users/me/.ssh/ ./../config would no longer lie in .ssh.
    parts = re.split(r"([\\/])", text[start:])
    return text[:start] + "".join(part.rstrip(". ") or part for part in parts)


def posix_cli_dirs(home):
    """The native installers' ~/.local/bin; Homebrew's and the system's bin directories."""
    return [(home / ".local/bin", "")], [(Path("/opt/homebrew/bin"), ""), (Path("/usr/local/bin"), "")]


def windows_cli_dirs(home, environ):
    r"""Claude Code's native installer: %USERPROFILE%\.local\bin\claude.exe; Codex's: a junction
    %LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe; npm's global shims: %APPDATA%\npm\<name>.cmd. Also the
    shim folders of winget, Scoop, pnpm and Volta, which a user who installs one while agentd runs has on PATH only
    after agentd restarts."""
    appdata = Path(environ["APPDATA"])
    local = Path(environ["LOCALAPPDATA"])
    scoop = Path(environ["SCOOP"]) if environ.get("SCOOP") else home / "scoop"
    return ([(home / ".local/bin", ".exe"), (local / "Programs/OpenAI/Codex/bin", ".exe"),
             (local / "Microsoft/WinGet/Links", ".exe"), (scoop / "shims", ".exe")],
            [(appdata / "npm", ".cmd"), (local / "pnpm", ".cmd"), (local / "Volta/bin", ".cmd")])


def windows_shell_quote(arg):
    return subprocess.list2cmdline([arg])


def windows_batch_line(argv):
    """The command line that hands argv whole to a .cmd or .bat: cmd.exe reads & ^ < > | as text inside quotes, and
    %%cd:~,% is an empty expansion that leaves the % before the next letter alone. ValueError for a line break, which ends
    the line there."""
    if any(c in arg for arg in argv for c in "\r\n"):
        raise ValueError("a line break in an argument of a command script")

    def quote(arg):
        doubled = re.sub(r'(\\*)("|\Z)', lambda m: m[1] * 2 + m[2] * 2, arg)
        return '"' + doubled.replace("%", "%%cd:~,%") + '"'
    shell = ntpath.join(os.environ["SystemRoot"], "System32", "cmd.exe")
    return f'"{shell}" /e:ON /v:OFF /d /c "{" ".join(map(quote, argv))}"'


if sys.platform == "win32":
    def agent_cli_dirs(): return windows_cli_dirs(Path.home(), os.environ)
else:
    def agent_cli_dirs(): return posix_cli_dirs(Path.home())

if sys.platform == "win32":
    long_path, plain_path, plain_text = windows_long_path, windows_plain_path, windows_plain_text
    name_alias = windows_name_alias
    def command_line(cmd): return cmd
    def cli_command(argv):
        argv = [shutil.which(argv[0]) or argv[0], *argv[1:]]
        return windows_batch_line(argv) if argv[0].lower().endswith((".cmd", ".bat")) else argv
    shell_quote = windows_shell_quote
    def reread_timezone(): pass
    private_ipc_endpoint = windows_pipe_name
else:
    def long_path(path): return os.fspath(path)
    def plain_path(path): return os.fspath(path)
    def plain_text(text): return text
    def name_alias(path): return os.fspath(path)
    def command_line(cmd): return shlex.split(cmd)
    def cli_command(argv): return argv
    shell_quote = shlex.quote
    def reread_timezone(): time.tzset()

if sys.platform == "win32":
    from infra.platform.windows import (child_environment, clone_file, connect_ipc, connect_ipc_until, connect_tcp,
                                        dir_lock_path, dir_may_be_locked, interrupt_socket, launch_desktop_app,
                                        lock_dir, lock_file, machine_memory, make_private_dir, make_private_tree,
                                        new_group_options, on_stop_signals, open_private_file, own_memory,
                                        owned_by_current_user, private_mode, read_ac_power, release_group, secret_store,
                                        serve_ipc, set_private_mode, signal_group, start_menu_programs, stop_own_group,
                                        store_app_folders, sync_directory, track_group, unlock_file, user_app_dir, watch_parent)
else:
    from infra.platform.posix import (child_environment, clone_file, connect_ipc, connect_ipc_until, connect_tcp,
                                      dir_lock_path, dir_may_be_locked, interrupt_socket, launch_desktop_app, lock_dir,
                                      lock_file, machine_memory, make_private_dir, make_private_tree, new_group_options,
                                      on_stop_signals, open_private_file, own_memory, owned_by_current_user,
                                      private_ipc_endpoint, private_mode, read_ac_power, release_group, secret_store,
                                      serve_ipc, set_private_mode, signal_group, start_menu_programs, stop_own_group,
                                      store_app_folders, sync_directory, track_group, unlock_file, user_app_dir, watch_parent)


def run_tree(argv, timeout, **options):
    """subprocess.run(argv, capture_output=True, timeout=timeout, **options), except that a timeout ends the child's
    whole tree: an npm .cmd shim's node, which keeps the pipes open after cmd.exe ends, too."""
    with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **options, **new_group_options()) as proc:
        try:
            track_group(proc)
            out, err = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                signal_group(proc, force=True)
            except (ProcessLookupError, PermissionError):
                proc.kill()
            out, err = proc.communicate()
            raise subprocess.TimeoutExpired(argv, timeout, out, err) from None
        except BaseException:
            # Leaving the with block waits for the child, so it ends first.
            try:
                signal_group(proc, force=True)
            except OSError:
                pass
            proc.kill()
            raise
        finally:
            release_group(proc)
    return subprocess.CompletedProcess(argv, proc.returncode, out, err)


_ac_power = [None, None]  # [read_ac_power's last answer, clock time it was read or None]


def on_ac_power(clock=time.monotonic):
    now = clock()
    if _ac_power[1] is None or now - _ac_power[1] >= AC_POWER_TTL:
        _ac_power[:] = [read_ac_power(), now]
    return _ac_power[0]

