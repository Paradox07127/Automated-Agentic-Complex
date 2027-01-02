import asyncio
from contextlib import ExitStack, suppress
import ctypes as C
import errno
import fcntl
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import stat
import subprocess
import tempfile
import threading
import time

from infra.platform._common import _declare, _unavailable


def lock_file(file, blocking=True):
    fcntl.flock(file, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)


def unlock_file(file):
    fcntl.flock(file, fcntl.LOCK_UN)


def make_private_dir(path):
    os.makedirs(path, mode=0o700, exist_ok=True)
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        if os.fstat(fd).st_uid != os.getuid():
            raise PermissionError(errno.EPERM, "not owned by the current user", str(path))
        os.fchmod(fd, 0o700)
    finally:
        os.close(fd)


def make_private_tree(path):
    os.chmod(path, 0o700, follow_symlinks=False)
    for root, directories, files in os.walk(path, followlinks=False):
        for name in directories + files:
            child = Path(root) / name
            mode = child.lstat().st_mode
            if stat.S_ISDIR(mode):
                os.chmod(child, 0o700, follow_symlinks=False)
            elif stat.S_ISREG(mode):
                os.chmod(child, 0o600, follow_symlinks=False)


def open_private_file(path, flags):
    # NONBLOCK keeps a FIFO from hanging the open.
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600)


def owned_by_current_user(info):
    return info.st_uid == os.getuid()


def private_mode(info):
    return not info.st_mode & 0o077


def set_private_mode(fd, mode):
    os.fchmod(fd, mode)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def held_open(error):
    return False


def new_group_options():
    return {"start_new_session": True}


# Ends the groups it was told of once agentd, whose end of the pipe is the only one, is gone.
GUARD = """groups=' '
while read -r sign pid; do
  if [ "$sign" = + ]; then groups="$groups$pid "; else groups="${groups%% $pid *} ${groups#* $pid }"; fi
done
[ -n "${groups# }" ] || exit
for signal in TERM KILL; do for pid in $groups; do kill -$signal -- -$pid; done; sleep 2; done"""
_guard, _groups, _guard_lock = None, set(), threading.Lock()


def _tell_guard(*lines):
    global _guard
    if _guard is None or _guard.poll() is not None:
        _guard = subprocess.Popen(["/bin/sh", "-c", GUARD], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL, bufsize=0, start_new_session=True)
        lines = [f"+ {pid}\n" for pid in _groups]
    for line in lines:
        _guard.stdin.write(line.encode())


def track_group(proc):
    with _guard_lock:
        _groups.add(proc.pid)
        _tell_guard(f"+ {proc.pid}\n")


def signal_group(proc, force=False):
    os.killpg(proc.pid, signal.SIGKILL if force else signal.SIGTERM)


def start_group(command, **options):
    return subprocess.Popen(command, **options, **new_group_options())


def end_group(proc, grace):
    deadline = time.monotonic() + grace
    try:
        signal_group(proc)
        while time.monotonic() < deadline:
            # The leader's zombie would keep its group alive.
            try:
                os.waitpid(proc.pid, os.WNOHANG)
            except ChildProcessError:
                pass
            os.killpg(proc.pid, 0)
            time.sleep(0.05)
        signal_group(proc, force=True)
    # macOS answers EPERM for a group whose only members left are zombies.
    except (ProcessLookupError, PermissionError):
        pass


def release_group(proc):
    with _guard_lock:
        if proc.pid in _groups:
            _groups.remove(proc.pid)
            _tell_guard(f"- {proc.pid}\n")


class _UnixServer:
    def __init__(self, server, directory):
        self.server, self.directory = server, directory

    def close(self):
        self.server.close()
        shutil.rmtree(self.directory, ignore_errors=True)


async def serve_ipc(handle_connection, prefix, limit=2 ** 16):
    # Not gettempdir(): a runner's TMPDIR is too deep for the unix socket path limit.
    directory = tempfile.mkdtemp(prefix=prefix, dir="/tmp")
    path = os.path.join(directory, "mcp.sock")
    try:
        server = await asyncio.start_unix_server(handle_connection, path, limit=limit)
    except BaseException:
        shutil.rmtree(directory, ignore_errors=True)
        raise
    return _UnixServer(server, directory), path


class _SocketConnection:
    def __init__(self, sock):
        self.sock, self.reader = sock, sock.makefile("rb")

    def write(self, data):
        self.sock.sendall(data)

    def readline(self, limit):
        return self.reader.readline(limit)

    def close(self):
        self.reader.close()
        self.sock.close()


