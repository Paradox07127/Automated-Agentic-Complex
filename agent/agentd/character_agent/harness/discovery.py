import asyncio
from concurrent.futures import Future, as_completed, wait as wait_all
import copy
import json
import logging
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import threading
import tempfile
import time

from fsutil import atomic_write_json, read_json
from infra.platform import agent_cli_dirs, desktop_agent_clis, run_tree

from .codex_client import AppServer, app_server_argv, handshake
from .stdio import RunnerFailure, on_loop, refuse
from .transport import runner_environment

LOG = logging.getLogger(__name__)


def _probe(argv, backend, timeout, env=()):
    with tempfile.TemporaryDirectory(prefix='.agentic-complex-native-probe-', ignore_cleanup_errors=True) as directory:
        root = Path(directory)
        protected_env = {**runner_environment(root, auth_mode='existing_login'), **dict(env)}
        if backend == 'codex':
            argv = [argv[0], '-c', 'sqlite_home='+json.dumps(str(root/'sqlite')),
                    '-c', 'log_dir='+json.dumps(str(root/'logs')), *argv[1:]]
        return run_tree(argv, timeout, text=True, env=protected_env, cwd=root/'workspace', encoding="utf-8")


def _own_provider(path, seconds):
    """Whether the user's Codex configuration names a provider that takes no OpenAI sign-in."""
    async def asked():
        with tempfile.TemporaryDirectory(prefix='.agentic-complex-native-probe-', ignore_cleanup_errors=True) as directory:
            root = Path(directory)
            env = runner_environment(root, auth_mode='existing_login')
            # Codex's own state database: with an empty one app-server reads all of the user's sessions first.
            server = AppServer(app_server_argv(str(path), {'log_dir': str(root/'logs'), 'check_for_update_on_startup': False,
                                                           'analytics.enabled': False}), env, str(root/'workspace'), refuse)
            try:
                async with asyncio.timeout(seconds):
                    await server.start()
                    await handshake(server)
                    return (await server.request('account/read', {})).get('requiresOpenaiAuth') is False
            except (RunnerFailure, TimeoutError):
                return False
            finally:
                await server.disconnect()
    return on_loop(asked()).result()


def native_status(path, backend):
    """Return only auth category/boolean. Account identities never leave here."""
    deadline = time.monotonic() + 8
    argv = [str(path), "auth", "status", "--json"] if backend == "claude" else [str(path), "login", "status"]
    try:
        process = _probe(argv, backend, 8)
        if backend == "claude":
            result = json.loads(process.stdout)
            mode = result.get("authMethod")
            mode = mode if mode in ("claude.ai", "api_key", "oauth_token", "api_key_helper", "third_party", "none") else "unknown"
            authenticated = process.returncode == 0 and result.get("loggedIn") is True
        else:
            output = (process.stdout + "\n" + process.stderr).lower()
            mode = "chatgpt" if "chatgpt" in output else "api_key" if "api key" in output \
                else "access_token" if "access token" in output else "unknown"
            authenticated = process.returncode == 0
            if not authenticated and _own_provider(path, deadline - time.monotonic()):
                authenticated, mode = True, "own_provider"
        return {"authenticated": authenticated, "auth_mode": "existing_login" if authenticated else "none",
                "auth_method": mode if authenticated else "none"}
    except (OSError, ValueError, AttributeError, subprocess.TimeoutExpired):
        return {"authenticated": False, "auth_mode": "none", "auth_method": "unknown", "auth_error": "status_unavailable"}


