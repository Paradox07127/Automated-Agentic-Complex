"""The local Claude Code CLI, Codex and ACP agents behind the shared product-facing stream contract."""
from dataclasses import dataclass, field
from pathlib import Path
import sys

from infra.urls import api_url_problem
from tool_gateway.policy import POLICY

from .acp_agents import search_path
from .transport import (STARTUP_TIMEOUT, TOOL_TIMEOUT, HarnessError, ManagedClaudeSession, check_cli_path,
                        check_local_config)


@dataclass(frozen=True)
class ClaudeConfig:
    state_dir: str | Path
    # Empty: the CLI's own model.
    model: str
    api_key: str = field(default="", repr=False)
    python: str = sys.executable
    cli_path: str | None = None
    startup_timeout: float = STARTUP_TIMEOUT
    tool_timeout: float = TOOL_TIMEOUT
    persist_session: bool = False
    # The CLI owns its login.
    auth_mode: str = "existing_login"
    # product_login: Agentic Complex's own profile directory of the CLI; None with the other auth modes.
    native_home: str | None = None
    runtime_source: str = "local"
    effort: str | None = None
    # The runtime setting: which of the CLI's own WebSearch and WebFetch a native turn keeps.
    web_access: str = "off"
    backend: str = field(default="claude", init=False)
    # The directory the harness's own tools work in; native_tools False: the harness offers none of them.
    workspace_dir: str = field(kw_only=True)
    native_tools: bool = field(kw_only=True)

    def validate(self, require_key=True):
        check_local_config(self, self.startup_timeout, self.tool_timeout)
        if self.auth_mode not in ("existing_login", "product_login"):
            raise ValueError("unsupported_auth_source")
        check_cli_path(self.cli_path)
        if self.persist_session:
            raise ValueError("claude_native_session_persistence_not_supported")
        return self

    def wire(self):
        self.validate(require_key=False)
        return {"state_dir": str(Path(self.state_dir).resolve()), "model": self.model, "cli_path": self.cli_path,
                "tool_timeout": self.tool_timeout, "effort": self.effort, "workspace_dir": self.workspace_dir,
                "native_tools": self.native_tools, "web_access": self.web_access}

    def public(self):
        return {"backend": self.backend, "runtime_source": self.runtime_source, "auth_mode": self.auth_mode,
                "model": self.model, "protocol": "claude-stream-json", "cost_limit_supported": False}


class ManagedClaudeCodeSession(ManagedClaudeSession):
    def __init__(self, config: ClaudeConfig, tool_definitions=None, tool_handler=None, permission_handler=None, *,
                 runner_path=None):
        super().__init__(config, tool_definitions, tool_handler, permission_handler,
                         runner_path=runner_path or Path(__file__).with_name("claude_runner.py"))


@dataclass(frozen=True)
class CodexConfig:
    state_dir: str | Path
    model: str
    api_key: str = field(default="", repr=False)
    python: str = sys.executable
    cli_path: str | None = None
    startup_timeout: float = STARTUP_TIMEOUT
    tool_timeout: float = TOOL_TIMEOUT
    persist_session: bool = False
    base_url: str = "https://api.openai.com/v1"
    auth_mode: str = "api_key"
    # product_login: Agentic Complex's own profile directory of the CLI; None with the other auth modes.
    native_home: str | None = None
    runtime_source: str = "local"
    effort: str | None = None
    # The runtime setting: whether a native turn keeps Codex's own web_search.
    web_access: str = "off"
    backend: str = field(default="codex", init=False)
    # The directory the harness's own tools work in; native_tools False: the harness offers none of them.
    workspace_dir: str = field(kw_only=True)
    native_tools: bool = field(kw_only=True)

    def validate(self, require_key=True):
        check_local_config(self, self.startup_timeout, self.tool_timeout)
        if self.auth_mode not in ("api_key", "existing_login", "product_login"):
            raise ValueError("unsupported_auth_source")
        if require_key and self.auth_mode == "api_key" and (not isinstance(self.api_key, str) or not self.api_key.strip()):
            raise ValueError("credentials_missing")
        if not self.model.strip():
            raise ValueError("invalid_model")
        if api_url_problem(self.base_url):
            raise ValueError("invalid_api_url")
        check_cli_path(self.cli_path)
        if self.auth_mode != "api_key" and self.base_url != "https://api.openai.com/v1":
            raise ValueError("native_login_requires_native_provider")
        if self.persist_session:
            raise ValueError("codex_native_session_persistence_not_supported")
        return self

    def wire(self):
        self.validate(require_key=False)
        return {"state_dir": str(Path(self.state_dir).resolve()), "model": self.model,
                "api_key": self.api_key, "cli_path": self.cli_path,
                "tool_timeout": self.tool_timeout, "persist_session": False,
                "base_url": self.base_url, "auth_mode": self.auth_mode, "runtime_source": self.runtime_source,
                "effort": self.effort, "workspace_dir": self.workspace_dir, "native_tools": self.native_tools,
                "web_access": self.web_access}

    def public(self):
        return {"backend": self.backend, "runtime_source": self.runtime_source, "auth_mode": self.auth_mode,
                "model": self.model, "has_key": bool(self.api_key), "persist_session": False,
                "protocol": "app-server-stdio", "experimental": True, "cost_limit_supported": False}