def connect_ipc(address):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(address)
    return _SocketConnection(sock)


class _DeadlineSocket:
    def __init__(self, sock, deadline):
        self.sock, self.deadline = sock, deadline

    def _wait(self):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise socket.timeout()
        self.sock.settimeout(remaining)

    def send(self, data):
        self._wait()
        self.sock.sendall(data)

    def recv(self, size):
        self._wait()
        return self.sock.recv(size)

    def close(self):
        self.sock.close()


def connect_ipc_until(address, deadline):
    connection = _DeadlineSocket(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM), deadline)
    try:
        connection._wait()
        connection.sock.connect(address)
    except BaseException:
        connection.close()
        raise
    return connection


def private_ipc_endpoint(path):
    info = os.lstat(path)
    return stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid()


def lower_priority():
    os.nice(10)


def clone_file(source, destination):
    clone = C.CDLL(None, use_errno=True).clonefile
    _declare(clone, C.c_int, C.c_char_p, C.c_char_p, C.c_int)
    if clone(os.fsencode(source), os.fsencode(destination), 0) == 0:
        return True
    error = C.get_errno()
    if error not in {errno.EXDEV, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS}:
        raise OSError(error, os.strerror(error), str(destination))
    return False


def user_app_dir(mac_dir, windows_name, local=False):
    return Path(mac_dir).expanduser()


connect_tcp = socket.create_connection


def interrupt_socket(sock):
    sock.shutdown(socket.SHUT_RDWR)


def child_environment(tmp):
    return {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": str(tmp)}


def port_program(port):
    return None


def store_app_folders(prefix):
    return []


def start_menu_app_ids(name):
    return []


class _Usage(C.Structure):
    # rusage_info_v0 of <sys/resource.h>, its fields before and after phys_footprint in one each.
    _fields_ = [("before", C.c_uint8 * 72), ("phys_footprint", C.c_uint64), ("after", C.c_uint64 * 2)]


def own_memory():
    usage = _Usage()
    if C.CDLL(None).proc_pid_rusage(os.getpid(), 0, C.byref(usage)): raise OSError("proc_pid_rusage failed")
    return usage.phys_footprint


def font_folders():
    return [Path("/System/Library/Fonts"), Path("/Library/Fonts"), Path.home() / "Library/Fonts", *Path("/System/Library/AssetsV2").glob("com_apple_MobileAsset_Font*")]


def machine_memory():
    return os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")


def windows_desktop_app_dirs(**_kwargs):
    return []


def store_app_data_dirs(prefixes, subpath):
    return []


def acp_search_dirs(cli_dirs):
    home = Path.home()
    candidates = [Path(d) for d in cli_dirs]
    candidates.extend((
        home / ".npm-global/bin",
        home / ".bun/bin",
        home / ".cargo/bin",
        home / ".opencode/bin",
        home / ".volta/bin",
        home / "Library/pnpm",
    ))
    for base, pattern in (
        (home / ".nvm/versions/node", "*/bin"),
        (home / ".fnm/node-versions", "*/installation/bin"),
        (home / "Library/Application Support/fnm/node-versions", "*/installation/bin"),
    ):
        with suppress(OSError):
            candidates.extend(sorted(base.glob(pattern), reverse=True))
    for app_root in (Path("/Applications"), home / "Applications"):
        candidates.extend((
            app_root / "DeepSeek Harness.app/Contents/Resources/runtime/cli/bin",
            app_root / "Antigravity.app/Contents/Resources/app/bin",
        ))
    result, seen = [], set()
    for folder in candidates:
        text = str(folder)
        if text not in seen:
            seen.add(text)
            result.append(text)
    return result


def launch_desktop_app(bundle_id, windows_relpath, *, display_names=(), store_prefixes=()):
    return subprocess.run(["open", "-b", bundle_id], capture_output=True, timeout=30).returncode == 0


def watch_parent(pid, stop):
    kq = select.kqueue()
    event = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                          flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT, fflags=select.KQ_NOTE_EXIT)
    try:
        kq.control([event], 0, 0)
    except ProcessLookupError:
        kq.close(); stop(); return
    # The parent may have exited between the caller's getppid check and registration.
    if os.getppid() != pid:
        kq.close(); stop(); return
    threading.Thread(target=lambda: (kq.control(None, 1, None), kq.close(), stop()), daemon=True).start()