def runtime_version(path, backend, timeout=5):
    try:
        result = _probe([str(path), "--version"], backend, timeout)
        pattern = r"^(\d+\.\d+\.\d+)(?:\s|$)" if backend == "claude" else r"^codex-cli\s+(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)"
        found = re.search(pattern, result.stdout.strip())
        return found.group(1) if result.returncode == 0 and found else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def entry_supported(path, backend):
    argv = [str(path), "--help"] if backend == "claude" else [str(path), "app-server", "--help"]
    try:
        result = _probe(argv, backend, 5)
        return result.returncode == 0 and ("--input-format" in result.stdout and "--output-format" in result.stdout
                                           if backend == "claude" else "--listen" in result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return False


def _start(fn, *args):
    """A shareable answer on a daemon thread: agentd's exit would wait for ThreadPoolExecutor's workers."""
    reply = Future()

    def run():
        try:
            reply.set_result(fn(*args))
        except BaseException as exc:
            reply.set_exception(exc)

    threading.Thread(target=run, name="runtime-discovery", daemon=True).start()
    return reply


def _results(replies):
    wait_all(replies)
    return [reply.result() for reply in replies]


AUTH_KEYS = ("authenticated", "auth_mode", "auth_method", "auth_error")
SCAN_SECONDS = 600
LOGIN_SECONDS = 30


def _runnable(path):
    try:
        return path.is_file() and os.access(path, os.X_OK)
    except OSError:
        return False


class DiscoveryService:
    def __init__(self, *, path, on_change=lambda: None, picked=lambda: ()):
        """picked() -> (backend, path) of the executables chosen in the settings."""
        self.path = path
        self.on_change = on_change
        self.picked = picked
        self._lock = threading.Condition()  # probes run outside this lock
        self._checks = {}  # (backend, resolved path) -> one reply shared by the scan and a turn
        self._scanning = threading.Lock()  # one probe run at a time
        self._cached = None
        self._identities = None
        self._login_at = None
        self._scans = 0  # completed scans; counts instead of timestamps so equal clock ticks cannot coalesce
        self._background = None
        self._load()

    def _load(self):
        try:
            value = read_json(self.path)
            runtimes, identities, scanned_at = value["runtimes"], value["identities"], float(value["scanned_at"])
            if not isinstance(runtimes, list) or not isinstance(identities, list) or len(runtimes) != len(identities) or \
                    not all(isinstance(row, dict) and isinstance(row.get("path"), str) and
                            row.get("backend") in ("codex", "claude") and row.get("runtime_source") != "bundled"
                            for row in runtimes):
                raise ValueError("invalid_runtime_discovery")
            identities = [tuple(identity) if identity is not None else None for identity in identities]
        except (OSError, ValueError, KeyError, TypeError):
            return
        self._cached, self._identities = {"runtimes": runtimes, "scanned_at": scanned_at}, identities
        self._login_at = scanned_at

    @staticmethod
    def _identity(path):
        try:
            info = Path(path).stat()
            if not stat.S_ISREG(info.st_mode) or not os.access(path, os.X_OK):
                return None
            return (str(Path(path).resolve()), info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
        except OSError:
            return None

    def _inspect(self, candidate):
        backend, source, path = candidate
        supported = entry_supported(path, backend)
        return {"backend": backend, "runtime_source": source, "path": str(path.absolute()),
                "version": runtime_version(path, backend) or "unknown", "entry_supported": supported,
                "reason": None if supported else "runtime_protocol_unavailable", **self._login(str(path.absolute()), backend)}

    def _login(self, path, backend):
        """native_status, or its last answer while it gives none."""
        login, known = native_status(path, backend), self._cached
        if "auth_error" in login and known is not None:
            row = next((row for row in known["runtimes"] if (row["backend"], row["path"]) == (backend, path)), login)
            return {key: row[key] for key in AUTH_KEYS if key in row}
        return login

    def _local_candidates(self):
        result = []
        native, managers = agent_cli_dirs()
        known = {"codex": managers + native, "claude": native + managers}
        for backend, dirs in known.items():
            paths = [directory / (backend + suffix) for directory, suffix in dirs]
            entry = shutil.which(backend)
            if entry:
                paths.insert(0, Path(entry))
            result.extend((backend, "local_cli", path) for path in paths)
        result.extend((backend, "app_cli", path) for backend, path in desktop_agent_clis())
        result.extend((backend, "local_cli", Path(path)) for backend, path in self.picked())
        return result

    def _picked_unscanned(self):
        """Whether a picked executable can run and no scan has looked at it."""
        return any(_runnable(Path(path)) and not any(
            row["backend"] == backend and Path(row["path"]).resolve() == Path(path).resolve() for row in self._cached["runtimes"])
            for backend, path in self.picked())

    def first_scan(self, backend):
        """Yield this engine's probes as they answer, sharing them with the inventory already starting."""
        with self._lock:
            self._lock.wait_for(lambda: self._checks or self._cached is not None or self._background is None)
            if self._cached is not None:
                return self._current_rows()[0]
            replies = [reply for (name, _), reply in self._checks.items() if name == backend]
        return (reply.result() for reply in as_completed(replies))

    def scan(self, refresh=False, *, wait=True, selected=None):
        """Answers from any cache at once; only refresh, no cache at all or a newly picked executable waits for the
        probes, which take seconds. A selected (backend, path) needs only its own reply. An incomplete scan has no scanned_at."""
        called = self._scans
        if not refresh:
            with self._lock:
                rows, changed = self._current_rows() if self._cached is not None else ([], False)
                if self._cached is not None and not self._picked_unscanned():
                    if changed or not self._fresh(self._cached["scanned_at"], SCAN_SECONDS):
                        self._start_background(self._rescan)
                    return {"runtimes": copy.deepcopy(rows), "scanned_at": self._cached["scanned_at"]}
                if not wait or selected:
                    self._start_background(self._rescan)
                    if not selected:
                        return {"runtimes": copy.deepcopy(rows), "scanned_at": None}
                    backend, path = selected
                    if not _runnable(path):
                        return {"runtimes": [], "scanned_at": None}
                    reply = self._check(backend, "local_cli", path) if wait else self._checks.get((backend, path.resolve()))
            if selected:
                return {"runtimes": [reply.result().copy()] if reply and (wait or reply.done()) else [], "scanned_at": None}
        return self._scan(refresh, called)

    def _check(self, backend, source, path):
        """Under _lock. A newly picked program may not be in the scan already under way."""
        key = backend, path.resolve()
        if key not in self._checks:
            self._checks[key] = _start(self._inspect, (backend, source, path))
        return self._checks[key]

    def warm(self):
        with self._lock:
            self._start_background(self._rescan)

    def check_login(self, *, wait=False, stale_only=False):
        """Asks the scanned programs again whether they are signed in; stale_only: not within LOGIN_SECONDS."""
        with self._lock:
            if self._cached is None or stale_only and self._fresh(self._login_at, LOGIN_SECONDS):
                return
            called = self._scans
            if not wait:
                return self._start_background(self._relogin)
        self._relogin(called)

    def _current_rows(self):
        rows = self._cached["runtimes"]
        identities = [self._identity(row["path"]) for row in rows]
        if None in identities:
            return [row for row, identity in zip(rows, identities) if identity is not None], True
        return rows, identities != self._identities

    def _fresh(self, at, seconds):
        """Whether `at` is less than `seconds` ago; a wall clock set back before it expires it as well."""
        return 0 <= time.time() - at < seconds

    def _start_background(self, work):
        if self._background is None:
            def run(called):
                try:
                    work(called)
                finally:
                    with self._lock:
                        self._background = None
                        self._lock.notify_all()
            self._background = threading.Thread(target=run, args=(self._scans,), name="runtime-discovery-refresh", daemon=True)
            self._background.start()

    def _scan(self, refresh, called):
        with self._scanning:
            with self._lock:
                if self._cached is not None and not self._picked_unscanned() and (not refresh or self._scans != called):
                    _, changed = self._current_rows()
                    if not changed:
                        return copy.deepcopy(self._cached)
            now = time.time()
            candidates = {}
            for backend, source, path in self._local_candidates():
                if _runnable(path):
                    key = backend, path.resolve()
                    # A desktop app may put its own CLI on PATH.
                    if source == "app_cli" or key not in candidates:
                        candidates[key] = backend, source, path
            with self._lock:
                checks = [self._check(*candidate) for candidate in candidates.values()]
                self._lock.notify_all()
            try:
                result = _results(checks)
                identities = [self._identity(row['path']) for row in result]
                with self._lock:
                    self._cached = {"runtimes": result, "scanned_at": now}
                    self._identities = identities
                    self._login_at = now
                    self._scans += 1
                    value = copy.deepcopy(self._cached)
            finally:
                with self._lock:
                    # A turn may already be checking a new choice that was not in this scan.
                    picked = {(backend, Path(path).resolve()) for backend, path in self.picked()}
                    self._checks = {key: reply for key, reply in self._checks.items() if key not in candidates and key in picked}
            self._save(value, identities)
            self.on_change()
            return value

    def _save(self, value, identities):
        try:
            atomic_write_json(self.path, {**value, "identities": identities})
        except OSError as exc:
            LOG.warning("runtime discovery not saved: %s", type(exc).__name__)

    def _rescan(self, called):
        self._scan(True, called)

    def _relogin(self, called):
        with self._scanning:
            with self._lock:
                if self._scans != called:
                    return
                rows = self._cached["runtimes"]
            now = time.time()
            logins = _results([_start(self._login, row["path"], row["backend"]) for row in rows])
            with self._lock:
                self._cached = {**self._cached, "runtimes": [
                    {**{k: v for k, v in row.items() if k not in AUTH_KEYS}, **login}
                    for row, login in zip(rows, logins)]}
                self._login_at = now
                value, identities = copy.deepcopy(self._cached), self._identities
            self._save(value, identities)
        self.on_change()