class ManagedCodexSession(ManagedClaudeSession):
    # Native threads are ephemeral. The next runner receives the saved turn history on its first query.
    IDLE_SECONDS = 120

    def __init__(self, config: CodexConfig, tool_definitions=None, tool_handler=None, permission_handler=None, *,
                 runner_path=None):
        super().__init__(config, tool_definitions, tool_handler, permission_handler,
                         runner_path=runner_path or Path(__file__).with_name("codex_runner.py"))

    def prewarm(self):
        """Start the runner and have it start app-server (C8 prewarm); the first query's init, which needs that query's
        system prompt and tools, only starts the thread. A runner already running, or a run, is warm already."""
        if not self._stream_lock.acquire(blocking=False):
            return
        try:
            self.config.validate(require_key=False)
            with self._state_lock:
                if self._proc is not None and self._proc.poll() is None:
                    return
            self.close()
            proc = self._spawn(None)
            try:
                self._write({"type": "prewarm", "config": self.config.wire()}, proc)
            except BaseException:
                self.close()
                raise
            self._schedule_idle()
        finally:
            self._stream_lock.release()


@dataclass(frozen=True)
class AcpConfig:
    state_dir: str | Path
    model: str
    agent_id: str
    agent_command: tuple | list
    agent_env: dict = field(default_factory=dict, repr=False)
    session_meta: dict | None = None
    mode: str | None = None
    permission_timeout: float = POLICY.window("exact_call")
    effort: str | None = None
    # The runtime setting: "off" refuses the agent's fetch-kind permission requests unasked on a native turn.
    web_access: str = "off"
    api_key: str = field(default="", repr=False)
    python: str = sys.executable
    startup_timeout: float = 120.0
    tool_timeout: float = TOOL_TIMEOUT
    runtime_source: str = "local"
    # The agent owns its credentials.
    auth_mode: str = field(default="existing_login", init=False)
    backend: str = field(default="acp", init=False)
    # The directory the harness's own tools work in; native_tools False: the harness offers none of them.
    workspace_dir: str = field(kw_only=True)
    native_tools: bool = field(kw_only=True)

    def validate(self, require_key=True):
        check_local_config(self, self.startup_timeout, self.tool_timeout, self.permission_timeout)
        if not isinstance(self.agent_id, str) or not self.agent_id:
            raise ValueError("acp_agent_missing")
        command = self.agent_command
        if not isinstance(command, (list, tuple)) or not command or not all(isinstance(a, str) for a in command):
            raise ValueError("invalid_agent_command")
        if not Path(command[0]).is_absolute():
            raise ValueError("agent_command_must_be_absolute")
        if not isinstance(self.agent_env, dict) or not all(
                isinstance(k, str) and isinstance(v, str) for k, v in self.agent_env.items()):
            raise ValueError("invalid_agent_env")
        if self.session_meta is not None and not isinstance(self.session_meta, dict):
            raise ValueError("invalid_session_meta")
        if self.mode is not None and not isinstance(self.mode, str):
            raise ValueError("invalid_acp_mode")
        return self

    def wire(self):
        self.validate(require_key=False)
        # agentd's PATH plus the usual install directories; `#!/usr/bin/env node` agents need them.
        env = {"PATH": search_path(), **self.agent_env}
        return {"state_dir": str(Path(self.state_dir).resolve()), "agent_command": list(self.agent_command),
                "agent_env": env, "model": self.model, "session_meta": self.session_meta, "mode": self.mode,
                "tool_timeout": self.tool_timeout, "permission_timeout": self.permission_timeout, "effort": self.effort,
                "workspace_dir": self.workspace_dir, "native_tools": self.native_tools, "web_access": self.web_access}

    def public(self):
        return {"backend": self.backend, "runtime_source": self.runtime_source, "auth_mode": self.auth_mode,
                "agent_id": self.agent_id, "model": self.model, "protocol": "acp-stdio", "cost_limit_supported": False}


class ManagedAcpSession(ManagedClaudeSession):
    # The runner may spend 2 s on session/close and 1 s more waiting for the agent to exit.
    CLOSE_WAIT = 5

    def __init__(self, config: AcpConfig, tool_definitions=None, tool_handler=None, permission_handler=None, *,
                 runner_path=None, on_auth=None):
        super().__init__(config, tool_definitions, tool_handler, permission_handler,
                         runner_path=runner_path or Path(__file__).with_name("acp_runner.py"))
        # (bool) -> None: whether a session start got past the agent's authentication.
        self.on_auth = on_auth

    def _ensure(self, system_prompt, cancelled=None):
        try:
            ready = super()._ensure(system_prompt, cancelled)
        except HarnessError as error:
            if error.code == "acp_auth_required" and self.on_auth:
                self.on_auth(False)
            raise
        if self.on_auth:
            self.on_auth(True)
        return ready

    def stream(self, *args, **kwargs):
        # The agent may accept session/new and still reject session/prompt for its login.
        try:
            yield from super().stream(*args, **kwargs)
        except HarnessError as error:
            if error.code == "acp_auth_required":
                if self.on_auth:
                    self.on_auth(False)
                self.close()
            raise