class Keychain:
    def __init__(self, service="Agentic Complex"):
        self.service = service
        self.keychain = None
        cf = self.cf = C.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        sec = self.security = C.CDLL("/System/Library/Frameworks/Security.framework/Security")
        ptr, index = C.c_void_p, C.c_long
        _declare(cf.CFStringCreateWithCString, ptr, ptr, C.c_char_p, C.c_uint32)
        _declare(cf.CFDataCreate, ptr, ptr, C.c_char_p, index)
        _declare(cf.CFDictionaryCreate, ptr, ptr, C.POINTER(ptr), C.POINTER(ptr), index, ptr, ptr)
        self.key_callbacks = C.c_char.in_dll(cf, "kCFTypeDictionaryKeyCallBacks")
        self.value_callbacks = C.c_char.in_dll(cf, "kCFTypeDictionaryValueCallBacks")
        _declare(cf.CFArrayCreate, ptr, ptr, C.POINTER(ptr), index, ptr)
        _declare(cf.CFDataGetLength, index, ptr)
        _declare(cf.CFDataGetBytePtr, ptr, ptr)
        _declare(cf.CFRelease, None, ptr)
        _declare(sec.SecKeychainCopyDefault, C.c_int32, C.POINTER(ptr))
        _declare(sec.SecItemAdd, C.c_int32, ptr, ptr)
        _declare(sec.SecItemUpdate, C.c_int32, ptr, ptr)
        _declare(sec.SecItemCopyMatching, C.c_int32, ptr, C.POINTER(ptr))
        _declare(sec.SecItemDelete, C.c_int32, ptr)
        self.keys = {key: ptr.in_dll(sec, key).value for key in (
            "kSecClass", "kSecClassGenericPassword", "kSecAttrService", "kSecAttrAccount", "kSecValueData",
            "kSecReturnData", "kSecUseKeychain", "kSecMatchSearchList")}
        self.true = ptr.in_dll(cf, "kCFBooleanTrue").value
        # The daemon reports a locked keychain or an untrusted caller to settings without opening a dialog.
        _declare(sec.SecKeychainSetUserInteractionAllowed, C.c_int32, C.c_ubyte)
        self._check(sec.SecKeychainSetUserInteractionAllowed(False))

    @staticmethod
    def _check(status):
        if status:
            raise _unavailable() from OSError(status, "Keychain")

    def _item(self, name, operation, value=None):
        cf, sec, keys = self.cf, self.security, self.keys
        with ExitStack() as stack:
            def owned(ref):
                stack.callback(cf.CFRelease, ref)
                return ref

            def dictionary(fields):
                pointers = C.c_void_p * len(fields)
                return owned(cf.CFDictionaryCreate(None, pointers(*(keys[k] for k in fields)),
                                                   pointers(*fields.values()), len(fields),
                                                   C.byref(self.key_callbacks), C.byref(self.value_callbacks)))

            keychain = self.keychain
            if keychain is None:
                keychain = C.c_void_p()
                self._check(sec.SecKeychainCopyDefault(C.byref(keychain)))
                owned(keychain)
            item = {"kSecClass": keys["kSecClassGenericPassword"]}
            for attr, text in (("kSecAttrService", self.service), ("kSecAttrAccount", name)):
                item[attr] = owned(cf.CFStringCreateWithCString(None, text.encode(), 0x08000100))
            search = owned(cf.CFArrayCreate(None, C.byref(keychain), 1, None))
            query = {**item, "kSecMatchSearchList": search}
            if operation == "get":
                query["kSecReturnData"] = self.true
                data = C.c_void_p()
                status = sec.SecItemCopyMatching(dictionary(query), C.byref(data))
                if status == -25300:  # errSecItemNotFound
                    return None
                self._check(status)
                owned(data)
                return C.string_at(cf.CFDataGetBytePtr(data), cf.CFDataGetLength(data))
            if operation == "delete":
                status = sec.SecItemDelete(dictionary(query))
                if status != -25300:
                    self._check(status)
                return
            data = owned(cf.CFDataCreate(None, value, len(value)))
            attrs = {"kSecValueData": data}
            status = sec.SecItemAdd(dictionary({**item, **attrs, "kSecUseKeychain": keychain}), None)
            if status == -25299:  # errSecDuplicateItem
                status = sec.SecItemUpdate(dictionary(query), dictionary(attrs))
            self._check(status)

    def put(self, name, value):
        self._item(name, "put", value)

    def get(self, name):
        return self._item(name, "get")

    def delete(self, name):
        self._item(name, "delete")


def secret_store(directory):
    return Keychain()
