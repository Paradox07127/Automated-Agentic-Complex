"""The kernels store the credentials: nothing here reads them."""
import asyncio
import json
import logging
from pathlib import Path
import subprocess
import threading
import time
import webbrowser

from character_agent.harness import deepseek
from character_agent.harness.codex_client import AppServer, app_server_argv, handshake
from character_agent.harness.discovery import _probe
from character_agent.harness.stdio import RpcError, RunnerFailure, on_loop, refuse
from character_agent.harness.transport import NATIVE_HOME_VAR, runner_environment
from fsutil import atomic_write_json, read_json
from infra.fault import slip
from infra.platform import make_private_dir, release_group, run_tree, signal_group, start_group, track_group

TIMEOUT = 300  # seconds a sign-in waits for the browser
EXIT_WAIT = 5  # seconds a sign-in CLI has to exit by itself once its output ends
STATUS_SECONDS = 60
DEEPSEEK_SECONDS = 600  # while it is signed in: each look starts dsh, about a second of work
# Codex otherwise writes its tokens to CODEX_HOME/auth.json; "keyring" fails instead of falling back to the file.
CODEX_CONFIG = 'cli_auth_credentials_store = "keyring"\n'


class KernelLogin:
    def __init__(self, state_dir, *, open_url=webbrowser.open, on_acp_login=None, on_change=None, on_login=None):
        self.root = Path(state_dir) / "kernel-login"
        self.open_url = open_url
        self.on_acp_login = on_acp_login
        self.on_change = on_change
        self.on_login = on_login
        self.lock = threading.Lock()
        self.attempt = None
        self.error = None
        self.detail = None
        self.status = {}
        self.probing = {}

    def home(self, backend):
        path = self.root / backend
        make_private_dir(self.root)
        make_private_dir(path)
        if backend == "codex" and not (path / "config.toml").exists():
            (path / "config.toml").write_text(CODEX_CONFIG, encoding="utf-8")
        return path

    def deepseek_patch(self):
        return deepseek.credentials_patch(self.home("deepseek"))

    def _env(self, backend):
        env = runner_environment(self.root / "run", auth_mode="product_login")
        env[NATIVE_HOME_VAR[backend]] = str(self.home(backend))
        return env

    def public(self):
        with self.lock:
            attempt = self.attempt
            return {"pending": {"backend": attempt["backend"], "acp_agent": attempt["acp_agent"]} if attempt else None,
                    "error": self.error, "detail": self.detail,
                    "accounts": {b: {k: s[k] for k in ("signed_in", "email", "plan")} for b, s in self.status.items()
                                 if s["signed_in"] is not None}}

    def signed_in(self, backend, cli, wait):
        """Whether the app's profile of `backend` is signed in; None while no probe has answered."""
        with self.lock:
            known = self.status.get(backend)
            seconds = DEEPSEEK_SECONDS if backend == "deepseek" and known and known["signed_in"] else STATUS_SECONDS
            stale = known is None or time.monotonic() - known["at"] >= seconds
            if stale and backend not in self.probing:
                done = self.probing[backend] = threading.Event()
                threading.Thread(target=self._refresh, args=(backend, cli, done), daemon=True).start()
            if known is not None or not wait:
                return None if known is None else known["signed_in"]
            done = self.probing[backend]
        done.wait()
        with self.lock:
            known = self.status.get(backend)
        return None if known is None else known["signed_in"]

    def _refresh(self, backend, cli, done):
        try:
            value = self._probe(backend, cli)
            with self.lock:
                if self.probing.get(backend) is not done:
                    return
                self.status[backend] = {**(value or self.status.get(backend) or {"signed_in": None, "email": None, "plan": None}),
                                        "at": time.monotonic()}
        finally:
            with self.lock:
                if self.probing.get(backend) is done:
                    del self.probing[backend]
                done.set()
        if self.on_change:
            self.on_change()

    def _probe(self, backend, cli):
        """None without an answer."""
        if backend == "deepseek":
            signed = deepseek.signed_in(cli)
            return None if signed is None else {"signed_in": signed, "email": None, "plan": None}
        env = {NATIVE_HOME_VAR[backend]: str(self.home(backend))}
        try:
            if backend == "claude":
                result = json.loads(_probe([cli, "auth", "status", "--json"], backend, 8, env).stdout)
                ok = isinstance(result, dict) and result.get("loggedIn") is True
                return {"signed_in": ok, "email": result.get("email") if ok else None,
                        "plan": result.get("subscriptionType") if ok else None}
            ok = _probe([cli, "login", "status"], backend, 8, env).returncode == 0
            path = self.home(backend) / "account.json"
            account = read_json(path) if ok and path.exists() else {}
            return {"signed_in": ok, "email": account.get("email"), "plan": account.get("plan")}
        except (OSError, subprocess.TimeoutExpired):
            return None
        except ValueError:
            return {"signed_in": False, "email": None, "plan": None}

    def start(self, backend, cli=None, *, agent=None, method=None):
        with self.lock:
            if self.attempt:
                raise ValueError("login_pending")
            self.attempt = {"backend": backend, "acp_agent": agent["id"] if agent else None, "cancel": threading.Event()}
            self.error = self.detail = None
        target = {"codex": self._codex, "claude": self._claude, "deepseek": self._deepseek}.get(backend) or self._acp
        args = (cli,) if agent is None else (agent, method)
        threading.Thread(target=self._run, args=(backend, target, args), daemon=True, name="kernel-login").start()
        return self.public()

    def _run(self, backend, target, args):
        error = detail = None
        try:
            target(*args)
        except LoginFailed as failure:
            error, detail = failure.code, failure.detail
        except Exception as failure:
            logging.getLogger(__name__).info("sign-in failed: %s", type(failure).__name__, extra=slip(failure))
            error = "login_failed"
        finally:
            with self.lock:
                cancelled = self.attempt.get("cancelled")
                self.attempt = None
                self.error, self.detail = (None, None) if cancelled else (error, detail)
                self.status.pop(backend, None)
                self.probing.pop(backend, None)
            if self.on_login and not cancelled and error is None:
                try:
                    self.on_login(backend)
                except (OSError, ValueError):
                    self.error = "login_not_saved"
            if self.on_change:
                self.on_change()

    def cancel(self):
        with self.lock:
            attempt = self.attempt
            if attempt is not None:
                attempt["cancelled"] = True
        if attempt is not None:
            _stop(attempt)
        return self.public()

    def _spawn(self, argv, env):
        proc = start_group(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                           env=env, cwd=str(self.root / "run" / "workspace"), close_fds=True)
        track_group(proc)
        with self.lock:
            self.attempt["proc"] = proc
            cancelled = self.attempt.get("cancelled")
        if cancelled:
            _stop(self.attempt)
        return proc

    def _codex(self, cli):
        env = self._env("codex")

        async def login():
            server = AppServer(app_server_argv(cli, {}), env, str(self.root / "run" / "workspace"), refuse)
            try:
                await server.start()
                await handshake(server, experimental=False)
                started = await server.request("account/login/start", {"type": "chatgpt"})
                if not await asyncio.to_thread(self.open_url, started["authUrl"]):
                    raise LoginFailed("browser_unavailable")
                async with asyncio.timeout(TIMEOUT):
                    while (event := await server.next_event())[0] != "account/login/completed":
                        pass
                if not event[1].get("success"):
                    raise LoginFailed("login_denied")
                return (await server.request("account/read", {})).get("account") or {}
            except (TimeoutError, RunnerFailure) as error:
                raise LoginFailed("login_rejected" if isinstance(error, RpcError) else "login_timeout"
                                  if str(error) in ("", AppServer.TIMEOUT) else "login_failed") from None
            finally:
                await server.disconnect(0, 0)
        with self.lock:
            task = self.attempt["task"] = on_loop(login())
            if self.attempt.get("cancelled"):
                task.cancel()
        account = task.result()
        atomic_write_json(self.home("codex") / "account.json", {"email": account.get("email"), "plan": account.get("planType")})

    def _claude(self, cli):
        proc = self._spawn([cli, "auth", "login", "--claudeai"], self._env("claude"))
        self._wait(proc)

    def _deepseek(self, command):
        deepseek.wait_for_desktop_login(command, self._cancel(), LoginFailed, TIMEOUT)

    def _acp(self, agent, method):
        if method.get("type") == "terminal":
            env = {**runner_environment(self.root / "run", auth_mode="existing_login"), **agent["env"], **method.get("env", {})}
            self._wait(self._spawn([*agent["command"], *method.get("args", [])], env))
        else:
            from character_agent.harness.acp_agents import authenticate
            cancel = self._cancel()
            refused = authenticate(agent["command"], agent["env"], method["id"], TIMEOUT, cancel)
            if refused is not None:
                raise LoginFailed("login_denied", refused or None)
        if self.on_acp_login:
            self.on_acp_login(agent["id"], True)

    def _cancel(self):
        with self.lock:
            cancel = self.attempt["cancel"]
        if cancel.is_set():
            raise LoginFailed("login_cancelled")
        return cancel

    def _wait(self, proc):
        output = threading.Thread(target=proc.stdout.read, daemon=True)
        output.start()
        try:
            output.join(TIMEOUT)
            if output.is_alive():
                raise LoginFailed("login_timeout")
            try:
                code = proc.wait(EXIT_WAIT)  # killed before it exits, a signed-in CLI would read as denied
            except subprocess.TimeoutExpired:
                code = None
        finally:
            _stop({"proc": proc})
        if code != 0:
            raise LoginFailed("login_denied")

    def logout(self, backend, cli=None, *, agent=None):
        if backend == "deepseek":
            raise ValueError("logout_unsupported")
        if backend == "acp":
            from character_agent.harness.acp_agents import logout
            if not logout(agent["command"], agent["env"]):
                raise ValueError("logout_unsupported")
            if self.on_acp_login:
                self.on_acp_login(agent["id"], False)
        else:
            argv = [cli, "logout"] if backend == "codex" else [cli, "auth", "logout"]
            try:
                result = run_tree(argv, 30, env=self._env(backend), stdin=subprocess.DEVNULL,
                                  cwd=str(self.root / "run" / "workspace"))
            except subprocess.TimeoutExpired:
                raise ValueError("logout_failed") from None
            if result.returncode != 0:
                raise ValueError("logout_failed")
            (self.home(backend) / "account.json").unlink(missing_ok=True)
        with self.lock:
            self.error = self.detail = None
            self.status.pop(backend, None)
            self.probing.pop(backend, None)
        return self.public()


class LoginFailed(Exception):
    def __init__(self, code, detail=None):
        super().__init__(code)
        self.code, self.detail = code, detail


def _stop(attempt):
    proc = attempt.get("proc")
    if attempt.get("cancel"):
        attempt["cancel"].set()
    if attempt.get("task"):
        attempt["task"].cancel()
    if proc is None:
        return
    try:
        signal_group(proc, force=True)  # also when the CLI itself has ended: its helpers can live on
    except (ProcessLookupError, PermissionError):  # Darwin's EPERM: only exiting members are left
        pass
    proc.wait()
    release_group(proc)
